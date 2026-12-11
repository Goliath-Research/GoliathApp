"""Generic platform hooks that replaced child-application vocabulary.

Asset roles, process-pack modalities and guardrail windows are registries that a
child application seeds; study storage uses a neutral input-source key; node
input URIs are found without naming application keys; legacy env names are opt-in.
"""

from __future__ import annotations

import uuid

import pytest

from workflow_engine.tests.test_portal_record_editors import _lit, _psql, editor_env  # noqa: F401


def _try(sql: str, env: dict[str, str]) -> str:
    try:
        _psql(sql, env)
    except Exception as exc:  # noqa: BLE001 - psql error text is the assertion target
        return str(exc)
    return ""


def test_asset_roles_are_a_registry_with_fk(editor_env: dict[str, str]) -> None:
    env = editor_env
    ns = "r" + uuid.uuid4().hex[:8]
    assert _psql("SELECT count(*) FROM pg_constraint WHERE conname = 'ck_cfg_sra_role'", env) == "0"
    assert _psql("SELECT count(*) FROM pg_constraint WHERE conname = 'fk_cfg_sra_role'", env) == "1"
    assert _psql("SELECT string_agg(role, ',') FROM cfg.reference_asset_role WHERE registered_by = 'platform'", env) == "other"
    site = _psql(f"INSERT INTO cfg.site (name, version, status, content_hash, document_json) VALUES ('{ns}', '1', 'draft', 'x', '{{}}') RETURNING id", env)
    asset = _psql(f"INSERT INTO cfg.reference_asset (name, version, status, content_hash, document_json) VALUES ('{ns}', '1', 'draft', 'x', '{{}}') RETURNING id", env)
    err = _try(f"SELECT * FROM cfg.cfg_repo_link_site_asset({site}, {asset}, '{ns}_role')", env)
    assert "fk_cfg_sra_role" in err
    _psql(f"INSERT INTO cfg.reference_asset_role (role, registered_by) VALUES ('{ns}_role', 'test')", env)
    _psql(f"SELECT * FROM cfg.cfg_repo_link_site_asset({site}, {asset}, '{ns}_role')", env)
    assert _psql(f"SELECT asset_role FROM cfg.site_reference_asset WHERE site_id = {site}", env) == f"{ns}_role"
    assert "ck_cfg_rar_role_format" in _try("INSERT INTO cfg.reference_asset_role (role) VALUES ('Bad Role')", env)


def test_process_pack_modalities_registry_fails_closed(editor_env: dict[str, str]) -> None:
    env = editor_env
    ns = "m" + uuid.uuid4().hex[:6]
    assert _psql("SELECT count(*) FROM pg_constraint WHERE conname = 'CK_CPPE_Modality'", env) == "0"
    assert _psql("SELECT count(*) FROM pg_constraint WHERE conname = 'FK_CPPE_Modality'", env) == "1"
    # Unregistered values never infer and never entitle.
    assert _psql(f"SELECT coalesce(portal.fn_infer_process_pack('{ns}-x', NULL), '<null>')", env) == "<null>"
    _psql(
        f"""INSERT INTO "Contract"."ProcessPackModalities" ("Modality", "NamePatterns", "RegisteredBy")
            VALUES ('{ns}', ARRAY['{ns}-%'], 'test')""",
        env,
    )
    assert _psql(f"SELECT portal.fn_infer_process_pack('{ns}-pipeline', NULL)", env) == ns
    doc = f'{{"regulatory": {{"primary_modality": "{ns.upper()}"}}}}'
    assert _psql(f"SELECT portal.fn_infer_process_pack('zzz', {_lit(doc)}::jsonb)", env) == ns
    assert _psql(f"SELECT portal.fn_infer_process_pack_from_context({_lit(doc)}::jsonb)", env) == ns
    _psql(f"""DELETE FROM "Contract"."ProcessPackModalities" WHERE "Modality" = '{ns}'""", env)


def test_guardrail_window_is_registered_and_fails_closed(editor_env: dict[str, str]) -> None:
    env = editor_env
    ns = "g" + uuid.uuid4().hex[:8]
    _psql("DELETE FROM portal.guardrail_required_path WHERE registered_by = 'test'", env)
    if _psql("SELECT count(*) FROM portal.guardrail_required_path", env) == "0":
        assert _psql("SELECT portal.fn_jsonb_full_window_ok('{\"a\": 1}')", env) == "f"
    _psql(f"INSERT INTO portal.guardrail_required_path (path, registered_by) VALUES (ARRAY['{ns}', 'min'], 'test')", env)
    assert _psql(f"SELECT portal.fn_jsonb_full_window_ok('{{\"{ns}\": {{\"min\": 1}}}}')", env) == "t"
    assert _psql(f"SELECT portal.fn_jsonb_full_window_ok('{{\"{ns}\": {{}}}}')", env) == "f"
    _psql("DELETE FROM portal.guardrail_required_path WHERE registered_by = 'test'", env)


