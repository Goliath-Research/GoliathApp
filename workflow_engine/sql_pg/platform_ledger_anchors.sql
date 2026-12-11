/*
  W15 — External anchoring of ledger checkpoints.

  Models platform/LedgerAnchorTarget and platform/LedgerAnchor, creates tamper-evident
  portal.ledger_anchor storage, computes SHA-256 checkpoints over all registered
  portal.fn_ledger_checkpoint() rows, detects chain rewrites against past anchors
  even when triggers were disabled by the DB owner, and flags missed anchor cadence.

  Idempotent: safe to re-run with apply_schema.sh. UTC timestamps only.
*/

BEGIN;

DO $anchor_meta$
DECLARE
  v_text bigint;
  v_int bigint;
  v_bool bigint;
  v_ts bigint;
  v_entity int;
  v_target int;
  v_anchor int;
BEGIN
  SELECT id INTO v_text FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0';
  SELECT id INTO v_int FROM wf.data_type WHERE name = 'platform/security/Integer' AND version = '1.0';
  SELECT id INTO v_bool FROM wf.data_type WHERE name = 'platform/security/Boolean' AND version = '1.0';
  SELECT id INTO v_ts FROM wf.data_type WHERE name = 'platform/security/Timestamp' AND version = '1.0';
  SELECT c."ID" INTO v_entity FROM "Meta"."Classes" c WHERE c."Name" = 'platform/Entity' LIMIT 1;

  IF v_entity IS NULL OR v_text IS NULL OR v_int IS NULL OR v_bool IS NULL OR v_ts IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO "Meta"."Classes" ("Name", "ParentID")
  SELECT v.name, v_entity
  FROM (VALUES ('platform/LedgerAnchorTarget'), ('platform/LedgerAnchor')) AS v(name)
  WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Classes" c WHERE c."Name" = v.name);

  PERFORM "Meta".sp_backfill_all_class_hierarchies();

  SELECT c."ID" INTO v_target FROM "Meta"."Classes" c WHERE c."Name" = 'platform/LedgerAnchorTarget';
  IF v_target IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_target, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('TargetKind', v_text, true, 'Registered portal.ledger_anchor_target_kind (object_storage_worm, timestamp_authority, git_repository, openbao_kv)'),
      ('TargetUri', v_text, true, 'External anchor destination URI'),
      ('CredentialName', v_text, false, 'Optional stored cfg.credential name'),
      ('ScheduleIntervalHours', v_int, true, 'Maximum hours between anchors (default 24)'),
      ('Active', v_bool, true, 'Whether anchor schedule is enabled')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_target AND x."Name" = f.name);

    -- Operator-only ledger anchoring runs as the PostgreSQL schema owner
    -- (portal.sp_session_ledger_anchor_* are revoked from goliath_portal and PUBLIC in
    -- database_gateway_roles.sql), so do not register a portal-callable Meta method here.
    DELETE FROM "Meta"."Methods"
    WHERE "ClassID" = v_target
      AND ("Name" = 'Anchor' OR "ImplRef" = 'portal.sp_session_ledger_anchor_record');
  END IF;

  SELECT c."ID" INTO v_anchor FROM "Meta"."Classes" c WHERE c."Name" = 'platform/LedgerAnchor';
  IF v_anchor IS NOT NULL THEN
    INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Description")
    SELECT v_anchor, f.name, f.type_id, f.req, f.descr
    FROM (VALUES
      ('Label', v_text, true, 'Display label'),
      ('TargetName', v_text, true, 'LedgerAnchorTarget name'),
      ('CheckpointHashSha256', v_text, true, 'SHA-256 of canonical fn_ledger_checkpoint() snapshot'),
      ('TakenAtUtc', v_ts, true, 'UTC instant when checkpoint was captured'),
      ('ExternalReceipt', v_text, false, 'External WORM/TSA/git receipt identifier'),
      ('VerifiedStatus', v_text, false, 'Last verified status')
    ) AS f(name, type_id, req, descr)
    WHERE NOT EXISTS (SELECT 1 FROM "Meta"."Fields" x WHERE x."ClassID" = v_anchor AND x."Name" = f.name);

    -- Operator-only anchor comparison runs as the PostgreSQL schema owner
    -- (revoked from goliath_portal and PUBLIC in database_gateway_roles.sql),
    -- so remove/omit the portal-callable Meta method catalog entry.
    DELETE FROM "Meta"."Methods"
    WHERE "ClassID" = v_anchor
      AND ("Name" = 'Compare' OR "ImplRef" = 'portal.sp_session_ledger_anchor_compare');
  END IF;
END
$anchor_meta$;

SELECT portal.sp_platform_god_architect_class_acl_sync();

CREATE TABLE IF NOT EXISTS portal.ledger_anchor (
  anchor_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  target_name text NOT NULL,
  target_kind text NOT NULL,
  checkpoint_hash_sha256 text NOT NULL,
  checkpoint_snapshot jsonb NOT NULL,
  external_receipt text NULL,
  actor_user_id integer NULL,
  taken_at_utc timestamptz NOT NULL DEFAULT now()
);

