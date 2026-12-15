# Semantic extensions

GoliathApp ships a **core** semantic catalog (`core.*` and optional `inv.*` requests and relations) in `goliath_app/semantic/catalog.py`. Descendant applications add entities, relations, and requests without forking the runner. Registration happens in PostgreSQL; Python models, `schemas/semantic/catalog.json`, and `exo/` stay in sync through `goliath-semantic-export` and `goliath-exograph-gen`.

## Namespaces

| Namespace | Owner | Purpose |
|-----------|--------|---------|
| `core` | GoliathApp | Platform tenancy reads (organizations) |
| `inv` | GoliathApp | Optional inventory & purchasing reads (`inv.item`, `inv.stock_lot`, `inv.supplier_item`, `inv.purchase_order`) |
| `engine` | GoliathApp | Reserved for workflow-adjacent portal reads |

Each namespace row lives in `portal.semantic_namespace`. Application apply scripts insert additional namespaces and registry rows, then run `seed_semantic_catalog.py` or an app-specific seeder that calls `portal.sp_semantic_register_*`.

## Registering entities, relations, and requests

Administrators and release automation use **registration procedures** (revoked from `goliath_portal`):

- `portal.sp_semantic_register_entity`
- `portal.sp_semantic_register_attribute` (includes `p_sensitivity`: `'none'`, `'internal'`, `'sensitive'`, or `'restricted'`)
- `portal.sp_semantic_register_relation` (idempotent upsert into `portal.semantic_relation`, syncing cardinality, hierarchy, join attribute codes, navigation role, allowed transitions, and optional `"Meta"."MetaLinks"` link)
- `portal.sp_semantic_register_request`

For Meta-backed entities, `"Meta".sp_semantic_sync_meta_links(p_namespace DEFAULT NULL)` synchronizes `"Meta"."MetaLinks"` rows between Meta-backed semantic entities into `portal.semantic_relation` (also invoked automatically by `"Meta".sp_semantic_sync_class_entity`).

In Python specs (`goliath_app/semantic/spec.py`), descendant apps can define relations either as explicit `SemanticRelationSpec` entries or via JSON Schema hints (`x-goliath-relation` on properties and `x-goliath-relations` on entity schemas). `normalize_relation_hints()` normalizes both forms into first-class `SemanticRelationSpec` rows during catalog export and seeding, with explicit specs taking precedence over schema hints.

Session-authenticated callers read and manage relations through:

- `portal.sp_list_semantic_relations(p_session_token, p_entity_id)` / `portal.sp_session_list_semantic_relations(p_session_token, p_entity_id)`
- Editor procedures `portal.sp_session_semantic_list_relations_editor`, `portal.sp_session_semantic_get_relation`, `portal.sp_session_semantic_save_relation`, and `portal.sp_session_semantic_delete_relation` (mutations to `platform`, `portal`, and `core` namespaces require the God Architect role).

The committed export (`goliath-semantic-export`) generates:

- Pydantic row and parameter models
- `portal_semantic_row_types.sql` composite types
- `schemas/semantic/catalog.json` (entities with attribute `sensitivity`, `relations`, and `requests`) for drift checks in CI

After changing Python specs, regenerate the SQL, JSON, and Exograph project, apply schema, and seed:

```bash
goliath-semantic-export --catalog schemas/semantic/catalog.json \
  -o workflow_engine/sql_pg/portal_semantic_row_types.sql
goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo
bash workflow_engine/sql_pg/apply_schema.sh
python3 workflow_engine/sql_pg/seed_semantic_catalog.py
```

## Catalog-driven Exograph generation

`goliath-exograph-gen` (`goliath_app/semantic/exograph_gen.py`) deterministically generates `src/index.exo` and `src/semantic.ts` from one or more exported semantic catalog JSON files:

- **Platform catalog (`GoliathApp`):**
  ```bash
  goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo
  goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo --check
  ```
