# Integration Tests (IT)

End-to-end integration tests that validate the full API request lifecycle - from HTTP request through middleware, routing, controllers, DTOs, and data access - against a real PostgreSQL database.

Tests run against **PostgreSQL** via PostgREST (Docker Compose), using `@adobe-aem-sites/spacecat-shared-data-access` with `DATA_SERVICE_PROVIDER=postgres`.

## Primary-site admission (LLMO-8301)

The ordinary Compose stack pins `mysticat-data-service:v5.221.2`, which supplies
`wrpc_admit_brand_primary_binding`, `wrpc_write_brand_primary_binding` and the optional
`p_user_agent` argument on `rpc_agentic_traffic_by_user_agent`.
The sites/brands suites cover rollout-disabled `409 shared_sites_not_enabled`,
unqualified `503 shared_site_qualification_unavailable`, accepted qualified
sharing, and final-write refusal after a pinned qualification is revoked or
superseded. Missing RPCs fail closed; they are not an occupied-site conflict.

The synthetic server uses `AWS_ENV=test` so loopback writer construction works;
qualification fixtures use the same environment.
Deployed `dev`, `stage` and `prod` loopback writers remain refused.
The separate `qualified-binding/run.py` gate uses owned companion-source
PostgreSQL/PostgREST and is not released-image/full-schema or deployed proof.
Local released-image results do not replace hosted CI, human contract/schema
approval or deployed rollout/backout evidence.

### Required qualified-binding pre-merge receipt

The ordinary Serenity cases distinguish disabled sharing from an unqualified
environment; they do not prove owner-eligibility discrimination. The separate
real SQL/HTTP gate proves that discrimination and post-vendor ready refusal.
Run it before merge and attach its command/results to the PR. Ordinary unit CI
and the PostgreSQL CI job do not invoke this separate runner.

Use a **dedicated clean** data-service v5.184.0 checkout at immutable commit
`ca59fc77b7f53e1575ddba998faffe9708809a4a`, not an admission-only PR checkout.
The runner rejects a different HEAD/root, tracked modifications, untracked or
ignored artifacts, and mismatched migration bytes before importing fixtures or
starting containers. This pins `schema.sql` and imported fixture source as well as the
migration; it does not turn the partial fixture into released-image/full-schema
or deployed proof.

From the API worktree, using the existing database fixture Python environment
**outside** the clean release checkout (ignored caches/env files are refused too):

```sh
export PYTHONDONTWRITEBYTECODE=1
export MYSTICAT_BINDING_DB_WORKTREE=/path/to/clean-v5.184.0-worktree
/path/to/database/.venv/bin/python -m unittest discover \
  -s test/it/qualified-binding -p 'test_*.py'
/path/to/database/.venv/bin/python test/it/qualified-binding/run.py
```

Both must pass; the SQL/HTTP runner forbids skipped/pending cases. A collection-only
or zero-test postdeploy run is not this receipt. Hosted qualification and all
human/deployment/rollout holds remain; this adds no deployment-capable workflow.

### Isolated local runs

The AI Visibility scope suite runs the real HTTP authentication, routing and
controller stack, replacing only the cached Semrush gRPC client methods with
protobuf responses. It never calls the live vendor. It checks every scoped
OpenAPI route against the actual HTTP registration, successful scope
propagation, unsupported no-RPC responses, and validation boundaries:

```sh
npx mocha --require test/it/postgres/harness.js --timeout 30000 test/it/postgres/ai-visibility.test.js
```

Use the isolated stack settings below for this command as well.

Set `IT_CONTAINER_PREFIX` and `COMPOSE_PROJECT_NAME` to the same unique,
lowercase Docker-compatible name. The harness refuses a missing or different
project name before any container lifecycle; a prefix alone is not isolation.
Override `IT_POSTGRES_PORT`, `IT_POSTGREST_PORT`, `IT_POSTGREST_ADMIN_PORT`,
`IT_MINIO_PORT`, `IT_PE_MOCK_PORT`, `IT_UM_MOCK_PORT`, `IT_SERVER_PORT` and, for
the in-process vendor mocks, `IT_BRAND24_MOCK_PORT` and `IT_SEMRUSH_RBAC_PORT` with
distinct available ports. All five container names and SQL helpers follow the
prefix; teardown is scoped to the selected Compose project.
Unset values retain the existing default stack, which must not be used when
that stack belongs to another run.

### Sharded runs

CI runs the suite as three isolated shards on a four-core runner
(`it-postgres-shards: 3` in `.github/workflows/ci.yaml`, mysticat-ci
`it-postgres-shards`). The launcher `postgres/shards.mjs` runs the unchanged Mocha
command once per shard with that shard's spec files, and gives shard *i* its own
Compose project (`spacecat-it-s<i>`, or `<IT_CONTAINER_PREFIX>-s<i>`) and every
host port listed in its `PORT_DEFAULTS` moved by `i * 100`, so no shard touches the
default stack. Each shard still owns its database, so a file keeps the whole
database to itself as before. The same command works locally, given enough cores
and memory for three stacks:

```sh
node test/it/postgres/shards.mjs --shards 3 --spec 'test/it/postgres/**/*.test.js' \
  -- npx mocha --require test/it/postgres/harness.js --timeout 30000
```

Each shard's output is printed when it finishes, followed by a table of shard wall
times; the run fails if any shard fails. `--select <i>` runs only shard *i* with
live output (useful to reproduce one CI shard).

- **New port.** A test or helper that binds a new host port must read it from an
  `IT_*_PORT` variable and the variable must be added to `PORT_DEFAULTS`; a unit
  test (`test/ci/it-postgres-shards.test.js`) fails otherwise.
- **Balancing.** Files are spread longest-first by the per-file wall times in
  `postgres/shard-weights.json` (hooks included, measured by the harness when
  `IT_FILE_TIMINGS_FILE` is set; files missing from it count as the median). The
  launcher prints fresh numbers as the "Per-file wall times" group at the end of
  the CI log, or writes them with `--write-weights <file>`; copy them into
  `shard-weights.json` when the shard times in the summary table drift apart.
