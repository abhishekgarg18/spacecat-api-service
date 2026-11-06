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

export default function workspaceTreeFixture() {
  const root = '00000000-0000-4000-8000-000000000001';
  const child = '00000000-0000-4000-8000-000000000002';
  const nested = '00000000-0000-4000-8000-000000000003';
  const foreign = '00000000-0000-4000-8000-000000000004';
  return {
    root,
    child,
    nested,
    foreign,
    organization: { getSemrushWorkspaceId: () => root },
    family: [
      {
        id: nested, parent_id: child, title: 'Nested', owner: 'not exposed',
      },
      { id: root, parent_id: foreign, title: 'Hidden root' },
      { id: child, parent_id: root, title: 'Child' },
    ],
    expected: {
      rootWorkspaceId: root,
      complete: true,
      workspaces: [
        { id: child, title: 'Child', parentId: root },
        { id: nested, title: 'Nested', parentId: child },
      ],
    },
  };
}
