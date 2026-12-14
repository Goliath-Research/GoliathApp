-- Additive: branch_kind on Meta.MetaLinks for workflow-style hierarchical slots (THEN, ELSE, …).
-- Mirrors wf.workflow_edge.branch_kind; NavTree and other trees leave it NULL.

ALTER TABLE "Meta"."MetaLinks"
  ADD COLUMN IF NOT EXISTS branch_kind varchar(32) NULL;

DO $ck$
BEGIN
  ALTER TABLE "Meta"."MetaLinks"
    ADD CONSTRAINT "CK_Meta_MetaLinks_BranchKind"
    CHECK (
      branch_kind IS NULL
      OR branch_kind IN ('SEQUENCE', 'PARALLEL', 'THEN', 'ELSE', 'CASE', 'DEFAULT', 'BODY')
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$ck$;