def test_study_storage_uses_input_source(editor_env: dict[str, str]) -> None:
    env = editor_env
    ns = "s" + uuid.uuid4().hex[:8]
    endpoint = _psql(
        f"""INSERT INTO cfg.storage_endpoint (name, version, status, content_hash, provider, location_json)
            VALUES ('{ns}', '1', 'published', 'x', 's3', '{{"type":"s3"}}') RETURNING id""",
        env,
    )
    study = _psql(
        f"INSERT INTO cfg.study (name, version, status, content_hash, document_json) VALUES ('{ns}', '1', 'draft', 'x', '{{}}') RETURNING id",
        env,
    )
    row = _psql(
        f"SELECT input_source_endpoint_id || '|' || input_source_name FROM portal.sp_set_study_storage({study}, {endpoint}, NULL)",
        env,
    )
    assert row == f"{endpoint}|{ns}"
    assert _psql(f"SELECT document_json #>> '{{storage,inputSourceEndpointId}}' FROM cfg.study WHERE id = {study}", env) == endpoint


@pytest.mark.parametrize(
    ("doc", "expected"),
    [
        ('{"zSource": {"uri": "s3://b"}, "rawStorage": {"uri": "s3://a"}}', "s3://a"),
        ('{"aSource": {"uri": "s3://b"}}', "s3://b"),
        ('{"sourceUri": "s3://c", "uri": "s3://d"}', "s3://c"),
        ('{"uri": "s3://d"}', "s3://d"),
        ('{"rawStorage": "s3://e"}', "s3://e"),
        ('{"Bad Storage": {"uri": "x"}}', "<null>"),
        ("[1, 2]", "<null>"),
    ],
)
def test_node_input_source_uri_is_generic(editor_env: dict[str, str], doc: str, expected: str) -> None:
    got = _psql(f"SELECT coalesce(portal.fn_node_input_source_uri({_lit(doc)}::jsonb), '<null>')", editor_env)
    assert got == expected


def test_platform_seeds_no_site_endpoints(editor_env: dict[str, str]) -> None:
    """portal_resource_profile.sql creates the table only; sites seed their own endpoints."""
    from pathlib import Path

    text = (Path(__file__).resolve().parents[1] / "sql_pg" / "portal_resource_profile.sql").read_text(encoding="utf-8")
    assert "INSERT" not in text.upper()


def test_legacy_env_names_are_opt_in(monkeypatch: pytest.MonkeyPatch) -> None:
    from goliath_worker import platform_env as pe

    monkeypatch.delenv("GOLIATH_WORK_ROOT", raising=False)
    monkeypatch.delenv("GOLIATH_LEGACY_ENV_PREFIXES", raising=False)
    monkeypatch.delenv("GOLIATH_LEGACY_ENV_ALIASES", raising=False)
    monkeypatch.setenv("ACME_WORK_ROOT", "/legacy")
    monkeypatch.setenv("WORK_ROOT", "")
    assert str(pe.resolve_work_root()) == "/work"
    monkeypatch.setenv("GOLIATH_LEGACY_ENV_PREFIXES", "acme_, bad prefix")
    assert pe.legacy_env_prefixes() == ("ACME",)
    with pytest.warns(DeprecationWarning):
        pe._WARNED.discard("GOLIATH_WORK_ROOT")
        assert str(pe.resolve_work_root()) == "/legacy"
    monkeypatch.setenv("GOLIATH_WORK_ROOT", "/neutral")
    assert str(pe.resolve_work_root()) == "/neutral"
    monkeypatch.setenv("GOLIATH_LEGACY_ENV_ALIASES", "GOLIATH_DATABASE_URL=OLDPIPELINE_DB")
    monkeypatch.delenv("GOLIATH_DATABASE_URL", raising=False)
    monkeypatch.delenv("WF_DATABASE_URL", raising=False)
    monkeypatch.setenv("OLDPIPELINE_DB", "postgresql://x/y")
    assert pe.resolve_database_url_override() == "postgresql://x/y"


def test_site_manifest_legacy_name_needs_opt_in(monkeypatch: pytest.MonkeyPatch, tmp_path) -> None:
    from goliath_worker import platform_env as pe

    monkeypatch.delenv("GOLIATH_SITE_CONFIG", raising=False)
    monkeypatch.delenv("GOLIATH_LEGACY_ENV_PREFIXES", raising=False)
    (tmp_path / "site").mkdir()
    (tmp_path / "site" / "acme_site.json").write_text("{}")
    assert pe.resolve_site_manifest(tmp_path) == tmp_path / "site" / "site.json"
    monkeypatch.setenv("GOLIATH_LEGACY_ENV_PREFIXES", "ACME")
    assert pe.resolve_site_manifest(tmp_path) == tmp_path / "site" / "acme_site.json"
    monkeypatch.setenv("GOLIATH_SITE_CONFIG", "/explicit/site.json")
    assert str(pe.resolve_site_manifest(tmp_path)) == "/explicit/site.json"
