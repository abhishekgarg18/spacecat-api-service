# Proposed runbook: inspecting duplicate sibling category/tag names (Serenity)

Status: PROPOSED. Read-only inspection steps are safe to run. Every change step
needs the approval named below. Nothing here is automated, and no step was run
against production while writing this.

## When
A CSV import or `POST /serenity/tags` returns 409 `ambiguousTagName` ("multiple
sibling tags match ... rename or delete the duplicate first"). Since the fix, the
failed row (and the 409 body) carries `details: { name, parentId, tags: [{ id, name }] }`.

## 1. Inspect (read-only)
1. Take `parentId` and the listed tag ids from the job's `failed[]` row or the 409 body.
   Without them, list the children of the parent with `GET .../serenity/tags?parentId=<id>`
   and group names by NFKC + lowercase (the fold in `tagNameMatchKey`).
2. Confirm the matches are siblings (same `parentId`) in the same workspace and
   project. The same name under a different parent is valid; leave it alone.
3. For each candidate tag, record: id, exact name, number of prompts using it, child
   tags, and creation/last-update time if available. Prompt counts and listing come
   from the supported prompt list endpoint filtered by tag id. Never use direct SQL.
4. Record the prompts whose mapping differs from the original CSV. Later customer
   edits must not be overwritten.
5. Capture the current state (ids, names, parent, prompt ids per tag) in the ticket
   before any change.

## 2. Choose an owner (human decision)
- The customer or CSM names the one tag to keep, from the listed ids.
- "Oldest", "most used" or "first listed" are inputs to the discussion, never the rule.
- Decide whether each non-kept tag is renamed (keeps its prompts and stays separate)
  or merged into the kept one (prompts must be re-assigned first).

## 3. Approval
Written approval from the customer owner and the on-call engineer lead, recorded
with the exact tag ids and the chosen operation. Production changes follow the normal
change process.

## 4. Supported operations (only after approval)
- Rename: `PATCH /serenity/tags/{tagId}` (an `ambiguousPath` tag stays mutable so the
  rename can clear the conflict). The new name must not fold-match any sibling.
- Re-assign prompts: supported prompt update/bulk-tag endpoints with explicit tag ids,
  one prompt set at a time.
- Delete: only a tag with zero prompts and zero children, through the supported tag
  delete. Never delete a tag that still carries prompts.
- No direct database or Semrush-console edits unless a separate approval says so.

## 5. Verify after the change
1. List the parent's children again; no two names share a fold.
2. Prompt counts: kept tag + moved prompts equals the sum recorded in step 1; total
   library prompt count is unchanged.
3. Spot-check prompts customers edited later still carry their chosen mapping.
4. Re-run a name-only import of one affected row in a non-production or customer-approved
   way; confirm it resolves to the kept tag and writes no new tag.
5. Confirm publication state is confirmed live, not staged/pending.
6. Close the ticket with before/after evidence.

## Limits
Case-insensitive uniqueness is not enforced upstream (exact (parent, name) only,
per `indexLevelByName`). Native Semrush writers and other service instances can
still create case twins; the service only detects them on the next read and fails closed.