- **Order.** Inside a shard, files keep their alphabetical order, but which files
  run before a given file changes. A file that only passes after another file has
  run was already wrong; fix its setup rather than the split.
- **Limits.** Shards always use their shifted ports: `IT_*_PORT` values set in the
  environment are ignored for sharded runs, and the shifted ports of the high defaults
  (for example 55532 for the database) lie in the OS ephemeral range, so a busy machine
  can rarely already use one. More shards than matching spec files are refused, since an
  empty shard would make Mocha fall back to the whole `test/` tree.
- **Interrupts.** Ctrl-C or SIGTERM prints the end of each running shard's log, stops
  every shard (also with `--select`) and runs `docker compose -p <project> down -v`
  for its stacks.
- `junit/test-results.xml` (from the repository's mocha reporter config) is written
  by every shard at once and is not meaningful in a sharded run; nothing in CI reads it.

The `minio` service runs RustFS 1.0.4 with the existing service name, ports and S3
credentials. Docker selects the native ARM64 or AMD64 variant of its digest-pinned
multiarchitecture image. The official image is pulled from GHCR using the same
registry access as the vendor mocks; Docker Hub publishes the identical
`rustfs/rustfs:1.0.4` image, but direct Docker Hub access fails on the managed CI runner.

With dependencies installed and the registry access described below, verify the
conditional-create and stale-ETag guarantees against the running stack:

```sh
npx mocha --require test/it/postgres/harness.js --timeout 30000 test/it/postgres/s3-compat.test.js
```

### Running against a local data-service image

`docker-compose.yml`'s `data-service` image defaults to the pinned ECR tag
(`682033462621.dkr.ecr.us-east-1.amazonaws.com/mysticat-data-service:v5.221.2`) via
`${IT_DATA_SERVICE_IMAGE:-<that tag>}` — unset, nothing changes. Set `IT_DATA_SERVICE_IMAGE`
to run the suite against a different data-service image instead, e.g. one built locally from a
reviewed-but-not-yet-released migration in a `mysticat-data-service` checkout:

```sh
# From the mysticat-data-service checkout. --platform linux/amd64 is required: docker/Dockerfile
# downloads x86-64 static dbmate/PostgREST binaries regardless of host architecture, so an
# arm64 build without this flag produces an image that fails at container start.
docker build --platform linux/amd64 -f docker/Dockerfile -t mysticat-data-service:local-reader-source .
```

Then, from this repo, point the suite at it with a new, unique isolation prefix (never the
default/shared stack — see "Isolated local runs" above) and run:

```sh
export IT_DATA_SERVICE_IMAGE=mysticat-data-service:local-reader-source
export IT_CONTAINER_PREFIX=spacecat-it-local-reader
export COMPOSE_PROJECT_NAME=spacecat-it-local-reader
export IT_POSTGRES_PORT=15432 IT_POSTGREST_PORT=13300 IT_POSTGREST_ADMIN_PORT=13301 \
  IT_MINIO_PORT=19000 IT_PE_MOCK_PORT=18443 IT_UM_MOCK_PORT=18444 IT_SERVER_PORT=13000
npx mocha --require test/it/postgres/harness.js --timeout 30000 test/it/postgres/prompt-deletions.test.js
```

Tag the local build something that cannot be mistaken for a released version (e.g.
`local-reader-source`, not a version-looking string) — never retag a local build to the pinned
`v5.195.0` reference itself; Compose's default pull-if-missing-locally behavior would then use
the local image silently, shadowing the real released version for anyone else reusing that tag
on the same Docker host.

### Selected-agent breakdown

`agentic-traffic-by-user-agent.test.js` runs the real authenticated API and PostgREST
RPC against two canonical agents in the same aggregation group, plus another site's
traffic. It checks daily-edge and completed-week serving rows, both filter aliases,
case-insensitive exact matching before aggregation, empty/unmatched/whitespace
values, platform intersection, oversized-filter rejection and tenant isolation.
The daily and weekly fixtures are cleared by the ordinary reset boundary.
Serving-table setup uses the disposable database's existing owner SQL connection,
not HTTP writer INSERT permissions; application-role grants remain unchanged.

```sh
npx mocha --require test/it/postgres/harness.js --timeout 30000 test/it/postgres/agentic-traffic-by-user-agent.test.js
```

Use the isolated stack settings above. Missing RPC signatures or serving tables
must fail the test, not skip it or substitute stubbed responses. This local/CI
contract gate does not establish deployed environments' current schema caches;
the deployment-owner compatibility receipt remains required.

## Directory Structure

```
test/it/
├── server.js                     # Dev server start/stop
├── env.js                        # Environment variable builder
│
├── shared/                       # Backend-agnostic code
│   ├── seed-ids.js               # Canonical UUIDs and constants for all seed data
│   ├── auth.js                   # ES256 JWT generation (admin/user/trialUser)
│   ├── http-client.js            # HTTP client factory with auth personas
│   ├── postgrest-jwt.js          # PostgREST writer JWT for mutations
│   ├── helpers/
│   │   └── assertions.js         # Reusable assertion helpers
│   └── tests/                    # Shared test suites (partial listing)
│       ├── alias-reconciliation-plan.js
│       ├── sites.js
│       ├── organizations.js
│       ├── audits.js
│       ├── opportunities.js
│       ├── suggestions.js
│       ├── fixes.js
│       ├── projects.js
│       ├── entitlements.js
│       ├── site-enrollments.js
│       ├── audit-urls.js
│       ├── sentiment-topics.js
│       ├── sentiment-guidelines.js
│       ├── experiments.js
│       ├── geo-experiments.js
│       ├── site-top-pages.js
│       └── user-activities.js
│
└── postgres/                     # PostgreSQL backend
    ├── harness.js                # Mocha root hooks (beforeAll/afterAll)
    ├── setup.js                  # Container stack startup/poll + Semrush mock reset/version-pinning
    ├── seed.js                   # Targeted DELETE + re-seed via PostgREST HTTP API
    ├── docker-compose.yml        # PostgreSQL + PostgREST + RustFS (minio service) + Semrush vendor mocks
    ├── .mocharc.postgres.yml     # Mocha config
    ├── seed-data/                # Seed data in snake_case
    │   ├── organizations.js
    │   ├── sites.js
    │   ├── audits.js
    │   ├── opportunities.js
    │   ├── suggestions.js
    │   ├── fixes.js
    │   ├── projects.js
    │   ├── entitlements.js
    │   ├── site-enrollments.js
    │   ├── experiments.js
    │   ├── site-top-pages.js
    │   ├── sentiment-topics.js
    │   ├── sentiment-guidelines.js
    │   ├── audit-urls.js
    │   ├── trial-users.js
    │   ├── trial-user-activities.js
    │   └── async-jobs.js
    └── *.test.js                  # PostgreSQL wiring files
```

## What's Tested

### Entities and Endpoints

| Entity | Shared Test File | Key Endpoints | Test Count |
|--------|-----------------|---------------|------------|
| Sites | `sites.js` | GET/POST/PATCH /sites, /sites/by-base-url, /sites/by-delivery-type | ~16 |
| Organizations | `organizations.js` | GET/POST/PATCH /organizations, /organizations/by-ims-org-id | ~12 |
| Audits | `audits.js` | GET /audits (all variants), /audits/latest, /sites/:id/latest-audit | ~10 |
| Opportunities | `opportunities.js` | GET/POST/PATCH/DELETE /opportunities, /by-status | ~11 |
| Suggestions | `suggestions.js` | GET/POST/PATCH/DELETE /suggestions, /paged, /by-status | ~14 |
| Fixes | `fixes.js` | GET/POST/PATCH/DELETE /fixes, /by-status, /status batch | ~16 |
| Projects | `projects.js` | GET /projects (admin-only) | ~5 |
| Entitlements | `entitlements.js` | GET /organizations/:id/entitlements | ~4 |
| Site Enrollments | `site-enrollments.js` | GET /sites/:id/site-enrollments | ~5 |
| Audit URLs | `audit-urls.js` | GET/POST/PATCH /url-store, POST /url-store/delete, /by-audit | ~15 |
| Sentiment Topics | `sentiment-topics.js` | GET/POST/PATCH/DELETE /sentiment/topics | ~10 |
| Sentiment Guidelines | `sentiment-guidelines.js` | GET/POST/PATCH/DELETE /sentiment/guidelines | ~10 |
| Experiments | `experiments.js` | GET /experiments | ~5 |
| Geo experiment insights | `geo-experiments.js` | GET /sites/:id/geo-experiments/:id?includeInsights=true, GET .../results | ~50 |
| Geo experiment auto-extend | `geo-experiments.js` | POST /sites/:id/geo-experiments/:id/auto-extend/enable and /disable: `metadata.extension` set/stopped with the other metadata kept through a real save, body validation, FAILED/CANCELLED and disable-on-COMPLETED 400, extending a COMPLETED experiment (admin 202 with the engine message stubbed, persisted pending marker and override audit, non-admin 403, resume/advance through Extension 3), tenant 403, other-site 404 | ~15 |
| Site Top Pages | `site-top-pages.js` | GET /top-pages, /by-source, /by-source/:geo | ~7 |
| User Activities | `user-activities.js` | GET/POST /user-activities | ~6 |
| Market Discovery | `market-discovery.js` | GET /v2/orgs/:id/brands/:id/market-discovery/{mentions,domains,sources,top-domains,daily-metrics,project-events,event-sentiment,ai-summary,ai-insights,topics} | ~20 |
| Product feedback (Send feedback) | `product-feedback.js` | POST /v2/orgs/:spaceCatId/brands/:brandId/product-feedback (MinIO record + screenshot, brand scoping) | ~10 |
| Custom Views | `custom-views.js` | All eight `/v2/orgs/:spaceCatId/custom-views` routes: opaque JSON in MinIO, ownership, full PUT visibility changes, shared reads, personal favorites, revisions, atomic batches, replay and RO-admin flag gating | 6 |
| Analytics | `analytics.js` | Existing brand-scoped analytics metadata/query routes, independent of Custom Views storage | 1 |
| Prompt removal feedback | `prompt-removal-feedback.js` | POST /v2/orgs/:id/brands/:id/prompts/delete with `reason` / `note` | ~4 |
| Alias reconciliation planning | `alias-reconciliation-plan.js` | Guarded brand PATCH acceptance/preflight/dispatch failures; scoped, secret-free, corrupt and overdue accepted/legacy polling; terminal precedence; gate-off compatibility | 13 |
| Serenity SEO (organic search) | `serenity-seo.js` | GET /v2/orgs/:id/brands/:id/serenity/seo/:operation: org and brand scoping (403 `orgAccessDenied`, also for an unknown operation name; 404 `brandNotFound`), typed states (`seoNotAvailable`, `unknownOperation`, 400), the project boundary (the brand's own projects only on a shared workspace, including `portfolio` snapshot and trend), and Users API failures (401 -> 403 `seoAccessDenied`, a rejected fetch -> 502 `upstreamError`). The Semrush Users API and the `portfolio` Dashboard elements are stubbed at the fetch seam. FACS `llmo/can_view` is NOT enforced here: the seeded orgs are in `FACS_EXCEPTION_INTERNAL_ORGS` | ~16 |
| Serenity prompt executions | `prompt-executions.js` | GET /v2/orgs/:id/brands/:id/serenity/prompts/executions: interactive FACS and S2S capability gates, organization/project ownership, exact workspace/payload and normalized all-model responses; only Elements/token exchange are stubbed | 6 |
| Opportunity view | `opportunity-view.js`, `opportunity-view-agentic.js` | GET /sites/:siteId/opportunity-views/:opportunityId (narrative families; agentic errors with its server-side selectors) | ~44 |
| Impact highlights | `impact-highlights.js` | GET /sites/:siteId/llmo/impact-highlights: weekly DRS artifacts read from MinIO (newest completed run, skipping a newer folder without a manifest; localized sibling and English fallback; explicit week), 400 validation, brand authorization (unknown or unlinked brand 404, other-org site 403) and a 200 for an ordinary (non-admin, `trialUser`) org member | ~15 |
| LLMO strategy | `llmo-strategy.js` | GET/PUT /sites/:siteId/llmo/strategy tenant authorization (VULN-40061): LLMO admin own-site save and read-back via MinIO; ordinary own-org member (`trialUser`) GET 200, PUT 403 with the stored strategy unchanged; other-org GET (latest and `?version=`) 403 without disclosing data, other-org PUT 403 unchanged; delegated (ORG_3 agency) LLMO admin GET 200, PUT 403 unchanged; FACS-enrolled `llmo/can_configure` and `llmo/can_view` PUT 403 unchanged (PUT keeps the legacy LLMO admin gate, LLMO-8807) | 11 |
| FACS-enforced list reads | `facs-list-reads.js` | The opportunity-, suggestion- and fix-derived reads FACS narrows by opportunity type (`/sites/:siteId/opportunities`, `.../by-status`, `.../top-paid`, `.../fixes`, `.../deployed-opportunities`, `.../edge-deployed-urls`, `POST .../opportunities\|suggestions/by-urls\|by-topics\|by-claims`) and the prerender view's edge-deployment overlay, under enforced FACS | ~26 |

The table is illustrative, not the full test inventory; the runner reports the
executed total. PostgreSQL-only contract suites live in
`postgres/`, including `site-brand-discovery.test.js`. That suite exercises
`GET /v2/orgs/:spaceCatId/sites/:siteId/{brand,brands}` through the real middleware
and database, with zero/one/two primary owners, FACS visibility and S2S discovery.
Only external LaunchDarkly flag evaluation is stubbed for the restricted-grant
cases. The shared-site uniqueness fixture is confined to the disposable Docker
database and restores the captured index definition after each case.

### What Each Test Validates

- **Full HTTP lifecycle**: Request -> middleware -> routing -> controller -> DTO -> response
- **Access control**: Three auth personas (admin, user, trialUser) with different permission levels
- **CRUD operations**: Create, read, update, delete with proper HTTP status codes
- **Batch operations**: 201 batch-create and 207 multi-status response envelopes
- **Pagination**: Cursor-based pagination with `limit`, `hasMore`, and `cursor`
- **Error handling**: 400 (validation), 403 (forbidden), 404 (not found)
- **DTO transformation**: Response shapes match expected API contracts
- **Data relationships**: Junction tables (fixes<->suggestions), nested DTOs, entity references

## How It Works

### Architecture

```
┌────────────────────────────────────────────────────────────┐
│  Shared Test Logic (test/it/shared/tests/*.js)             │
│  - Test factories: export default function(getHttp, reset) │
│  - Backend-agnostic assertions                             │
└─────────────────────────────┬──────────────────────────────┘
                              │
                ┌─────────────▼─────────────┐
                │  PostgreSQL Backend        │
                │  (test/it/postgres/)       │
                │                            │
                │  harness.js                │
                │  ├─ Start Docker Compose   │
                │  ├─ Start dev server       │
                │  └─ Create HTTP client     │
                │                            │
                │  seed.js                   │
                │  ├─ DELETE roots/CASCADE   │
                │  ├─ POST via PostgREST     │
                │  └─ snake_case format      │
                └────────────────────────────┘
```

### The Shared Test Factory Pattern

Each shared test file exports a factory function:

```javascript
// test/it/shared/tests/sites.js
export default function siteTests(getHttpClient, resetData, options = {}) {
  describe('Sites', () => {
    before(() => resetData());

    it('admin: lists all sites', async () => {
      const http = getHttpClient();
      const res = await http.admin.get('/sites');
      expect(res.status).to.equal(200);
      // ...assertions
    });

    it('user: returns 403 for denied site', async () => {
      const http = getHttpClient();
      const res = await http.user.get(`/sites/${SITE_3_ID}`);
      expect(res.status).to.equal(403);
    });
  });
}
```

Wiring files are minimal - typically 4 lines:

```javascript
// postgres/sites.test.js
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import siteTests from '../shared/tests/sites.js';
siteTests(() => ctx.httpClient, resetPostgres);
```

### Shared-primary-site fixture recovery

`postgres/elements-shared-site.test.js` is PostgreSQL-only because it inserts a
second primary owner for a site directly inside the ownership-checked disposable
database, and deletes it after each test. It does not alter production schema or
enable sharing.

Run this suite exclusively: the harness uses fixed container names, and other
integration suites reset the same database. After an interrupted run, first stop
its test process and confirm that `spacecat-it-db` belongs to this disposable
`spacecat-api-service-it` Compose project. Then, from this repository root, an
operator can remove only that test stack and its data:

```bash
SERENITY_PE_MOCK_TAG="$(node -p "require('./node_modules/@adobe-aem-sites/spacecat-shared-project-engine-client/package.json').version")" \
SERENITY_UM_MOCK_TAG="$(node -p "require('./node_modules/@adobe-aem-sites/spacecat-shared-user-manager-client/package.json').version")" \
docker compose -p spacecat-api-service-it -f test/it/postgres/docker-compose.yml down -v
```

This is manual recovery, not an additional automatic cleanup step. The next
harness invocation rebuilds the disposable database and applies its migrations.
Never run the recovery command against another session's active stack.

### Authentication (Three Personas)

Tests use ES256 JWTs generated at startup with an ephemeral keypair:

| Persona | JWT Claims | Can Access |
|---------|-----------|------------|
| `admin` | `is_admin: true`, tenant: ORG_1 IMS org | All orgs/sites, admin-only endpoints |
| `user` | `is_admin: false`, tenant: ORG_1 IMS org | ORG_1 and its sites only |
| `trialUser` | `trial_email: test-trial@example.com`, tenant: ORG_1 IMS org | Trial-specific endpoints |

The public key is injected into the dev server via `AUTH_PUBLIC_KEY_B64` so the auth middleware validates tokens correctly.

### Seed Data Strategy

All seed data uses **canonical UUIDs** defined in `shared/seed-ids.js`:

- **ORG_1** (accessible) + **ORG_2** (denied) - enables access control testing
- **SITE_1**, **SITE_2** (under ORG_1) + **SITE_3** (under ORG_2, denied)
- Child entities (audits, opportunities, suggestions, etc.) reference these via FK
- **Non-existent IDs** (e.g., `NON_EXISTENT_SITE_ID`) for 404 tests

Each `describe` block calls `before(() => resetData())` which truncates all data and re-seeds from baseline, ensuring test isolation.

**PostgreSQL seed** (`postgres/seed.js`): POSTs rows directly to PostgREST (snake_case). Also seeds entities like `async_jobs`.

## Serenity E2E: Semrush vendor mocks

The `/serenity/*` routes proxy to two external Semrush APIs (Project Engine + User Manager). To exercise them end to end — without a real IMS account or a live vendor — the harness boots **two stateful [Counterfact](https://counterfact.dev) mock containers**, published as **private GHCR images** (`ghcr.io/adobe-aem-sites`) from the same `spacecat-shared` packages that provide the typed clients:

| Service (compose) | Image | Serves prefix | Host port |
|---|---|---|---|
| `project-engine-mock` | `ghcr.io/adobe-aem-sites/spacecat-shared-project-engine-client-mock` | `/enterprise/projects/api` | 8443 |
| `user-manager-mock` | `ghcr.io/adobe-aem-sites/spacecat-shared-user-manager-client-mock` | `/enterprise/users/api` | 8444 |

The images are private: CI logs in to `ghcr.io` with the workflow token (`it-postgres-ghcr-login` in `.github/workflows/ci.yaml`, which also grants `packages: read`), and each package gives this repository read access (package settings, **Manage Actions access**). Locally, run `docker login ghcr.io` with a token that has `read:packages`. The data-service image still needs ECR. Each serves self-signed HTTPS (Caddy → Counterfact on `:4010` internally).

### How it's wired here

- **Image tag = the installed client version.** `setup.js` (`installedVersion()`) reads the installed `@adobe-aem-sites/spacecat-shared-{project-engine,user-manager}-client` version and exports `SERENITY_PE_MOCK_TAG` / `SERENITY_UM_MOCK_TAG`, which `docker-compose.yml` interpolates. The mock is built from the same package as the client, so this guarantees the test runs against the contract version we ship. There is **no fallback** — the compose `${...:?}` form fails hard if the tag is unset, and a client bumped to a version whose mock image isn't published yet fails the pull (forcing the mock to be released in lockstep).
- **Standalone async-publish contract:** the Project Engine image pinned to the installed client version predates the standalone `/v2/.../aio/publish` and `/status` paths. Compose mounts `postgres/project-engine.Caddyfile`, which maps POST to its stateful synchronous legacy publish handler and changes only its successful 200 into the async contract's 202 (no response body); errors retain their statuses. The status route returns 200 with `done` and RFC 3339 timestamps generated on read. This is only an IT compatibility layer: unlike real upstream, its timestamp is not stored per attempt and GET before POST represents a valid older attempt, not a 404. Freshness/404 and status rejection behavior are covered by unit tests. Both v2 matchers require `Authorization: Bearer` and reject `Auth-Data-Jwt`, so the finalize smoke fails on the production regression.
- **Transport target (`env.js`):** `SEMRUSH_PROJECTS_BASE_URL` → PE mock, `SEMRUSH_USERS_BASE_URL` → UM mock (the User-Manager origin split landed in api-service#2656; it falls back to the projects host when unset, so production needs no new config). `NODE_TLS_REJECT_UNAUTHORIZED=0` trusts the self-signed certs (IT process only). **None of these need Vault / deployed-env config.**
- **Auth (`SERENITY_ALLOW_NON_IMS_AUTH=true`, test-only):** the serenity controller normally forwards only IMS-typed tokens. This flag lets the harness's non-IMS JWT through. The Caddy adapter validates the async routes' external header shape; the legacy mock behind it accepts the test token without validating real IMS identity. Production validates the forwarded IMS Bearer end to end. The flag is never set in a deployed environment.
- **Statefulness / isolation:** the mocks are stateful within a run. Auth-exempt control routes — `POST /<prefix>/__reset`, `POST /<prefix>/__seed`, `GET /<prefix>/__dump`, `POST /<prefix>/__quota` — manage that. `setup.js` exposes `resetSemrushMocks()` for tests that mutate mock state, plus `dumpPeMock()` (PE store snapshot — the one control a mutating test reaches today, through the factory's `mockControls` argument). `dumpUmMock()` (UM store snapshot) and `setUmMockQuota()` (UM resource metering) are also threaded through `mockControls` but are consumed by no test today after the allocator removal in SITES-49206 — retained for the spacecat-shared §10.5 metered-write change. Readiness is polled via `waitForSemrushMocks()`.
- **Asserting a write through `__dump`.** For state the service cannot read back faithfully, the mock's own store snapshot is the assertion surface. Prompt authorship metadata is the case in point: the upstream `by_tags` list gates the `metadata` block behind an `include_metadata=true` query param, so reading the list DTO cannot distinguish "the write never stamped" from "the read never asked". `dumpPeMock()` inspects what actually persisted, which keeps the write-path tests honest and independent of the read path.
- **Seed alignment:** the mock fixtures use fixed workspace/project UUIDs, so the api-service seed (org `semrush_workspace_id` = the mock parent workspace, brand `semrush_workspace_id` = the mock child) is aligned to them. See the upstream `mock/seeds.js`.
- **Test factory:** `shared/tests/serenity.js`, wired in `postgres/serenity.test.js`.
- **Brand Presence Elements:** the owning suite intercepts the fixed Enterprise OAuth token endpoint with synthetic credentials and forwards only Enterprise data requests to the local Caddy fixtures. It asserts the Bearer token and bare payload, and restores fetch after every test. Caddy matches the Enterprise `/entsol/pagemanager/v0/.../data` path; the production machine origin remains fixed rather than configurable for tests.

### Where the mocks are developed (and how to learn more)

The mocks live in **`Adobe-AEM-Sites/spacecat-shared`**, inside each client package (`packages/spacecat-shared-{project-engine,user-manager}-client/`). Authoritative docs are on that repo's `main`:

- `docs/mock-usage.md` — control routes (`__reset`/`__seed`/`__dump`/`__quota`), auth behaviour, seed selection (`MOCK_SEED`).
- `docs/mock-statefulness.md` — the in-memory store model and how writes persist within a run.
- `docs/mock-docker.md` — the Docker image, `MOCK_SEED` / `MOCK_SEED_FILE` env, and the intended consumer (GitHub Actions `services:`) shape.
- Package `README.md` — `npm run mock` (local Counterfact on `:4010`), `docker:build` / `docker:run`, and the spec→mock pipeline.
- Source: `mock/` (`run.js`, `seeds.js`, `factories.js`, `stateful.js`, `store.js`, `quota.js`).
- CI: `.github/workflows/{project-engine,user-manager}-client-mock-image.yaml` (publish on release), `*-mock-image-smoke.yaml` (PR smoke), `*-mock-e2e.yaml`.

### Product Analysis: Elements fixture ownership and acceptance

`shared/tests/serenity-product-analysis.js`, wired in
`postgres/serenity-product-analysis.test.js`, extends the existing HTTP/PostgreSQL
harness. The upstream Counterfact handlers belong to the two client packages'
`mock/counterfact/routes/` trees in `adobe/spacecat-shared`. Those images serve
Project Engine and User Manager, **not** either Elements gateway. Do not add
Elements fixtures to those packages or assume `__seed` configures Elements.

Elements responses here reuse `test/support/elements/product-analysis-fixtures.js`
and frozen `test/fixtures/product-analysis/` captures. The adapter constructs
explicitly synthetic complete catalogs; captured catalog excerpts are not proof
of complete live sources. Mutable page/error/large-text fixtures belong to the
test case, not the frozen captures. The exact existing Elements `globalThis.fetch`
seam records and checks gateway paths, Enterprise OAuth exchanges, Bearer headers,
bare bodies and selected data legs. Machine token fixtures share the exact form
contract in `shared/enterprise-elements.js`. Other HTTP/DB requests remain real.
The suite rejects unexpected vendor/notes requests.

Interactive sessions use signed harness JWTs plus an encoded promise header.
The existing promise helper and IMS client factory run; only the vendor
`exchangeToken` method is simulated. The test disables the non-IMS escape hatch
and internal-org FACS exception, and simulates only LaunchDarkly rollout
evaluation on the **FACS wrapper's actual SDK instance** (which can have a
different installed version from the root SDK). The real wrapper evaluates JWT
`llmo/can_view` and PostgreSQL brand grants, including removal through the existing
state-management endpoint. S2S retains its intentional internal-identity FACS
bypass and must pass `brand:read` plus controller tenancy. All fakes, environment
overrides and short-lived resolver caches are isolated per test.

Run only the scoped acceptance suite:

```bash
npx mocha --require test/it/postgres/harness.js --timeout 60000 \
  test/it/postgres/serenity-product-analysis.test.js
```

The suite checks all four active response contracts, selector/bucket/catalog
dispatch, ownership, lazy views/text, executable actions, paging, partial errors
and exact complete-output byte boundaries. These are simulated acceptance
checks, **not** evidence of live IMS exchange, deployed FACS, CDN behavior or ABV
consumer acceptance. The deployed-auth e2e suite and S17 live gates remain separate.

## FACS-enforced list reads

`shared/tests/facs-list-reads.js`, wired in `postgres/facs-list-reads.test.js`, drives the reads that
`facsWrapper` hands to their controller for result filtering, with FACS enforced for the caller's
IMS org. The harness lists the ORG_1 personas in `FACS_EXCEPTION_INTERNAL_ORGS` (the wrapper
bypasses them) and has no LaunchDarkly SDK key, so the suite empties that list and answers the
per-product flag itself, on the LaunchDarkly client instance the wrapper uses. Routing, the
wrapper's resolvers, the controllers, the state-layer bindings and PostgreSQL stay real.

- **Identities.** Each caller is a non-admin ORG_1 member minted with `createFacsSubjectToken`
  and an EMPTY org-wide `facs_permissions` claim, so what it may read comes from its binding in
  `seed-data/facs-list-reads.js` (seeded by `seedFacsListReadsFixture`, not part of the baseline).
- **LLMO.** A brand-scoped `llmo/can_view` binding on BRAND_1 must be served the exact non-empty
  set an unrestricted (admin) caller reads on SITE_1, on every route above.
- **Controls.** No binding, a different capability, or a binding on a brand that is not linked to
  the site answer 403; the same no-grant caller is served when the flag is off for its org (the 403
  is FACS and nothing else); ASO callers scoped by opportunity type are served only their types.

```bash
npx mocha --require test/it/postgres/harness.js --timeout 60000 \
  test/it/postgres/facs-list-reads.test.js
```

## Market Discovery: Brand24 vendor mock

The Market Discovery routes read a brand's mention corpus from Brand24. The suite points the
service at a mock rather than the vendor, but keeps the request real:

| Piece | Where |
|-------|-------|
| Mock server | `shared/helpers/market-discovery-mock.js` — plain `node:http` on `127.0.0.1` |
| Port | `IT_BRAND24_MOCK_PORT`, default `8445` (8443/8444 belong to the Semrush mocks) |
| Lifecycle | `postgres/market-discovery.test.js` `before`/`after` — this is the only suite that needs it, so the harness doesn't own it |
| Service config | `env.js`: `BRAND24_BASE_URL` points at the mock and `BRAND24_API_KEY` authenticates requests. `seedMarketDiscoveryFixture()` sets `brands.brand24_project_id` for `BRAND_1` and grants its Brand24 entitlement (`wrpc_set_brand24_enabled`). |

Unlike the Semrush mocks this needs no container and no TLS — it is a few dozen lines in-repo,
because Brand24's surface here is five read-only GETs.

Two things make it worth being a real server rather than an in-process stub:

- **The request is asserted, not assumed.** The mock records every call, so the suite checks the
  upstream path, the `X-Api-Key` header, that only allow-listed query params are forwarded, and
  that `startDate`/`endDate` are translated to each endpoint's own param names (`from`/`to` for
  `daily-metrics`, `date_from`/`date_to` elsewhere) — the bug class that silently returns the
  vendor's default window instead of the requested one.
- **It serves raw vendor shapes** (snake_case, numeric sentiment codes, `<b>` markup, and one
  mention with an unusable link), so the suite asserts the service's own mapping and filtering
  rather than a pre-mapped fixture.

`failWith(status, body)` drives the upstream-failure paths, which is how the suite pins the
status split: vendor 401 → 502, 429 → 503, 5xx → 502, and `200` + `{status:"error"}` → 400 with
the vendor's message. **A brand's project id is persisted** in `brands.brand24_project_id`, so a
brand without one is asserted to 404 with no upstream call at all. The data-service image must
include the migration that adds the column.

## Running Locally

### Prerequisites

| Requirement | Purpose |
|-------------|---------|
| Docker Desktop (or equivalent) | PostgreSQL + PostgREST containers |
| AWS CLI + ECR access | Pull private PostgREST image |

#### Docker + ECR Authentication

The PostgreSQL suite uses a Docker Compose stack with a private image from AWS ECR:

- **Repository**: `682033462621.dkr.ecr.us-east-1.amazonaws.com/mysticat-data-service`
- **Tag**: pinned in `docker-compose.yml`
- **Account**: SpaceCat Development (AWS3338)

**First-time setup:**

1. Get AWS credentials for **SpaceCat Development (AWS3338)** from `klam.corp.adobe.com`
2. Add them to `~/.aws/credentials` under a profile name:

```ini
[spacecat-dev]
aws_access_key_id = <your-access-key-id>
aws_secret_access_key = <your-secret-access-key>
```

3. Authenticate Docker to ECR:

```bash
aws ecr get-login-password --profile spacecat-dev --region us-east-1 \
  | docker login --username AWS --password-stdin 682033462621.dkr.ecr.us-east-1.amazonaws.com
```

ECR login tokens expire after 12 hours. Re-run the command if you see `pull access denied` errors.

#### CTA companion schema dependency

`conversation-ctas.test.js` requires the owning data-service migration
`20261104090000_conversation_ctas.sql` (offers, consented requests and constraints).
[Data-service PR #181](https://github.com/Adobe-AEM-Sites/mysticat-data-service/pull/181)
merged as `76ef80585d51ccc03f9b4c19a16d18ea3e3fcf9c` and is included in
[v5.207.0](https://github.com/Adobe-AEM-Sites/mysticat-data-service/releases/tag/v5.207.0),
published on 2026-11-16. The default Compose pin includes it.
Read-only inspection of the dev ECR registry verified `v5.207.0` at digest
`sha256:530d25165b6fcc7b0f740de0696624dad4c7fdb962db277ed9b1bc472b1c42bc`.
Run the unchanged persistence suite against this published schema; do not copy
the migration into API fixtures or weaken the persistence assertions.

#### ABV customer recipes schema dependency

`custom-recipes.test.js` requires the data-service migration
`20261116150000_abv_custom_recipes_tables.sql` (recipe, vector and cascade tables), included
in the pinned image (`v5.214.0` at the time of writing; first released in `v5.211.0`). The suite also needs the recipe helpers from
`@adobe-aem-sites/spacecat-shared-data-access` (spacecat-shared PR 93). The Azure embedding
endpoint is unreachable in this environment, so the suite asserts keyword fallback and repair
failure counts, never semantic results.

### Run Tests

```bash
npx mocha --require test/it/postgres/harness.js --timeout 30000 'test/it/postgres/**/*.test.js'
```

This will:
1. Start Docker Compose (PostgreSQL + PostgREST on port 3300)
2. Wait for PostgREST readiness (up to 60s)
3. Start the dev server on port 3002 with `DATA_SERVICE_PROVIDER=postgres`
4. Run all 17 test suites
5. Tear down Docker Compose and dev server

### Run a Single Test File

```bash
npx mocha --require test/it/postgres/harness.js --timeout 30000 test/it/postgres/sites.test.js
```

### Mock-backed suites (serenity) — use `--timeout 60000`

The `serenity` suite drives the Semrush vendor **mock** containers over real
HTTPS (not in-process `nock` stubs — no live Semrush is contacted), so the round
trips are slower than the pure-DB suites and the default 30000ms is too tight.
Run it (and any other mock-backed suite) with `--timeout 60000`:

```bash
npx mocha --require test/it/postgres/harness.js --timeout 60000 test/it/postgres/serenity.test.js
```

### Environment Variables

The test harness auto-configures all environment variables. No `.env` file is needed. Key variables set by `env.js`:

| Variable | Value |
|----------|-------|
| `DATA_SERVICE_PROVIDER` | `postgres` |
| `POSTGREST_URL` | `http://localhost:3300` |
| `POSTGREST_API_KEY` | Writer JWT for mutations |
| `AUTH_PUBLIC_KEY_B64` | Ephemeral ES256 public key |
| `BRAND24_BASE_URL` | `http://localhost:8445` (the Brand24 mock) |

## CI Pipeline

The PostgreSQL IT suite runs as a GitHub Actions job via the shared `mysticat-ci` workflow:

```
build ─┬─ it-postgres       (all push/PR events)
       ├─ semantic-release   (main only)
       ├─ deploy-stage       (main only)
       └─ branch-deploy      (non-main only)
```

`it-postgres` authenticates to AWS ECR to pull the private PostgREST image.

The API requests `it-postgres-timeout-minutes: 30` for the complete job, including
checkout, dependency/image setup, the full suite and container cleanup. Mocha's
per-test timeout remains 30 seconds; a job timeout or test failure still blocks
CI. The workflow is pinned to the immutable timeout-input commit pending review
and release of [Adobe-AEM-Sites/mysticat-ci#6](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/6).
Other shared-CI consumers retain the 15-minute default. After the shared change
is released, move the caller to its released version; reverting the pin and
override restores the previous budget without changing tests.

The override is a temporary guardrail, not a demonstrated latency fix. The
October 13 rerun at `76c06edc` completed all 1,527 passing tests and container
cleanup in 10m31s, below the old 15-minute limit. The canceled run used identical
application code, tests and dependencies; its matched test execution was about
1.55x slower across the suite, not an idle post-test hang. Local full-suite
profiling identified repeated fixture resets, SQL cascades and Docker invocation
cost as substantial overhead. A rollback-only comparison found TRUNCATE slower
than the existing DELETE strategy, so neither reset semantics nor budgets were
changed on that evidence.

Compare dependency installation, imports/container readiness, hooks, test bodies
and genuine teardown separately. Mocha reports test-body durations, not fixture
hook cost; a passing test line is not a cleanup receipt. Record runner CPU/IO
telemetry before attributing broad variance to contention. The
[investigation and retirement gates](https://github.com/Adobe-AEM-Sites/mysticat-ci/issues/5)
require full finite-budget execution and explicit release/pin coordination before
retiring the workaround. PostgreSQL integration is not proof of the separate
credentialed, deployed `npm run test-e2e` suite.

## Extending the Tests

### Adding Tests for a New Entity

1. **Define seed IDs** in `shared/seed-ids.js`:

```javascript
// -- YourEntity --
export const YOUR_ENTITY_1_ID = 'ab111111-1111-4111-b111-111111111111';
export const NON_EXISTENT_YOUR_ENTITY_ID = 'ab999999-9999-4999-b999-999999999999';
```

2. **Create seed data** in `postgres/seed-data/your-entities.js`:

```javascript
export const yourEntities = [
  { id: YOUR_ENTITY_1_ID, site_id: SITE_1_ID, name: 'Test Entity' },
];
```

3. **Register seed data** in `postgres/seed.js`:

```javascript
import { yourEntities } from './seed-data/your-entities.js';
await insertRows('your_entities', yourEntities);
```

4. **Write shared test logic** in `shared/tests/your-entities.js`:

```javascript
import { expect } from 'chai';
import { SITE_1_ID, SITE_3_ID, YOUR_ENTITY_1_ID } from '../seed-ids.js';

export default function yourEntityTests(getHttpClient, resetData) {
  describe('Your Entities', () => {
    before(() => resetData());

    it('admin: lists all entities', async () => {
      const http = getHttpClient();
      const res = await http.admin.get(`/sites/${SITE_1_ID}/your-entities`);
      expect(res.status).to.equal(200);
    });

    it('user: returns 403 for denied site', async () => {
      const http = getHttpClient();
      const res = await http.user.get(`/sites/${SITE_3_ID}/your-entities`);
      expect(res.status).to.equal(403);
    });
  });
}
```

5. **Create wiring file** in `postgres/your-entities.test.js`:

```javascript
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import yourEntityTests from '../shared/tests/your-entities.js';
yourEntityTests(() => ctx.httpClient, resetPostgres);
```

### Adding Tests to an Existing Entity

Add new `it(...)` blocks inside the existing shared test file. The wiring files don't need changes.

### Using the Assertion Helpers

```javascript
import {
  expectISOTimestamp,   // Validates ISO 8601 + within +/-1hr
  expectBatch201,       // Validates 201 batch-create envelope
  expectBatch207,       // Validates 207 multi-status envelope
  sortById,             // Deterministic ordering for assertions
  expectNonEmptyString, // Validates non-empty string fields
} from '../helpers/assertions.js';
```

### Using the HTTP Client

The HTTP client provides three authenticated personas:

```javascript
const http = getHttpClient();

// Admin requests (full access)
const res = await http.admin.get('/sites');
const res = await http.admin.post('/sites', { baseURL: 'https://example.com' });
const res = await http.admin.patch('/sites/123', { deliveryType: 'aem_cs' });

// User requests (ORG_1 access only)
const res = await http.user.get(`/sites/${SITE_1_ID}`);

// Trial user requests
const res = await http.trialUser.get('/user-activities');

// DELETE with body (workaround for bodyData middleware)
const res = await http.user.deleteWithBody('/sites/123/url-store', { urls: [...] });
```

Response shape: `{ status: number, headers: object, body: object | string }`

## Troubleshooting

### PostgreSQL Suite

**`EADDRINUSE: port 3300`**
- Docker Compose containers are still running from a previous run
- Clean up: `cd test/it/postgres && docker-compose down -v`

**`Error: ECR authentication failed`**
- The PostgREST image is hosted in a private ECR registry
- Authenticate: `aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin 682033462621.dkr.ecr.us-east-1.amazonaws.com`

**`PostgREST not ready after 60 attempts`**
- Check Docker containers: `docker ps`
- Check PostgREST logs: `cd test/it/postgres && docker-compose logs postgrest`
- Ensure Docker has enough resources allocated

**`column "X" does not exist` when seeding**
- The PostgreSQL schema is managed by dbmate migrations in the Docker image
- Seed data columns must match the schema exactly (snake_case)
- Check available columns: `cd test/it/postgres && docker-compose exec db psql -U postgres -d mysticat -c "\d your_table"`

**`EADDRINUSE: port 3002`**
- The dev server port is in use (possibly from a crashed previous run)
- Kill it: `lsof -ti:3002 | xargs kill -9`

**Tests pass locally but fail in CI**
- Ensure seed data is deterministic (no `Date.now()`, no random values)
- Check that all seed IDs are valid UUIDv4 (position 13 = `4`, position 17 in `{8,9,a,b}`)
- CI uses `--timeout 30000` per test and a separate 30-minute whole-job budget.
  An Actions annotation about maximum execution time refers to the job budget,
  not Mocha's test timeout. Check setup, suite and cleanup duration separately.

**`resetData()` seems to not work**
- Each `describe` block should call `before(() => resetData())` - not `beforeEach`
- `beforeEach` would re-seed before every single `it()`, which is slow and usually unnecessary

**Access control test returns unexpected status**
- Verify the seed data places the target entity under the correct org
- `user` persona can only access ORG_1 entities; ORG_2 entities should return 403
- `admin` persona has access to everything

## Current Test Counts

| Suite | Passing | Pending | Notes |
|-------|---------|---------|-------|
| PostgreSQL | 272 | 5 | Pending: DELETE body parsing (3), mutation skips (2) |