- **Descendant application catalog (merging platform + child catalog JSON):**
  ```bash
  goliath-exograph-gen \
    --catalog path/to/goliath_app/schemas/semantic/catalog.json \
    --catalog schemas/semantic/catalog.json \
    --out exo
  goliath-exograph-gen \
    --catalog path/to/goliath_app/schemas/semantic/catalog.json \
    --catalog schemas/semantic/catalog.json \
    --out exo --check
  ```

The generator emits:

- Read-only `GoliathPortalRegistry` models (`SemanticNamespace`, `SemanticEntity`, `SemanticAttribute`, `SemanticRelation`, `SemanticRequest`) over `portal`.
- Per-entity Exograph DTO types with mapped attributes and relation traversal fields (`Vector<TargetEntity>?` for `one_to_many`/`many_to_many`, `TargetEntity?` for `one_to_one`/`many_to_one`).
- Backward-compatible `runSemanticRequest` plus session-authenticated `semanticCatalog`, `semanticRelations`, `traverseSemanticRelation`, per-request typed queries, per-relation traversal queries, and `saveMetaEntityObject` (plus per-Meta-entity `create*`/`update*` mutations when `meta_class_name` is set).
- **G1 `'restricted'` sensitivity guards:** attributes marked `sensitivity = "restricted"` are annotated `@access(false)` in `.exo`, stripped from all query results in `semantic.ts`, and rejected from plaintext Exograph mutations so ciphertext never leaks and step-up/encryption boundaries cannot be bypassed.

CI enforces `goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo --check` followed by `exo build` (pinned to Exograph `0.29.1`). See [deployment](deployment.md) for the `goliath-exo` profile.

## Connecting `apps/platform-host` to Exograph

`apps/platform-host/src/server/portal/exograph.ts` provides a typed server-side GraphQL client over the generated Exograph schema:

| Environment variable | Required | Purpose |
|----------------------|----------|---------|
| `GOLIATH_EXOGRAPH_URL` | Optional | Exograph GraphQL endpoint URL. Must use `https://` (`http://` allowed only for loopback hosts such as `127.0.0.1`/`localhost`). When unset, semantic routes fall back cleanly to `portal.sp_*` over PostgreSQL. |
| `GOLIATH_EXOGRAPH_JWT_SECRET` (or `EXO_JWT_SECRET`) | Required when `GOLIATH_EXOGRAPH_URL` is set | HS256 signing secret shared with Exograph to mint short-lived JWTs carrying `{ session_token }` for `PortalAuthContext`. Never hardcoded; client fails closed if omitted while `GOLIATH_EXOGRAPH_URL` is set. |
| `GOLIATH_EXOGRAPH_TIMEOUT_MS` | Optional (default `15000`) | Request timeout in milliseconds (clamped `500`..`120000`). |

Routes wired through the client with automatic fallback to `portal.sp_*`:

- `POST /api/portal/semantic/run` (`semanticRunRequest`)
- `GET /api/portal/semantic/relations` (`semanticListRelations`, optional `?entityId=<id>`)
- `POST /api/portal/semantic/relations/traverse` (`semanticTraverseRelation` / Exograph `traverseSemanticRelation`)
- `GET /api/portal/semantic/catalog?scope=admin|entities|all` (dynamic discovery of namespaces, entities, requests, and `portal.semantic_nav_binding`)
- `GET` / `POST /api/portal/semantic/entities/[namespace]/[entity]` and `GET` / `PATCH /api/portal/semantic/entities/[namespace]/[entity]/[id]` (list, detail with outgoing/incoming relation traversal, and typed Meta-backed create/edit with G1 `'restricted'` redaction and plaintext write blocking)
- `GET /api/portal/semantic/methods` and `POST /api/portal/semantic/methods/invoke` (typed `Meta.Methods` / `portal.semantic_action_binding` discovery and invocation)

GraphQL errors carrying PostgreSQL `GS401`/`GS403`/`GS404`/`GS400`/`GS409`/`GS428` codes are mapped back to the same typed `Portal*Error` HTTP statuses as the direct PostgreSQL bridge.

