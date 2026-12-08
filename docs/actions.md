# User-defined actions

An action is a row in `wf.workflow_action`, not a Python class in this repository. A workflow graph points ACTION nodes at `action_name`. Workers receive `capability` and `input_json` and return `result_code` plus `output_json`. The product that specializes the platform implements the handler.

## Row

`00_schema.sql` creates `action_name` (unique), `capability`, and `payload_schema_ref`. Later scripts add:

| Source | Columns |
|--------|---------|
| `wf_action_dispatch_metadata.sql` | `execution_mode`, `cli_tool`, `in_process_handler`, `argv_map` |
| `wf_action_dispatch_concurrency.sql` | `max_per_worker`, `exclusive_worker` |
| `wf_action_dispatch_affinity.sql` | `affinity_key_field`, `prefer_previous_worker`, `prefer_continue_group`, `require_previous_worker` |
| `wf_data_type.sql` | `input_type_id`, `output_type_id`, `implementation_status`, `can_pause`, `can_continue`, `can_stop` |

Upsert procedures replace one another as the apply order advances: 3 arguments, then 7, then 9, then the affinity script's wider argument list. Each script drops the previous overload so PostgreSQL does not keep both.

`execution_mode`, `cli_tool`, `in_process_handler`, and `argv_map` are stored for the worker that runs the action. The gateway does not read them when claiming a task. `wf.wf_repo_list_actions` returns the dispatch columns. The gateway has no `GET /v1/actions` route. `goliath_worker.WorkflowRestClient.list_actions` calls `GET /actions`, which this gateway answers with 404.

## Data types and schemas

`wf.data_type` is the type registry (`name`, `version`, `status` of `draft` / `published` / `retired`, `kind`, optional `schema_json`). Kinds are `string`, `int`, `bool`, `number`, `datetime`, `bytes`, `enum`, `object`, `array`, and `any`. Arrays point at `element_type_id`. Objects have `wf.data_type_field` rows. Enums have `wf.data_type_enum_value` rows.

`wf.wf_repo_upsert_data_type` writes a type. `schema_json` is the JSON Schema document. The kind and field tables are an index over that document.

The [Meta model](meta-model.md) extends `wf.data_type` as the single catalog: `description` and `base_type_id` (derived types such as `Percent` from `Decimal`), each Meta class publishes its generated JSON Schema (draft 2020-12) as a catalog type, and each Meta method publishes a parameter type. ActionSpec inputs and outputs reference these catalog types via `input_type_id` / `output_type_id` and `wf.wf_repo_bind_action_data_types`.

`wf.workflow_action_schema` (`wf_action_schema.sql`) still stores input and output JSON blobs per action. Its own comment marks seeding of that table as retired: `wf.wf_repo_get_action_schema` is redefined in `wf_data_type.sql` to prefer the data-type `schema_json`, then the legacy blob, then an empty object. The table remains so older rows still resolve.

`cfg.action_definition` is created by `cfg_registry_tables.sql`. The config CLI does not write it. `goliath-cfg sync-actions` ignores `--from-json`, `--seed-wf`, and `--draft` and always seeds `wf` by executing `workflow_engine/sql_pg/seed_action_catalog.py`.

## Defining an action from this tree

1. Insert or upsert `wf.workflow_action` through `wf.wf_repo_upsert_workflow_action` after the dispatch scripts have been applied, so the wide argument list is the one installed.
2. Upsert input and output types with `wf.wf_repo_upsert_data_type` and point `input_type_id` / `output_type_id` at them.
3. Author a DomainProgram step whose `action` or `do` is that `action_name`. With no product catalog installed, the compiler keeps the step's `with` template.
4. Register a worker whose `capabilities` include the action's `capability`, or `["*"]`.

`goliath-cfg scaffold-action NAME --define` builds an in-memory document (capability defaults to the text before the first dot) and writes files under the repo root:

- `schemas/tasks/<schema_id>.input.schema.json` and `.output.schema.json`
- `workers/app_worker/scaffolded/<slug>.py` (handler stub that raises `NotImplementedError`)
- a catalog note and a DomainProgram snippet in that same directory
- `workers/app_worker/task_models/<slug>_scaffold.py` unless `--no-pydantic`

Those paths are the product worker layout. This repository does not contain `workers/app_worker/` until the command creates the stub directory. Scaffold does not insert the database row. Without `--define`, the command reads `schemas/actions/catalog.json`, which is not in this tree, and raises `KeyError`.

## What a worker does with the row

The claim response carries `action_name`, `capability`, and `input_json`. Handler selection (`execution_mode`, CLI argv, in-process function) is product code. `goliath_worker` submits the result and does not dispatch a handler.

## Platform actions are class methods

Every platform action (engine, core and inventory namespaces) is bound to a Meta class method by the
data seed `workflow_engine/sql_pg/platform_action_methods_seed.sql`:

