"""Run only the admission API seam on separately owned disposable containers.

Usage: MYSTICAT_BINDING_DB_WORKTREE=/path/to/database-worktree \
  /path/to/database/.venv/bin/python test/it/qualified-binding/run.py

Requires a clean v5.184.0 source checkout, its shared_primary_site fixture
dependencies and cached PostgreSQL/PostgREST images. Never invokes API Compose.
"""

import json
import os
from pathlib import Path
import hashlib
import re
import subprocess
import sys
from contextlib import ExitStack, contextmanager

import psycopg


def query():
    request = json.load(sys.stdin)
    with psycopg.connect(**json.loads(os.environ["BINDING_SQL"]), autocommit=True) as conn:
        cursor = conn.execute(request["sql"], request.get("params", []))
        print(json.dumps(cursor.fetchall() if cursor.description else [], default=str))


def run():
    database = Path(os.environ["MYSTICAT_BINDING_DB_WORKTREE"]).resolve()
    released_commit = "ca59fc77b7f53e1575ddba998faffe9708809a4a"
    git_root, head = subprocess.run(
        ["git", "-C", str(database), "rev-parse", "--show-toplevel", "HEAD"],
        check=True, capture_output=True, text=True,
    ).stdout.splitlines()
    if Path(git_root).resolve() != database or head != released_commit:
        raise SystemExit(
            f"v5.184.0 requires the release worktree root at {released_commit}; got {head}"
        )
    dirty = subprocess.run(
        [
            "git", "-C", str(database), "status", "--porcelain",
            "--untracked-files=normal", "--ignored",
        ],
        check=True, capture_output=True, text=True,
    ).stdout.strip()
    if dirty:
        raise SystemExit(
            f"v5.184.0 companion source must be clean:\n{dirty}\n"
            "Inspect tracked/untracked changes from the companion root with "
            "git status --short --untracked-files=normal. "
            "Inspect ignored artifacts from the companion root with "
            "git clean -ndX (dry run; deletes nothing)."
        )
    print(f"Companion release commit: {head}", flush=True)
    migration = database / "db/migrations/20261020160000_brand_primary_binding_admission.sql"
    digest = hashlib.sha256(migration.read_bytes()).hexdigest()
    # Released v5.184.0 bytes; changing this pin requires explicit successor adoption.
    released_digest = "d08aa9825ba5ed44dd446dcde983d7e3271413bb335be1c11e567ae846e973b2"
    if digest != released_digest:
        raise SystemExit(
            "v5.184.0 admission migration checksum mismatch: "
            f"expected {released_digest}, got {digest}"
        )
    print(f"Companion admission SQL sha256: {digest}", flush=True)
    sys.path.insert(0, str(database))
    from tests.conftest import POSTGREST_WRITER_JWT
    from tests.integration.shared_primary_site.test_binding_admission import binding_database
    from tests.integration.shared_primary_site.test_primary_binding import (
        private_postgres, postgrest, schema_statement,
    )

    schema = (database / "db/schema.sql").read_text()
    fixture = lambda fn, *args: contextmanager(fn.__wrapped__)(*args)
    with ExitStack() as stack:
        private = stack.enter_context(fixture(private_postgres))
        options = stack.enter_context(fixture(binding_database, private, schema))
        children = (
            "brand_aliases", "brand_social_accounts", "brand_earned_sources",
            "competitors", "brand_associated_brands", "brand_urls",
        )
        with psycopg.connect(**options, autocommit=True) as conn:
            for name, body in re.findall(
                r"CREATE TYPE public\.(\w+) AS ENUM \((.*?)\);", schema, re.DOTALL,
            ):
                if not conn.execute("SELECT 1 FROM pg_type WHERE typname=%s", (name,)).fetchone():
                    conn.execute(f"CREATE TYPE public.{name} AS ENUM ({body});")
            for name in children:
                conn.execute(schema_statement(
                    schema, rf"CREATE TABLE public\.{name} \(.*?\n\);",
                ))
            for statement, table in re.findall(
                r"(ALTER TABLE ONLY public\.(\w+)\n\s+ADD CONSTRAINT .*?;)",
                schema, re.DOTALL,
            ):
                if table in children:
                    conn.execute(statement)
            conn.execute(
                f"GRANT SELECT,INSERT,UPDATE,DELETE ON {','.join(children)} TO postgrest_writer"
            )
        http = stack.enter_context(fixture(postgrest, private, options))
        env = {
            **os.environ,
            "BINDING_SQL": json.dumps(options),
            "BINDING_POSTGREST_URL": str(http.base_url).rstrip("/"),
            "BINDING_WRITER_JWT": POSTGREST_WRITER_JWT,
            "BINDING_PYTHON": sys.executable,
        }
        result = subprocess.run([
            "mise", "exec", "node@24", "--", "node", "node_modules/mocha/bin/mocha.js",
            "--timeout", "30000", "--forbid-only", "--forbid-pending",
            "test/it/qualified-binding/controller.test.js",
        ], env=env, check=False)
        if result.returncode:
            raise SystemExit(result.returncode)


if __name__ == "__main__":
    if "--query" in sys.argv:
        query()
    else:
        run()
