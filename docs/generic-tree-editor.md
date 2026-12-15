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

Implementations live in the platform host:

| Descriptor | File | Backing |
| --- | --- | --- |
| Meta hierarchy | `meta-tree-descriptor.ts` | `portal.sp_session_meta_tree_*` |
| Workflow graph | `workflow-tree-descriptor.ts` | In-memory spec + child-types API |
| Operator views | `view-tree-descriptor.ts` | `DefinitionJson` tree (`definitionVersion: 2`) + SQL compiler |

Workflows, dashboards, and other surfaces can add descriptors that call their own APIs while reusing `TreeEditor`, `TreeContextMenu`, and `TreeDiagram`.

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
| Operator view tree compiler | `workflow_engine/sql_pg/portal_operator_view_tree_compiler.sql` |

### Operator view trees (phase D)

Saved views store a **relationship tree** in `portal.operator_view.params_json` when `definitionVersion` is `2`:

- **Anchor** node: semantic entity for the view (`inv.item`, `core.organization`, …).
- **Field** nodes: columns from the entity (or from an N:1 branch).
- **N:1** (`relation_n1`): `LEFT JOIN` along `portal.semantic_relation` keys; child fields nest under the branch.
- **1:N** (`relation_1n`): references another saved view on the related class; that view’s `outputAggregations` compile to a **grouped `LATERAL` subquery** on the relationship FK (no row fan-out on the parent).
- **Default-view inheritance**: `isDefaultView` + `inheritanceOverrides` on a Meta class view; parent default tree is derived from the class’s Meta parent chain (no `ParentView` link). Subclasses store overrides only (hide, relabel, reorder, add).

Legacy flat definitions (columns/filters without `definitionVersion`) open in the tree editor unchanged at read time; saving from the **Tree** tab writes version `2` only.

HTTP:

- `GET /api/portal/views/relations?entityCode=<ns>.<code>` — allowed semantic relationships for context menus.
- `POST /api/portal/views/run-tree` — `portal.sp_session_run_operator_view_tree` (server-side compile; permissions and G1 stripping in subqueries).

Apply order: `workflow_engine/sql_pg/apply_schema.sh` runs the session meta-tree API scripts after portal RBAC and record-editor gates. The view-tree compiler runs after `portal_session_semantic_editors_api.sql`. Child apps that extend GoliathApp run the same apply list against their environment database; they do not ship duplicate tree SQL unless they add new session functions.

HTTP (platform host BFF):

- `GET /api/portal/meta-tree?class=<name>` — tree rows
- `GET /api/portal/meta-tree/child-types?class=<name>&parentObjId=<optional>` — each type includes optional `branchKind`, `minCard`, and `maxCard` from `Meta.MetaLinks`.
- `POST /api/portal/meta-tree` — `move` / `delete`

Pages: `/app/meta/trees`, `/app/meta/objects` (tree-shaped classes), `/app/admin/navigation` (NavTree).

See also [nav-tree-meta.md](nav-tree-meta.md) for NavNode registration and legacy `portal."NavTree"` compatibility.