/*
  GoliathApp security contract (deployed form).

  goliath_app/security/contract/contract.json is the source of truth; this file
  publishes its version and feature names so a child application can assert,
  against its own database, that it runs on a platform that still carries the
  controls it relies on — without pinning a GoliathApp commit:

    SELECT portal.fn_security_contract_assert('1.0.0', ARRAY['audit_reads', 'access_ledger']);

  test_security_contract.py keeps this file and contract.json identical.
  Version rules: docs/compatibility-and-inheritance.md.
*/

CREATE OR REPLACE FUNCTION portal.fn_security_contract_version()
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$ SELECT '1.1.0'::text $$;

CREATE OR REPLACE FUNCTION portal.fn_security_contract_features()
RETURNS TABLE (feature text, since_version text)
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT f.feature, f.since_version
  FROM (VALUES
    ('access_ledger', '1.0.0'),
    ('audit_reads', '1.0.0'),
    ('break_glass', '1.0.0'),
    ('closed_output_schemas', '1.0.0'),
    ('credential_ref', '1.0.0'),
    ('csp_headers', '1.0.0'),
    ('deletion_ledger', '1.0.0'),
    ('electronic_signatures', '1.0.0'),
    ('error_codes', '1.0.0'),
    ('field_sensitivity', '1.0.0'),
    ('history_ledgers', '1.0.0'),
    ('issued_database_logins', '1.1.0'),
    ('ledger_anchors', '1.0.0'),
    ('mfa_assurance', '1.0.0'),
    ('platform_neutrality', '1.0.0'),
    ('pluggable_vault_providers', '1.1.0'),
    ('production_provider_policy', '1.1.0'),
    ('restore_drill', '1.0.0'),
    ('restricted_field_encryption', '1.0.0'),
    ('retention', '1.0.0'),
    ('role_grants', '1.0.0'),
    ('security_contract', '1.0.0'),
    ('security_incidents', '1.0.0'),
    ('single_use_enrollment', '1.0.0'),
    ('step_up_auth', '1.0.0'),
    ('storage_credential_issuance', '1.1.0'),
    ('storage_ledger', '1.0.0'),
    ('tls_verify_full', '1.0.0'),
    ('utc_timestamps', '1.0.0'),
    ('vault_field_key_rotation', '1.1.0'),
    ('vault_ledger_anchors', '1.1.0'),
    ('worker_ip_binding', '1.0.0')
  ) AS f(feature, since_version)
  ORDER BY 1
$$;

-- Raises SECURITY_CONTRACT_UNSATISFIED unless the deployed contract version is at
-- least p_min_version (same major) and every requested feature is present.
CREATE OR REPLACE FUNCTION portal.fn_security_contract_assert(
  p_min_version text,
  p_required_features text[] DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_have int[];
  v_need int[];
  v_missing text[];
BEGIN
  IF p_min_version IS NULL OR p_min_version !~ '^[0-9]+\.[0-9]+\.[0-9]+$' THEN
    RAISE EXCEPTION 'SECURITY_CONTRACT_UNSATISFIED: minimum version must be MAJOR.MINOR.PATCH';
  END IF;
  v_have := string_to_array(portal.fn_security_contract_version(), '.')::int[];
  v_need := string_to_array(p_min_version, '.')::int[];
  IF v_have[1] <> v_need[1] OR v_have < v_need THEN
    RAISE EXCEPTION 'SECURITY_CONTRACT_UNSATISFIED: deployed contract % does not satisfy %',
      portal.fn_security_contract_version(), p_min_version;
  END IF;
  SELECT array_agg(r.f ORDER BY r.f) INTO v_missing
  FROM unnest(COALESCE(p_required_features, ARRAY[]::text[])) AS r(f)
  WHERE r.f IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM portal.fn_security_contract_features() x WHERE x.feature = r.f);
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'SECURITY_CONTRACT_UNSATISFIED: missing features %', array_to_string(v_missing, ', ');
  END IF;
  RETURN portal.fn_security_contract_version();
END;
$$;
