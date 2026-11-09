/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/**
 * ⚠️  NOT wired into the baseline seed, NOT run today.
 *
 * The durable ABV onboarding claim (spec §8) is owned by mysticat-data-service
 * (**PR #1106**, released in v5.145.0 — the `abv_onboarding_claims` table + `wrpc_acquire` /
 * `wrpc_finalize` / `wrpc_invalidate` RPCs) and surfaced to api-service by the
 * `AbvOnboardingClaim` model in `@adobe/spacecat-shared-data-access` 4.36.0 (**PR #1954**,
 * installed here). The remaining blocker is the IT DB image: the pinned
 * `mysticat-data-service` image in docker-compose.yml predates v5.145.0 and contains
 * neither the table nor the RPCs.
 *
 * The executor integration tests (b/c/d in shared/tests/abv-onboarding.js) are therefore
 * `it.skip`-ped. This module is the DB-side scaffolding to enable them once both PRs land:
 * it creates the table + RPCs directly against the dockerized Postgres (the same
 * `docker exec … psql` escape hatch seed.js uses for `blackboard_fact` / partitions that
 * PostgREST can't write), then reloads PostgREST's schema cache so the RPCs are callable
 * over `/rpc/wrpc_*` (the surface the released model uses).
 *
 * The DDL below is DERIVED FROM THE EXECUTOR'S CONTRACT (see
 * `src/support/abv-onboarding/executor.js`): `acquire({ imsOrgId, baseURL, factId, leaseMs })`
 * → `{ acquired, claim }`; `finalize(claim, { status, artifacts?, reason? })`;
 * `invalidate({ imsOrgId, baseURL })`. It is a best-effort starting point and **MUST be
 * reconciled with the authoritative DDL in mysticat-data-service PR #1106** (column names,
 * grant matrix, RPC signatures) before the executor IT is un-skipped — do not treat it as
 * the source of truth.
 */

/* eslint-disable no-console */
import { execFileSync } from 'child_process';
import { POSTGRES_CONTAINER } from '../setup.js';

const POSTGRES_DB = 'mysticat';

/**
 * Table + compare-and-set RPCs, contract-derived (see the file header). One `psql -c`
 * batch. Idempotent (`IF NOT EXISTS` / `CREATE OR REPLACE`) so a re-run is a no-op.
 */
export const ABV_ONBOARDING_CLAIMS_DDL = `
CREATE TABLE IF NOT EXISTS abv_onboarding_claims (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ims_org_id     text NOT NULL,
  base_url       text NOT NULL,
  fact_id        text NOT NULL,
  status         text NOT NULL DEFAULT 'IN_PROGRESS',
  holder         text,
  lease_expires_at timestamptz,
  artifacts      jsonb,
  reason         text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT abv_onboarding_claims_org_url_unique UNIQUE (ims_org_id, base_url)
);

-- acquire(): compare-and-set. Wins for no claim, a FAILED/CONFLICT claim, or an
-- IN_PROGRESS claim whose lease has expired (crashed holder). NEVER a COMPLETED claim.
CREATE OR REPLACE FUNCTION wrpc_acquire(
  p_ims_org_id text, p_base_url text, p_fact_id text, p_lease_ms bigint
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE
  v_holder text := gen_random_uuid()::text;
  v_row abv_onboarding_claims%ROWTYPE;
BEGIN
  INSERT INTO abv_onboarding_claims (ims_org_id, base_url, fact_id, status, holder, lease_expires_at)
  VALUES (p_ims_org_id, p_base_url, p_fact_id, 'IN_PROGRESS', v_holder, now() + (p_lease_ms || ' milliseconds')::interval)
  ON CONFLICT (ims_org_id, base_url) DO UPDATE
    SET status = 'IN_PROGRESS', holder = v_holder, fact_id = p_fact_id,
        lease_expires_at = now() + (p_lease_ms || ' milliseconds')::interval, updated_at = now()
    WHERE abv_onboarding_claims.status IN ('FAILED', 'CONFLICT')
       OR (abv_onboarding_claims.status = 'IN_PROGRESS' AND abv_onboarding_claims.lease_expires_at < now())
  RETURNING * INTO v_row;

  IF v_row.id IS NOT NULL THEN
    RETURN jsonb_build_object('acquired', true, 'claim', to_jsonb(v_row));
  END IF;
  SELECT * INTO v_row FROM abv_onboarding_claims WHERE ims_org_id = p_ims_org_id AND base_url = p_base_url;
  RETURN jsonb_build_object('acquired', false, 'claim', to_jsonb(v_row));
END;
$$;

-- finalize(): lease-fenced terminal write (holder must match). ONBOARDED → COMPLETED.
CREATE OR REPLACE FUNCTION wrpc_finalize(
  p_ims_org_id text, p_base_url text, p_holder text, p_status text, p_artifacts jsonb, p_reason text
) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE v_row abv_onboarding_claims%ROWTYPE;
BEGIN
  UPDATE abv_onboarding_claims
     SET status = p_status, artifacts = p_artifacts, reason = p_reason, holder = NULL, updated_at = now()
   WHERE ims_org_id = p_ims_org_id AND base_url = p_base_url AND holder = p_holder
  RETURNING * INTO v_row;
  RETURN to_jsonb(v_row);
END;
$$;

-- invalidate(): offboard safeguard — drop a COMPLETED claim so a later re-onboard is
-- not falsely short-circuited (Task 6 / spec §8).
CREATE OR REPLACE FUNCTION wrpc_invalidate(
  p_ims_org_id text, p_base_url text
) RETURNS void LANGUAGE sql AS $$
  DELETE FROM abv_onboarding_claims WHERE ims_org_id = p_ims_org_id AND base_url = p_base_url;
$$;

-- Make the new RPCs visible over PostgREST immediately.
NOTIFY pgrst, 'reload schema';
`;

/**
 * Creates the `abv_onboarding_claims` table + `wrpc_*` RPCs against the dockerized
 * Postgres and reloads PostgREST's schema cache. Call from the executor IT's `before`
 * once the IT DB image is bumped (mirrors seed.js's psql escape hatch).
 */
export function seedAbvOnboardingClaimsSchema() {
  execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB,
    '-v', 'ON_ERROR_STOP=1', '-c', ABV_ONBOARDING_CLAIMS_DDL,
  ], { stdio: 'pipe', timeout: 15_000 });
}

/**
 * Truncates the claims table between executor-IT cases (the table is outside the
 * baseline `clearData` set, which only knows the released schema).
 */
export function clearAbvOnboardingClaims() {
  execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB,
    '-c', 'TRUNCATE abv_onboarding_claims;',
  ], { stdio: 'pipe', timeout: 10_000 });
}
