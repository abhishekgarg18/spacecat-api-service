# Live API end-to-end tests

`npm run test-e2e` targets deployed services, not the local PostgreSQL integration
stack. `ENVIRONMENT=dev` selects `https://spacecat.experiencecloud.live/api/ci`;
`ENVIRONMENT=prod` selects `/api/v1`.

Manual dispatch of `.github/workflows/e2e-tests.yaml` runs **DEV only**, with
`npm run test-e2e -- --forbid-pending`. Missing fixtures, skipped suites,
authentication failures and cleanup failures must not become green coverage.
The daily schedule retains its existing PROD and DEV matrix and command.

The workflow reuses the released shared Node/NPM setup for private Git
dependencies and consumes existing repository-managed credentials. Do not paste
secret values into logs or issues. Local runs require the DEV import key and
the credentials required by each suite; missing credentials are not proof that
the deployed service passed.

DEV customer-API requests use the existing S2S session login, with a local
`IMS_ACCESS_TOKEN` fallback when no S2S pair is configured. Explicit legacy API
key probes and scheduled PROD authentication are preserved. A configured login
failure never silently falls back to a key. Partial S2S pairs and empty session
tokens are errors. Tokenless route-rejection tests need no login credentials.
Suggestion fixture discovery fails explicitly on HTTP/network errors or missing
fixtures instead of swallowing them as skipped coverage.

Manual runs verify the DEV healthcheck's build number against a successful
GitHub CI run for the checkout SHA before live mutations, then verify that the
version remains unchanged after the suite, including on test failure. The token
has only repository contents/Actions read permissions; secret values are not
printed. Blocked HTTPS, another branch's deployment and a changed version fail
the run rather than becoming deployed-PR proof.

Both `gh-hosted` and the existing 4-core runner failed curl/native HTTPS before
TLS, including IPv4-only probes; there was no configured proxy. The runner
comparison was ineffective and removed. Keep the original approved runner and
TLS validation. Adobe's [runner network guide](https://wiki.corp.adobe.com/spaces/git/pages/4003752132/gh-hosted+Runners+-+Network+Connectivity)
documents default-deny public egress and security-approved FQDN allowlisting.
`spacecat.experiencecloud.live:443` is absent from its published allowlist and
requires effective-policy confirmation/approved access before these runners can
reach it. Do not switch to unapproved runners, alternate origins or hardcoded
IPs to bypass that policy.

Import tests create live jobs. They register each valid returned ID before
validation/polling and delete only their tracked jobs after each test. Cleanup
removes an ID from tracking only after a confirmed `204`; a failure remains
visible with the ID retained.

Record the checkout SHA, deployed service identity, target, exact command,
pass/fail/pending counts and created/deleted job IDs. Checkout SHA alone does not
identify the running service. A DEV run is not current-PR deployed proof unless
its deployed version is independently verified. This workflow does not deploy,
enable sharing or authorize production mutations.
