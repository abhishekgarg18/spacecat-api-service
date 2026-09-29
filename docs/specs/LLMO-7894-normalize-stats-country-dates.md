# Normalize StatsByCountry dates for Semrush

| Field | Value |
|-------|-------|
| **Status** | Implemented |
| **Author** | Char |
| **Created** | 2026-09-28 |
| **Updated** | 2026-09-28 |
| **Decided** | N/A |
| **Approvers** | N/A |
| **Jira** | LLMO-7894 |

## Summary

Normalize day-level dates to month-level dates only when the API service calls
Semrush's `StatsByCountry` RPC. This works around a Semrush defect that returns
`NotFound` for `YYYY-MM-DD` values while preserving the selected daily range for
all other AI Visibility requests.

## Problem statement

### Current state

The AI Visibility UI sends the latest available day to the
`/v1/brand/stats-by-country` route for daily presets such as Last 7 days and
Last 30 days. The API service forwards that value unchanged as the Semrush
`targetDate`.

Semrush currently returns `NotFound` for an exact date such as `2026-09-27`.
The same RPC succeeds when it receives the month value `2026-09`.

### Desired state

The API service sends `YYYY-MM` to `StatsByCountry`, while every other AI
Visibility handler keeps its existing date behavior.

### Gap analysis

The protobuf contract accepts both `YYYY-MM` and `YYYY-MM-DD`, but the current
Semrush implementation does not support the day-level form for this RPC. The
API service needs a bounded compatibility adjustment at the vendor boundary.

## Goals and non-goals

### Goals

- Convert `YYYY-MM-DD` to `YYYY-MM` for `StatsByCountry`.
- Preserve an existing `YYYY-MM` value.
- Keep all other AI Visibility request dates unchanged.
- Cover the compatibility behavior with focused unit tests.

### Non-goals

- Change the UI date-range model or selected filter value.
- Change dates sent to other Semrush RPCs.
- Address transient `ECONNRESET` responses.
- Add retries or change general gRPC error handling.

## Proposed solution

### Overview

Normalize the `date` query parameter inside the `StatsByCountry` handler before
constructing the protobuf request. The normalization applies only to a valid
day-level ISO value. Monthly values and missing values pass through unchanged.

### Technical design

- Add a small date-normalization function beside the handler.
- Match only the `YYYY-MM-DD` form and return its `YYYY-MM` prefix.
- Pass the normalized value as `target_date` to
  `StatsByCountryRequestSchema`.
- Do not modify shared date helpers because no other RPC needs this workaround.

### Implementation phases

**Phase 1: Compatibility fix**

- Add the handler-local normalization.
- Add unit coverage for daily, monthly, and missing dates.
- Run the focused handler tests and repository lint checks for the changed files.

## Alternatives considered

| Approach | Pros | Cons | Verdict |
|----------|------|------|---------|
| Normalize in `spacecat-api-service` | Keeps vendor behavior at the integration boundary and protects every client | Requires a temporary backend compatibility rule | Selected |
| Normalize in `project-elmo-ui` | Small client-side change | Leaks vendor behavior into the UI and does not protect other callers | Rejected |
| Wait for the Semrush fix | No Adobe workaround | Last 7 days and Last 30 days remain broken until the upstream release | Rejected |
| Normalize dates for every AI Visibility RPC | Consistent formatting | Changes valid daily semantics for unrelated calls | Rejected |

### Decision rationale

The API service owns the Semrush gRPC integration. A handler-local adjustment
contains the workaround, preserves the public Adobe API contract, and avoids
changing unrelated daily queries.

## Success criteria

### Functional requirements

- [x] A `date=2026-09-27` request sends `targetDate: "2026-09"` to Semrush.
- [x] A `date=2026-09` request sends `targetDate: "2026-09"` unchanged.
- [x] A request without `date` keeps `targetDate` unset.
- [x] Other AI Visibility handlers continue to receive exact daily dates.

### Non-functional requirements

- [x] The change adds no extra network calls.
- [x] Existing error mapping remains unchanged.
- [x] The compatibility logic remains scoped to `StatsByCountry`.

### Validation plan

- [x] Run the focused `stats-by-country` unit test file.
- [x] Run ESLint on the changed source and test files.
- [x] Confirm the test spy receives the expected protobuf `targetDate`.

## Dependencies

### External dependencies

- Semrush `BrandService.StatsByCountry`: accepts month-level target dates while
  its day-level support is being corrected.

### Internal dependencies

- The existing AI Visibility route and protobuf request builder in
  `spacecat-api-service`.

## Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| Monthly input has different snapshot semantics from the selected latest day | Low | Medium | Semrush confirmed its UI uses the monthly form for this RPC; scope the change to `StatsByCountry` |
| The workaround remains after Semrush fixes day-level dates | Medium | Low | Keep the logic isolated and remove it when Semrush confirms compatible behavior |
| Broad normalization changes other requests | Low | High | Use a handler-local helper and focused regression tests |

## Open questions

None.

## References

- [LLMO-7894](https://jira.corp.adobe.com/browse/LLMO-7894)
- `src/support/ai-visibility/handlers/v1/brand/stats-by-country.js`
- `test/support/ai-visibility/handlers/v1/brand/stats-by-country.test.js`

## Revision history

| Date | Author | Changes |
|------|--------|---------|
| 2026-09-28 | Char | Initial draft |
| 2026-09-28 | Char | Marked implemented after focused tests and lint passed |