-- Anchor destinations are a registry (GP-32 B adds openbao_kv: anchors kept in OpenBao
-- KV v2, outside the database). Deployments register their own kinds.
CREATE TABLE IF NOT EXISTS portal.ledger_anchor_target_kind (
  kind text PRIMARY KEY,
  description text NULL,
  registered_by text NOT NULL DEFAULT 'platform',
  created_at_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_portal_latk_kind CHECK (kind ~ '^[a-z][a-z0-9_]{1,62}$')
);

REVOKE ALL ON portal.ledger_anchor_target_kind FROM PUBLIC;

INSERT INTO portal.ledger_anchor_target_kind (kind, description)
VALUES
  ('object_storage_worm', 'WORM object storage'),
  ('timestamp_authority', 'RFC 3161 timestamp authority'),
  ('git_repository', 'Signed git repository'),
  ('openbao_kv', 'OpenBao KV v2, create-only path outside the database')
ON CONFLICT (kind) DO NOTHING;

DO $anchor_kind_upgrade$
BEGIN
  INSERT INTO portal.ledger_anchor_target_kind (kind, description, registered_by)
  SELECT DISTINCT la.target_kind, 'registered from existing anchors', 'migration'
  FROM portal.ledger_anchor la
  WHERE la.target_kind ~ '^[a-z][a-z0-9_]{1,62}$'
  ON CONFLICT (kind) DO NOTHING;

  ALTER TABLE portal.ledger_anchor DROP CONSTRAINT IF EXISTS "CK_portal_ledger_anchor_target_kind";
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_portal_ledger_anchor_target_kind') THEN
    ALTER TABLE portal.ledger_anchor
      ADD CONSTRAINT fk_portal_ledger_anchor_target_kind
      FOREIGN KEY (target_kind) REFERENCES portal.ledger_anchor_target_kind (kind);
  END IF;
END
$anchor_kind_upgrade$;

CREATE INDEX IF NOT EXISTS "IX_portal_ledger_anchor_time"
  ON portal.ledger_anchor (taken_at_utc DESC);

REVOKE ALL ON portal.ledger_anchor FROM PUBLIC;

CREATE OR REPLACE FUNCTION portal.fn_ledger_anchor_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'portal.ledger_anchor is immutable (% is not allowed)', TG_OP USING ERRCODE = 'GS409';
END;
$$;

DROP TRIGGER IF EXISTS trg_ledger_anchor_no_mut ON portal.ledger_anchor;
CREATE TRIGGER trg_ledger_anchor_no_mut
  BEFORE UPDATE OR DELETE ON portal.ledger_anchor
  FOR EACH ROW EXECUTE FUNCTION portal.fn_ledger_anchor_guard();

DROP TRIGGER IF EXISTS trg_ledger_anchor_no_truncate ON portal.ledger_anchor;
CREATE TRIGGER trg_ledger_anchor_no_truncate
  BEFORE TRUNCATE ON portal.ledger_anchor
  FOR EACH STATEMENT EXECUTE FUNCTION portal.fn_ledger_anchor_guard();

