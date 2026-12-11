# Inventory module (`inv`)

GoliathApp ships an **optional**, domain-neutral inventory and purchasing module in the PostgreSQL schema `inv` ([PR #34](https://github.com/Goliath-Research/GoliathApp/pull/34)). Child applications enable and extend it; GoliathApp does not encode child-domain semantics in `inv`.

## What is included

| Area | Tables / APIs |
| --- | --- |
| Item master | `inv.item`, units and conversions |
| Supplier catalog | `inv.supplier`, `inv.supplier_item`, `inv.supplier_item_price_break` |
| ASL | `inv.approved_supplier` |
| Cross-refs | `inv.customer_item_ref`, `inv.item_alternate` |
| Stock | `inv.location`, `inv.bin`, `inv.stock_lot`, `inv.stock_move`, `inv.stock_reservation`, `inv.stock_adjustment` |
| Cycle counts | `inv.cycle_count`, `inv.cycle_count_line` |
| Reorder | `inv.reorder_point` |
| Purchasing | `inv.purchase_order`, `inv.purchase_order_line`, `inv.receipt` |
| Costing | Moving average default (`inv.item.avg_unit_cost`); optional standard cost per item (`costing_method = standard`). **FIFO lot costing is not implemented**; add only when a buyer requires it. |

Semantic namespace **`inv`** registers entities such as `inv.item`, `inv.purchase_order`, `inv.stock_lot`, and `inv.supplier_item` with read requests (`inv.item.list`, etc.) via `portal.sp_run_semantic_request`. Each read requires the `inv.read` permission on the session's selected role, and its `organization_id` must be the organization of the session's active scope.

Core write **`ActionSpec`** rows (entry point `goliath.action_catalogs` / `inv`):

| Action | Purpose |
| --- | --- |
| `inv.stock.receive` | PO line receipt into a bin lot; ASL check; moving average update |
| `inv.stock.adjust` | Signed adjustment on a lot |
| `inv.stock.issue` | Stub issue: decrement lot, record opaque `ref_type` / `ref_id` for child genealogy |

Child apps override or wrap these actions (same `action_name` + `overrides`) to attach travelers, QC holds, or other domain-specific attributes.

## Enablement

1. Apply GoliathApp schema (`workflow_engine/sql_pg/apply_schema.sh` includes `inv_*.sql`).
2. Seed semantics: `python3 workflow_engine/sql_pg/seed_semantic_catalog.py`.
3. Seed actions: `python3 workflow_engine/sql_pg/seed_action_catalog.py --use-db` (without `--use-db` the script only prints the catalog — see [database-population.md](database-population.md)).
4. Grant RBAC permissions (`inv.stock.*`) to storekeeper roles in the child app.
5. Give the `goliath_inv` login (created by `database_gateway_roles.sql`) a password or other authentication, and make the database server certificate verifiable by workers that run stock actions.

The stock action handlers (`goliath_app/inv/db.py`) connect with `sslmode=verify-full`; `PGSSLMODE` cannot lower it. Set `PGSSLROOTCERT` to the CA PEM that signed the server certificate, or on Debian/Ubuntu the OS bundle at `/etc/ssl/certs/ca-certificates.crt` when the server uses a public CA ([platform.md](platform.md)). The user is `PGUSER`, then `POSTGRES_USER`, then `goliath_inv`. The handlers refuse to connect as `postgres` and close any session whose role is a superuser.

Child application repositories register **`mfg.*` / app namespaces** that alias or extend `inv.*` entities; they do not fork the `inv` tables.

## Extension points

- **Meta classes** for extra item attributes (child app apply scripts + `SemanticEntitySpec.meta_class_name`).
- **Action overrides** via `goliath.action_catalogs` entry points (`overrides="inv"`).
- **Issue stub** `ref_type` / `ref_id` — wire to work orders, field applications, or lab consumption in the child app.

## Related docs

- [Semantic extensions](semantic-extensions.md)
- Child application planning docs — inventory module location and costing defaults (see each product’s `docs/plan.md` where applicable)