| Class | Methods |
| --- | --- |
| `platform/Workflow` (abstract) | `const_bool`, `const_int`, `const_string`, `const_path`, `json_path_bool`, `json_path_int`, `json_path_string`, `fs_stat`, `device_adapter_command`, `device_adapter_observe` |
| `platform/Activity` | `plan_iterations` (`validation.plan_iterations`) |
| `platform/Lot` | `receive_stock`, `adjust_stock`, `issue_stock` (`inv.stock.*`) |

Each method's parameters are typed by the `platform/action/*` catalog data types (Boolean, Integer,
Decimal, Text, Path, Document, DocumentList). Their names match the action's input fields, and their
defaults match the action's input defaults. The seed runs from `apply_schema.sh` and again at the end of
`seed_action_catalog.py --use-db`, so it works whichever order the two run in. It is idempotent and
leaves the catalog input schemas as the action catalog published them.

A child app overrides a platform method by seeding the same method name on its subclass (the Actions
page marks it *override*). It adds new actions the same way, as methods on its own classes. No UI
code is involved.

## Deriving child action methods

Every action must be a method on exactly one owning entity class. A child app seeds a method row for each
of its actions (`"Meta"."Methods"`, `ImplKind = 'action'`, `ImplRef = <action name>`) on the class its
semantic entity maps to. It then calls the generic derivation from its seed, after the catalog has
published the input schemas:

```sql
SELECT * FROM "Meta".sp_derive_action_methods('<namespace>');        -- apply
SELECT * FROM "Meta".sp_derive_action_methods('<namespace>', false); -- report only
```

For each owning method that has no parameters yet, it reads the action's input schema and adds one
parameter per input property:

- **Required flag** from the schema's `required`; **default** from a non-null `default`.
- **Data type:**
  1. When the property matches an attribute of the owning class's semantic entity (by code or column, camelCase or snake_case), the attribute's type.
  2. Otherwise, a plain scalar maps to the `platform/action/*` type: Text, Integer, Decimal, Boolean, Document, DocumentList, or a TextList, IntegerList, DecimalList or BooleanList.
  3. Anything else (an enum, a constrained string, a nested object) gets a named data type in the owning class's namespace. A `$defs` object is named after its definition (`<ns>/<Def>`); other properties are named `<ns>/<InputTitle>.<property>`.

  Nullable `anyOf [X, null]` unwraps to `X`.
- **Semantic binding:** the action is bound to the entity mapped to the owning class (or its nearest mapped ancestor), in `portal.semantic_action_binding` and `wf.workflow_action.semantic_entity_id`.

Each row returns a status:

| Status | Meaning |
| --- | --- |
| `derived` | Parameters added. |
| `typed` | The method already had parameters (left unchanged). |
| `no_owner` | The action has no owning method. It is invalid. |
| `multiple_owners` | The action has more than one owning method. It is invalid. |
| `no_input_schema` | The action has no input schema. Nothing to derive from. |
| `ambiguous` | Nothing was written for the action. `detail` says what is missing, for example an existing data type of the same name with a different schema. |

The derivation is idempotent and never deletes anything.

`"Meta".fn_check_action_owners()` lists every catalog action with one of these statuses:

| Status | Meaning |
| --- | --- |
| `ok` | One owning method. |
| `no_owner` | No owning method. Invalid. |
| `multiple_owners` | More than one owning method. Invalid. |
| `known_duplicate` | One method on a `platform/*` class plus duplicates elsewhere. Tolerated: the platform class is the owner, and removing the duplicates is an owner decision. |

Global or class-less actions (`no_owner`) are invalid. `workflow_engine/scripts/verify_action_owners.sh` lists them after a schema apply and exits non-zero when any exist.

## Closed output schemas (W17)

Action output schemas follow a closed-schema policy (`additionalProperties: false` and bounded string fields):

- **CI verification:** `goliath_app/actions/output_schema_policy.py` checks `schemas/actions/platform_catalog.json` during `goliath-export-action-schemas --check`, allowing only explicitly reviewed entries in `schemas/actions/output_schema_exemptions.json`. The check walks nested objects and array items (up to 16 levels): every nested object must set `additionalProperties: false` and every nested string must be bounded. A nested exemption names the exact path (for example `validation.plan_iterations.iterations[]`) and a reason; exempting an action's top level does not open its nested objects.
- **Runtime database enforcement:** `wf.fn_validate_worker_output_json` validates submitted worker results inside `wf.sp_worker_submit_result`. It recurses through `wf.fn_validate_output_node` into nested objects and array items (types, `enum`, `required`, closed `additionalProperties`, `maxItems`, `maxLength`, `pattern`), reports the failing path (for example `items[1].status`), and refuses documents nested deeper than 32 levels.
