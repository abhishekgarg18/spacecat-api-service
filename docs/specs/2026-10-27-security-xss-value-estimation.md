# security-xss value estimation (SITES-54515)

Source: ASO Estimation — Implementation Spec, §10 Security
(wiki pageId 4028238930). Companion to the security-vulnerabilities, security-permissions,
security-permissions-redundant and security-csp estimations computed in
`spacecat-audit-worker` (`src/common/security-value-estimation.js`).

## Why it lives here

No audit produces `security-xss` opportunities. Adobe ops create them and add confirmed
findings through the generic opportunity/suggestion endpoints of this service (backoffice
Opportunities Wizard). There is no audit run to recompute the value, so the service recomputes
it whenever a finding is added, removed or changes status.

## Formula

| Item | Value |
|---|---|
| Unit | one confirmed finding = one open suggestion |
| Open statuses | `NEW`, `APPROVED` (`PENDING_VALIDATION` is hidden from customers; `IN_PROGRESS` already has an autofix) |
| Hours per finding | 2–6 h |
| Rate | $350/h (agency security rate) |
| Labor saved | open findings × 2–6 h × $350, one-time, USD rounded to 2 decimals |
| Risk avoided | $2,500–$12,500 per year while at least one finding is open; omitted otherwise |

Worked example (wiki example D): 1 finding → 2–6 h, $700–$2,100, risk booked.

## Output on opportunity `data`

```json
{
  "laborSaved": { "hours": { "low": 2, "high": 6 }, "usd": { "low": 700, "high": 2100 } },
  "riskAvoided": { "annual": { "low": 2500, "high": 12500 }, "category": "security" },
  "valueMeta": {
    "model": "security-xss-value-v1",
    "unit": "finding",
    "rawUnits": 1,
    "units": 1,
    "rate": 350
  }
}
```

With no open finding, labor is zero, `units`/`rawUnits` are 0 and `riskAvoided` is removed.
Other keys on `data` are kept.

## Triggers (`src/controllers/suggestions.js`)

`refreshSecurityXssValue` (`src/support/security-xss-value.js`) runs after:

- `createSuggestions`, when at least one suggestion was created. The handler now loads the
  opportunity and returns 404 unless it belongs to the request site, before creating anything.
- `patchSuggestion`, when the status changed
- `patchSuggestionsStatus`, once per request when any status changed
- `removeSuggestion`, after a successful removal (outside the removal's error handling)
- `autofixSuggestions`, after suggestions move to `IN_PROGRESS` (not for `assess`, which leaves
  statuses unchanged)

Every caller passes the opportunity entity it already loaded and checked against the request
site. For other opportunity types the helper returns without a database call. For
`security-xss` it re-reads the opportunity and its suggestions, counts open ones, and saves.
`getSuggestions()` fetches every page when no limit is given. It is best-effort: errors are
logged with `[security-xss-value]` (message and error object) and the previous value is kept;
the request result is unchanged.

The value is stored rather than computed at read time to match the other security types, which
spacecat-audit-worker stores on `data`, so every consumer reads one shape from one place.

## Known gaps

- Status changes written outside this service (for example by other workers) are not
  recomputed until the next change made through these endpoints.
- `src/controllers/fixes.js` changes suggestion statuses without a refresh. Revert moves
  `FIXED` to `IN_PROGRESS` (and restores `FIXED` on failure), and rollback of a failed fix
  marks its suggestions `SKIPPED`; these suggestions are normally already outside the open
  statuses, so the count does not change. A linked suggestion still `NEW`/`APPROVED` when its
  fix is rolled back keeps the old value until the next change.
- Last writer wins: the refresh re-reads just before saving, but a concurrent suggestion change
  or opportunity `PATCH` between that read and the save can leave a stale count or be
  overwritten. The next suggestion change corrects the count.
- `PATCH` on the opportunity replaces `data` wholesale; a client sending stale value fields can
  overwrite the value until the next suggestion change.
- The formula is duplicated from the audit-worker shared module; moving it to
  `spacecat-shared` would remove the duplication.
