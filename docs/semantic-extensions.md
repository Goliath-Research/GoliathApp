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