CREATE OR REPLACE FUNCTION portal.fn_compute_ledger_checkpoint_bundle()
RETURNS TABLE (
  checkpoint_hash_sha256 text,
  checkpoint_snapshot jsonb,
  taken_at_utc timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, pg_temp
SET "TimeZone" = 'UTC'
AS $$
#variable_conflict use_column
DECLARE
  v_snap jsonb;
  v_hash text;
  v_now timestamptz := now();
BEGIN
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'ledger_name', c.ledger_name,
        'last_seq', c.last_seq,
        'last_hash_hex', c.last_hash_hex
      )
      ORDER BY c.ledger_name
    ),
    '[]'::jsonb
  )
  INTO v_snap
  FROM portal.fn_ledger_checkpoint() c;

  v_hash := encode(sha256(convert_to(v_snap::text, 'UTF8')), 'hex');
  RETURN QUERY SELECT v_hash, v_snap, v_now;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_ledger_anchor_record(
  p_session_token text,
  p_target_name text,
  p_target_kind text,
  p_external_receipt text DEFAULT NULL
)
RETURNS TABLE (
  anchor_id bigint,
  checkpoint_hash_sha256 text,
  taken_at_utc timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_kind text := lower(btrim(COALESCE(p_target_kind, '')));
  v_bundle record;
  v_anchor_id bigint;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  IF NOT EXISTS (SELECT 1 FROM portal.ledger_anchor_target_kind k WHERE k.kind = v_kind) THEN
    PERFORM portal.fn_semantic_raise('GS400', 'invalid ledger anchor target_kind');
  END IF;

  SELECT * INTO v_bundle FROM portal.fn_compute_ledger_checkpoint_bundle() LIMIT 1;

  INSERT INTO portal.ledger_anchor (
    target_name, target_kind, checkpoint_hash_sha256, checkpoint_snapshot, external_receipt, actor_user_id, taken_at_utc
  ) VALUES (
    COALESCE(NULLIF(btrim(p_target_name), ''), 'default'),
    v_kind,
    v_bundle.checkpoint_hash_sha256,
    v_bundle.checkpoint_snapshot,
    p_external_receipt,
    v_ctx.user_id,
    v_bundle.taken_at_utc
  )
  RETURNING portal.ledger_anchor.anchor_id INTO v_anchor_id;

  PERFORM portal.fn_session_security_admin_audit(
    v_ctx.session_id,
    v_ctx.user_id,
    v_ctx.active_scope_id,
    'ledger_anchor.record',
    jsonb_build_object(
      'anchor_id', v_anchor_id,
      'target_name', p_target_name,
      'target_kind', v_kind,
      'checkpoint_hash_sha256', v_bundle.checkpoint_hash_sha256
    )
  );

  RETURN QUERY SELECT v_anchor_id, v_bundle.checkpoint_hash_sha256, v_bundle.taken_at_utc;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_ledger_anchor_compare(
  p_session_token text,
  p_anchor_id bigint
)
RETURNS TABLE (
  ledger_name text,
  anchored_seq bigint,
  anchored_hash_hex text,
  current_hash_at_seq_hex text,
  status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_snap jsonb;
  v_entry jsonb;
  v_name text;
  v_seq bigint;
  v_anchored_hex text;
  v_table regclass;
  v_curr_hex text;
  v_problems int;
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  SELECT la.checkpoint_snapshot INTO v_snap
  FROM portal.ledger_anchor la
  WHERE la.anchor_id = p_anchor_id;

  IF v_snap IS NULL THEN
    PERFORM portal.fn_semantic_raise('GS404', 'ledger anchor not found');
  END IF;

  FOR v_entry IN SELECT * FROM jsonb_array_elements(v_snap) LOOP
    v_name := v_entry ->> 'ledger_name';
    v_seq := COALESCE((v_entry ->> 'last_seq')::bigint, 0);
    v_anchored_hex := NULLIF(v_entry ->> 'last_hash_hex', '');
    v_curr_hex := NULL;

    SELECT r.table_regclass INTO v_table FROM portal.ledger_registry r WHERE r.ledger_name = v_name;
    IF v_table IS NULL THEN
      ledger_name := v_name;
      anchored_seq := v_seq;
      anchored_hash_hex := v_anchored_hex;
      current_hash_at_seq_hex := NULL;
      status := 'MISSING';
      RETURN NEXT;
      CONTINUE;
    END IF;

    SELECT count(*) INTO v_problems FROM portal.fn_ledger_verify(v_name);

    IF v_seq > 0 THEN
      EXECUTE format('SELECT encode(t.row_hash, ''hex'') FROM %s t WHERE t.ledger_seq = $1', v_table)
      INTO v_curr_hex
      USING v_seq;

      IF v_curr_hex IS NULL THEN
        SELECT encode(s.row_hash, 'hex') INTO v_curr_hex
        FROM portal.ledger_tombstone s
        WHERE s.ledger_name = v_name AND s.ledger_seq = v_seq;
      END IF;
    END IF;

    ledger_name := v_name;
    anchored_seq := v_seq;
    anchored_hash_hex := v_anchored_hex;
    current_hash_at_seq_hex := v_curr_hex;
    IF v_problems > 0 THEN
      status := 'CHAIN_BROKEN';
    ELSIF v_seq > 0 AND v_curr_hex IS NULL THEN
      status := 'MISSING';
    ELSIF v_seq > 0 AND v_curr_hex IS DISTINCT FROM v_anchored_hex THEN
      status := 'REWRITTEN';
    ELSE
      status := 'MATCH';
    END IF;
    RETURN NEXT;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION portal.sp_session_ledger_anchor_check_missed(
  p_session_token text,
  p_max_age_hours integer DEFAULT 24
)
RETURNS TABLE (
  is_overdue boolean,
  last_anchor_id bigint,
  last_taken_at_utc timestamptz,
  hours_since_last numeric
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = portal, "RBAC", pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_ctx record;
  v_last record;
  v_hours numeric;
  v_max int := GREATEST(1, COALESCE(p_max_age_hours, 24));
BEGIN
  SELECT * INTO v_ctx FROM portal.fn_session_security_admin_require(p_session_token, NULL) LIMIT 1;

  SELECT la.anchor_id, la.taken_at_utc
  INTO v_last
  FROM portal.ledger_anchor la
  ORDER BY la.anchor_id DESC
  LIMIT 1;

  IF v_last.anchor_id IS NULL THEN
    RETURN QUERY SELECT true, NULL::bigint, NULL::timestamptz, NULL::numeric;
    RETURN;
  END IF;

  v_hours := round((extract(epoch FROM (now() - v_last.taken_at_utc)) / 3600.0)::numeric, 2);
  RETURN QUERY SELECT
    (v_hours > v_max::numeric),
    v_last.anchor_id,
    v_last.taken_at_utc,
    v_hours;
END;
$$;

COMMIT;
