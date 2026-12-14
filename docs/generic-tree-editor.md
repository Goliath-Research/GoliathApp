# Generic tree editor (platform-ui)

Tree-shaped Meta data (and future workflow, view, and dashboard trees) is edited through a **descriptor-driven** UI in `@goliath/platform-ui`. The host supplies a `TreeDescriptor`; `TreeEditor` and `TreeDiagram` stay free of NavTree, workflow, or portal specifics.

## TreeDescriptor

| Method | Role |
| --- | --- |
| `load()` | Fetch flat nodes (`key`, `parentKey`, `label`, `typeKey`, optional `detail`) in sibling order. |
| `allowedChildren(parent)` | Types the user may add under `parent` (`null` = top level). |
| `paramSchema(node, childTypeKey?)` | Schema bundle for `SchemaPropertyGrid` (create when `childTypeKey` is set; edit when `node` is set). |
| `add(parent, childTypeKey, position, document)` | Create a node and place it in the tree. |
| `update(node, document)` | Persist parameter edits. |
| `move(node, parentKey, position)` | Reparent or reorder. |
| `delete(node)` | Remove a leaf. |
| `diagramData(nodes)` | Read-only graph projection for React Flow. |

Implementations live in the platform host (see `apps/platform-host/src/lib/meta-tree-descriptor.ts` for Meta). Workflows, operator views, and dashboards can add descriptors that call their own APIs while reusing `TreeEditor`, `TreeContextMenu`, and `TreeDiagram`.

## UI behavior

- Per-node **context menu**: Add child (submenu of allowed types), Edit parameters, Add sibling, Move up/down, Move to…, Delete.
- Opens on **right-click**, the row **…** button, **Shift+F10** / **Menu**, and a **+** control for add-child.
- **Tree / Diagram** toggle; diagram node click selects the node in the tree.
- Drag-and-drop reparenting is unchanged from the earlier `RecordTree` behavior.

## PostgreSQL (GoliathApp and descendants)

| Object | File |
| --- | --- |
| Tree list / move / delete | `workflow_engine/sql_pg/portal_session_meta_tree_api.sql` |
| Allowed child Meta classes | `workflow_engine/sql_pg/portal_session_meta_tree_child_types.sql` |
| `branch_kind` on hierarchical MetaLinks | `workflow_engine/sql_pg/meta_metalink_branch_kind.sql` |
| Workflow step child rules (`workflow/WfStep*`) | `workflow_engine/sql_pg/portal_wf_step_tree_catalog.sql`, `seed_portal_wf_step_tree.sql` |
| ltree paths and `TreeNodes.Seq` | `workflow_engine/sql_pg/meta_model_tree_maintenance.sql` |
| NavTree catalog (`portal/NavNode`) | `workflow_engine/sql_pg/portal_nav_meta.sql` |

Apply order: `workflow_engine/sql_pg/apply_schema.sh` runs the session meta-tree API scripts after portal RBAC and record-editor gates. Child apps that extend GoliathApp run the same apply list against their environment database; they do not ship duplicate tree SQL unless they add new session functions.

HTTP (platform host BFF):

- `GET /api/portal/meta-tree?class=<name>` — tree rows
- `GET /api/portal/meta-tree/child-types?class=<name>&parentObjId=<optional>` — each type includes optional `branchKind`, `minCard`, and `maxCard` from `Meta.MetaLinks`.
- `POST /api/portal/meta-tree` — `move` / `delete`

Pages: `/app/meta/trees`, `/app/meta/objects` (tree-shaped classes), `/app/admin/navigation` (NavTree).

See also [nav-tree-meta.md](nav-tree-meta.md) for NavNode registration and legacy `portal."NavTree"` compatibility.