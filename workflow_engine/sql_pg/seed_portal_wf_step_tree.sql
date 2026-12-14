-- Workflow step tree Meta catalog (workflow/WfStep*). Run after apply_schema.sh on the population path.
--   psql -v ON_ERROR_STOP=1 -f workflow_engine/sql_pg/seed_portal_wf_step_tree.sql
-- See docs/generic-tree-editor.md and docs/workflow-engine.md.

BEGIN;

SELECT portal.sp_wf_step_tree_ensure_catalog();

COMMIT;