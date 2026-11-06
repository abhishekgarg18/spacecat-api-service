# CT-TREE: organization workspace reader

The W1 callable boundary is `readWorkspaceTree` in
[`src/support/serenity/workspace-tree.js`](../src/support/serenity/workspace-tree.js).
It supports W4, M1a and T1 without activating those consumers or changing existing
project resolution. It does not expose a customer HTTP endpoint.

## Calling boundary

Resolve and authorize the organization server-side before calling the reader.
Its root comes exclusively from `organization.getSemrushWorkspaceId()`.
Never construct that organization binding from a request-body workspace ID.

```js
import { createSerenityTransport } from '../src/support/serenity/rest-transport.js';
import {
  readWorkspaceTree, validateStoredWorkspaceId,
} from '../src/support/serenity/workspace-tree.js';

const transport = createSerenityTransport({ env, imsToken, signal });
const tree = await readWorkspaceTree(authorizedOrganization, { transport });
const workspace = validateStoredWorkspaceId(tree, storedProjectWorkspaceId);
```

The reader uses the existing typed `SerenityTransport.listWorkspaceFamily`.
Credentials enter only at that transport boundary. No public API key or global
workspace inventory is required. The injected transport must read the authoritative
family for the bound root; callers must not substitute request-body records or
a visibility-filtered subset.

## Output

```json
{
  "rootWorkspaceId": "00000000-0000-4000-8000-000000000001",
  "complete": true,
  "workspaces": [
    {
      "id": "00000000-0000-4000-8000-000000000002",
      "title": "Child",
      "parentId": "00000000-0000-4000-8000-000000000001"
    },
    {
      "id": "00000000-0000-4000-8000-000000000003",
      "title": "Nested",
      "parentId": "00000000-0000-4000-8000-000000000002"
    }
  ]
}
```

Records are ordered by canonical lowercase UUID. IDs, titles, parent relationships
and membership come from the authoritative User Manager
`/v1/workspaces/{root}/family` array. The family must contain the root, unique valid
IDs, nonblank string titles for descendants and parents connecting every descendant
to that root; cycles and disconnected members fail closed. The selected root's own
parent may lie outside the family. `rootWorkspaceId` is internal scope metadata, not
a selectable record: the root's title and other fields are never returned.
Unknown vendor fields are excluded.

An empty `workspaces` array means a successful root-only family. Missing binding,
hierarchy failure and malformed records cannot produce that result. `complete`
means every record in the authoritative family response passed validation; it does
not independently prove that the upstream principal can see every organization
workspace or that the response is an atomic snapshot. Full family visibility is an
activation gate. Do not retain trees as authorization grants or deletion evidence.

## Completeness and errors

The reader validates the whole family before returning any descendants. Invalid
IDs, duplicate IDs, missing parents, missing or blank descendant titles, cycles
and disconnected records discard the whole result. There is no partial-success
return. Timeouts, retries and caller cancellation remain owned by the existing
transport; pass the caller's abort signal when creating it.

`WorkspaceTreeError` has a stable `code` and a matching safe message. Its optional
numeric `upstreamStatus` preserves typed family transport statuses, including
authentication failures, rate limits and transport timeouts (`504`). It does not
retain upstream bodies, raw exception messages, credentials or foreign titles.
It is a callable-domain error, not an HTTP response or automatic deletion action.

| Code | Meaning |
| --- | --- |
| `ORGANIZATION_WORKSPACE_BINDING_MISSING` | Missing or invalid stored organization root; the transport is not called |
| `WORKSPACE_HIERARCHY_UNAVAILABLE` | Family transport failed |
| `WORKSPACE_HIERARCHY_INVALID` | Malformed, rootless, duplicate, cyclic or disconnected family, or invalid descendant title |
| `STORED_WORKSPACE_ID_INVALID` | Stored project ID is missing or malformed |
| `STORED_WORKSPACE_ID_IS_ROOT` | Root is not a selectable descendant |
| `STORED_WORKSPACE_ID_FOREIGN_OR_MISSING` | Well-formed ID is not in this successful descendant tree |

Call `validateStoredWorkspaceId` only with the result of a successful
`readWorkspaceTree`. It returns the matched descendant record. A foreign-or-missing
ID is deliberately ambiguous: it does not prove global deletion. Upstream failures
must not be converted to stored-ID failures, root fallback, adoption, tombstones
or repair.

## Executable fixture

[`test/fixtures/serenity/workspace-tree.js`](../test/fixtures/serenity/workspace-tree.js)
exports a fresh root/child/nested-child fixture and a foreign workspace ID,
including its expected CT-TREE. The callable tests execute it through the real reader:

```bash
npm run test:files -- test/support/serenity/workspace-tree.test.js
```

No live vendor names, customer inventories or credentials are stored in the fixture.

## Integration and activation gates

This is contract/fixture Delivery, part of
[LLMO-9092](https://jira.corp.adobe.com/browse/LLMO-9092).
Before unattended activation, demonstrate authorized machine access to the full
User Manager family without an initiating user, including permissions, titles,
actual rate-limit behavior, all descendants, root exclusion, stored-ID validation
and cross-root isolation in dev. A user-IMS family probe does not satisfy this
gate or R6a. The machine-read interface and its authorization must be agreed with
Semrush; internal API exposure through Styx/Stargate is the recommended direction,
not a per-user or technical-account public API key.

Semrush's discovery and machine-read guidance:

https://adobesemrush.slack.com/archives/C0CB99HSCC8/p1793892074054669

Project-row integration remains blocked on P-A/CT-ROW:
[LLMO-9081](https://jira.corp.adobe.com/browse/LLMO-9081).
W1 neither adds project columns nor changes writers, resolvers, flags or deployments.