## Driving `/app/admin` and `/app/entities` (Semantic UI Phase 2)

`apps/platform-host` renders two 100% child-agnostic semantic UI surfaces directly from PostgreSQL metadata (via Exograph when `GOLIATH_EXOGRAPH_URL` is configured, or `portal.sp_*` fallback when unset):

- **Global Administration (`/app/admin`, `/app/admin/[namespace]/[entity]`, `/app/admin/[namespace]/[entity]/[id]`):** Discovers entities in the platform namespaces (`platform`, `portal`, `core`). Access is gated server-side to the God Architect (user 1 / `god_architect` role) or active roles holding an authorized `Role2Node` grant under `/app/admin`.
- **Child-App User Entities (`/app/entities`, `/app/entities/[namespace]/[entity]`, `/app/entities/[namespace]/[entity]/[id]`):** Dynamically discovers all non-platform namespaces and entities scoped to the signed-in user's active role and permissions. Zero child-app routes or names are hardcoded in `GoliathApp`.

To light up entities, navigation, related-record detail views, and typed action buttons for a child app, populate:

1. **`portal.semantic_namespace`, `portal.semantic_entity`, `portal.semantic_attribute`** (via `portal.sp_semantic_register_entity` / `sp_semantic_register_attribute`): drives list columns, typed create/edit forms (strings, numbers, booleans, UTC date/time pickers, enums, reference pickers — never raw JSON textareas), and G1 `'restricted'` redaction/blocking.
2. **`portal.semantic_relation`** (via `portal.sp_semantic_register_relation` or `"Meta".sp_semantic_sync_meta_links`): drives outgoing and incoming related-record tabs on detail views, click-through navigation, and typed reference pickers for linking/creating related records.
3. **`portal.semantic_nav_binding`**: links `portal."NavTree"` nodes to `entity_id` / `request_id` with optional `permission_code`; surfaced automatically in the operator sidebar and entity catalog via `portal.sp_session_list_semantic_nav_bindings`.
4. **`Meta.Methods` + `portal.semantic_action_binding`** (derived automatically by `"Meta".sp_derive_action_methods()`): surfaces entity-bound and global actions as typed buttons and parameter modals via `portal.sp_session_list_semantic_action_bindings` and `portal.sp_session_invoke_semantic_method`, enforcing active-role permissions, G1 `'restricted'` guards, and step-up auth (`GS428`).

### Reserved `limit` framework parameter

`limit` is a reserved framework key in `portal.fn_semantic_validate_params` and `portal.sp_run_semantic_request`:

- When `limit` is present in `p_params`, validation requires an integer from `1` to `500` and raises `GS400` otherwise.
- Request `params_schema` is validated against `p_params - 'limit'`, so request schemas that set `"additionalProperties": false` do **not** need to declare `limit` in `properties`.
- The runner continues to receive the full `p_params` and caps rows by `LEAST(limit, max_rows, portal.fn_semantic_max_rows())`.
- When a primary list request declares required parameters that the generic `/app/entities/[namespace]/[entity]` page cannot supply (for example `organization_id`), the UI skips the request gracefully (falling back to the entity's Meta-class object list when `meta_class_name` is set, or rendering an empty state with an explanatory notice).

### Meta object key convention (`role = 'meta_key'`)

Generic Edit buttons and `PATCH /api/portal/semantic/entities/[namespace]/[entity]/[id]` update records via `portal.sp_session_meta_obj_update`, which requires a real `"Meta"."Objs"."ID"`. To prevent legacy/non-Meta primary keys from being sent to `sp_session_meta_obj_update`:

- **Direct Meta-backed entities** whose rows carry `obj_id` (for example from `"Meta"."V<Class>"` or `portalSessionMetaObjList`) resolve `obj_id` automatically when `meta_class_name` is set.
- **Domain-named Meta keys:** when an entity has `meta_class_name` set and no explicit `role = 'meta_key'` attribute, the host verifies whether the integer primary key resolves via `portal.sp_session_meta_obj_get` to a scoped Meta object whose `class_name` matches `meta_class_name`. When verified, **Edit** (`/app/entities/[namespace]/[entity]/[id]/edit`) and `PATCH` are enabled; otherwise (legacy non-Meta keys or mismatched classes), **Edit** stays hidden and `PATCH` returns `400`.
- **Legacy-keyed entities** whose primary list request returns a domain key (such as `customer_id` or `item_id`) that is not itself a `"Meta"."Objs"."ID"` have **Edit hidden** and `PATCH` rejected (`400`) unless the entity declares a Meta object key attribute with `role = 'meta_key'` in `portal.semantic_attribute` (canonically `code = 'meta_object_id'`, `column_name = 'meta_object_id'`) and includes that integer `"Meta"."Objs"."ID"` in each row.
- When `role = 'meta_key'` is registered on an entity, `apps/platform-host` resolves that attribute's value for Edit gating and `PATCH` updates (and hides Edit on any individual row where the value is `NULL`). The `meta_key` attribute is rendered read-only and omitted from edit payloads.

Child apps populate the convention in PostgreSQL during registration:

```sql
-- 1. Include meta_object_id (the real "Meta"."Objs"."ID") in the list request row type/query.
-- 2. Register the attribute with role = 'meta_key':
CALL portal.sp_semantic_register_attribute(
  v_entity_id,
  'meta_object_id',
  'meta_object_id',
  'integer',
  'meta_key',
  ARRAY[]::text[],
  'none'
);
```

## Auto-generated guided workflows, SSE real-time updates, and entity-bound dashboards (Semantic UI Phase 3)

Once entities, attributes, relations, and action bindings are registered in PostgreSQL, `GoliathApp` automatically derives three additional capabilities with **zero** child-app code or hand-authored workflow definitions:

### 1. Generic branching guided workflow generator (Option 2)

- **Python generator (`goliath_app/semantic/guided_workflow.py`):** `generate_guided_workflow(catalog, namespace, entity_code, ...)` deterministically traverses `portal.semantic_entity`, `portal.semantic_attribute`, `portal.semantic_relation`, and permission-filtered `portal.semantic_action_binding` / `Meta.Methods` rows to emit a `WorkflowDefinitionSpec` + typed `GuidedWorkflowPlan`:
  - `IF` branch for create-vs-select root or optional `one_to_one`/`many_to_one` links
  - `SWITCH` branch for valid alternative actions or relation `allowed_transitions` / `navigation_role` choices
  - `FOREACH` step with typed child-item collection bindings for `one_to_many` children
  - `WAIT_EVENT` node (with `event_triggers`) for async method completions
  - Cycle-safe (active DFS ancestry + `max_depth` bounded `1..6` + bounded `is_hierarchical` self-links), deterministic (`spec_hash` SHA-256), idempotent (`deploy_guided_workflow_pg` reuses active versions when `spec_hash` matches), permission-filtered by active role, and strips all G1 `'restricted'` attributes.
- **Meta class actions & PL/pgSQL procedures (`workflow_engine/sql_pg/portal_semantic_guided_workflows.sql`):**
  - Registered as engine actions `workflow.guided.generate` and `workflow.guided.step` and Meta methods `platform/Workflow.generate_guided_workflow` and `platform/Workflow.guided_step`.
  - Session-authenticated procedures: `portal.sp_session_generate_guided_workflow`, `portal.sp_session_start_guided_workflow`, `portal.sp_session_get_guided_workflow_instance`, and `portal.sp_session_advance_guided_workflow_step`.
- **`apps/platform-host` UX:** Every `/app/entities/[namespace]/[entity]` and `/app/admin/[namespace]/[entity]` list and record detail page exposes **"Start guided workflow"**, routing to `/app/workflows/guided/[instanceId]` with typed forms (`SemanticAttributeForm`, `ReferencePicker`), branch option cards, and zero raw JSON textareas.

### 2. Authenticated SSE real-time updates

- **PostgreSQL triggers (`workflow_engine/sql_pg/wf_realtime_notify.sql`):** `AFTER INSERT OR UPDATE` triggers on `wf.workflow_instance` and `wf.node_execution` publish minimal, non-sensitive metadata (IDs, node keys, status, `scope_id`, UTC timestamp — never `context_json`, `input_json`, `output_json`, or G1 restricted fields) via `pg_notify('wf_realtime_events', ...)`.
- **Authenticated SSE routes:**
  - `GET /api/portal/workflows/[instanceId]/events` (single workflow instance live updates)
  - `GET /api/portal/semantic/entities/[namespace]/[entity]/events` (entity-scoped workflow runs stream)
- Both streams enforce session auth, active role, tenant `scope_id`, and platform-namespace admin checks; strip G1 `'restricted'` and credential-like fields; emit periodic UTC heartbeats; clean up `UNLISTEN` on disconnect; and automatically fall back to lightweight JSON polling when PostgreSQL `LISTEN` or browser `EventSource` is unavailable.

### 3. Entity-bound `platform/Dashboard` templates

- **Meta class (`workflow_engine/sql_pg/platform_entity_dashboard_templates.sql`):** Registers `platform/EntityDashboardTemplate` (parent `platform/Dashboard`) with typed `Meta.Fields` and Meta method `platform/Dashboard.generate_entity_dashboard`, plus a seeded generic default template `default_entity_operations` (`*.*`).
- **God Architect governance:** Creating, editing, or deleting `platform/EntityDashboardTemplate` objects (`POST /api/portal/dashboards/entity`, `DELETE /api/portal/dashboards/entity/[templateId]`) requires God Architect (`user 1` / `god_architect` role) and accepts typed configuration parameters only (zero raw JSON).
- **4-panel live UI (`/app/entities/[namespace]/[entity]/dashboard` and `/app/admin/[namespace]/[entity]/dashboard`):** Renders **Counts by State**, **Live Run Monitor**, **Recent Workflow Runs**, and **Final Results / Analysis** (traversed related child records with G1 redaction), wired to the entity SSE stream.

## Seeding saved views and dashboards (platform & child apps)

Saved views (`platform/OperatorView`) and dashboards (`platform/Dashboard`) are stored in `portal.operator_view`, `portal.operator_dashboard`, and `portal.operator_dashboard_widget` and synchronized to `"Meta"."Objs"` and `portal."ScopedMetaObjects"`.

**View relationship trees (phase D):** Operator views can be authored as a `TreeEditor` tree anchored on a semantic entity. Flat `params_json` (columns, filters, visualization only) remains valid for existing dashboards. New tree definitions set `definitionVersion: 2` with `tree.nodes` (anchor, fields, `relation_n1`, `relation_1n`). The server compiles trees via `portal.sp_session_run_operator_view_tree` (see [generic-tree-editor.md](generic-tree-editor.md)); the client never emits SQL. One-to-many branches reference other saved views; aggregations are declared on the referenced view as `outputAggregations` and compile to grouped subqueries without fan-out.

- **GoliathApp baseline:** `workflow_engine/sql_pg/seed_platform_views_dashboards.sql` is automatically invoked by `seed_semantic_catalog.py` (when organization scopes already exist) and by `seed_platform_nav_tree.sql` via `\ir` (idempotent; safe to re-run after adding organization scopes, or standalone with `psql`).
- **Child-app SQL interface (privileged, revoked from `goliath_portal`):**
  - `portal.sp_seed_operator_view(p_scope_id, p_title, p_description, p_semantic_request_code, p_semantic_request_version, p_meta_class_name, p_params_json, p_visibility, p_created_by_user_id)` — idempotent upsert keyed by `(scope_id, lower(btrim(title)))` with automatic `platform/OperatorView` Meta sync.
  - `portal.sp_seed_operator_dashboard(p_scope_id, p_title, p_description, p_layout_json, p_visibility, p_widgets, p_created_by_user_id)` — idempotent upsert keyed by `(scope_id, lower(btrim(title)))` with automatic `platform/Dashboard` Meta sync and widget resolution by `view_id` or `view_title`.
- **Child-app Python interface (`goliath_app.portal.view_seed`):** Import `OperatorViewSeedSpec`, `OperatorDashboardSeedSpec`, `DashboardWidgetSeedSpec`, and `seed_views_and_dashboards(conn, views, dashboards)` in your application's seed script to populate views and dashboards across active organization scopes. Requests not registered in `portal.semantic_request` are skipped cleanly, `limit` is clamped to `1..500`, and `bind_organization_id=True` injects the scope's `organization_id` filter automatically.

```python
from goliath_app.portal.view_seed import (
    DashboardWidgetSeedSpec,
    OperatorDashboardSeedSpec,
    OperatorViewSeedSpec,
    ViewColumnSpec,
    ViewSortSpec,
    ViewVisualizationSpec,
    seed_views_and_dashboards,
)

seed_views_and_dashboards(
    conn,
    views=[
        OperatorViewSeedSpec(
            title="Domain Records",
            description="Active records for this organization scope.",
            semantic_request_code="acme.record.list",
            columns=(ViewColumnSpec("code", "Code", "text"), ViewColumnSpec("status", "Status", "text")),
            sort=(ViewSortSpec("code", "asc"),),
            limit=100,
            visualization=ViewVisualizationSpec(type="table"),
            visibility="scope",
            bind_organization_id=True,
        ),
    ],
    dashboards=[
        OperatorDashboardSeedSpec(
            title="Domain Operations",
            description="Overview of domain records.",
            visibility="scope",
            widgets=(
                DashboardWidgetSeedSpec(
                    view_title="Domain Records",
                    grid_x=0,
                    grid_y=0,
                    grid_w=12,
                    grid_h=2,
                ),
            ),
        ),
    ],
)
```

## Overrides

Descendant apps can **override** a request while keeping the same `request_code` by registering a new row with a higher `version` or by replacing `target_name` / `filter_template` in apply scripts. The runner selects the row matching `p_version` (default `1`). Portal clients pass `version` to `PortalClient.run_semantic_request` when multiple versions coexist.

Filter templates use the v1 compiler (`portal.fn_semantic_compile_filter` internally). Supported predicate ops for template targets are documented in [semantic-layer.md](semantic-layer.md). Custom filter shapes that are not in the whitelist return SQLSTATE `GS501`.

## Authorization

Every `portal.semantic_request` row must set `required_permission`. At runtime `portal.sp_run_semantic_request` checks it with `portal.fn_session_has_permission` against the session's selected role in its active scope. A request registered without a permission is denied (`GS403`) to everyone and is left out of the catalog. Platform requests use `core.organization.read` (`core.*`) and `inv.read` (`inv.*`); the schema grants both to `organization_admin` when it first creates them.

When the params carry `organization_id`, the runner requires it to be the organization of the session's active scope and passes that organization to the target; any other value is denied (`GS403`). Organization-scoped reads additionally enforce membership through `portal.fn_semantic_user_organization_ids` inside core list/filter functions. A user cannot pass another tenant's `organization_id` even when the request is otherwise allowed.

Sensitive reads and writes **always** enforce scope, active role, RBAC, and G1 restricted-field boundaries in PostgreSQL. GraphQL and MCP façades forward only the caller's `session_token` JWT and cannot bypass these checks.

## Auth policy hooks

`portal.auth_policy` and `portal.sp_auth_register_policy` let an installation point namespace-specific policy functions. Session idle and absolute lifetimes come from `cfg.fn_portal_auth_int` keys `portal_session_idle_seconds` and `portal_session_absolute_seconds` (see [RBAC](rbac.md)).

## Portal client

Application backends connect as `goliath_portal` and call only `portal.sp_*` entry points. See [semantic-layer.md](semantic-layer.md#python-portal-client) for `goliath_app.portal.PortalClient`.

Operators browse registered entities and define **views** on semantic requests (or linked Meta classes) in the signed-in portal — [operator-portal-guide.md](operator-portal-guide.md).
