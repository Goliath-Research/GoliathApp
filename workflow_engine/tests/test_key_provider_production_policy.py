"""Fail-closed production key & secret provider policy tests (G1/G8)."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path

import pytest

from goliath_app.security.key_providers import (
    KeyProviderSecurityError,
    LocalKeyProvider,
    is_production_env,
)
from goliath_app.security.meta_fields import _assert_key_provider_allowed
from goliath_app.security.providers import (
    LocalSecretProvider,
    SecretProviderError,
    key_provider_from_env,
    secret_provider_from_env,
)


def _write_local_kek(path: Path) -> Path:
    path.write_text(
        json.dumps(
            {
                "active_version": "v1",
                "keys": {"v1": base64.b64encode(os.urandom(32)).decode("ascii")},
            }
        ),
        encoding="utf-8",
    )
    return path


def test_production_env_defaults_fail_closed_without_openbao(monkeypatch: pytest.MonkeyPatch) -> None:
    for var in ("GOLIATH_ENV", "NODE_ENV", "APP_ENV", "GOLIATH_REAL_DATA_TARGET", "GOLIATH_KEY_PROVIDER"):
        monkeypatch.delenv(var, raising=False)

    assert is_production_env({"GOLIATH_ENV": "production"}) is True
    assert is_production_env({"GOLIATH_ENV": "goliath-prod"}) is True
    assert is_production_env({"GOLIATH_ENV": "tenant_production"}) is True
    assert is_production_env({"NODE_ENV": "production"}) is True
    assert is_production_env({"APP_ENV": "prod"}) is True
    assert is_production_env({"GOLIATH_REAL_DATA_TARGET": "1"}) is True
    assert is_production_env({}) is False

    with pytest.raises((KeyProviderSecurityError, SecretProviderError)):
        key_provider_from_env({"GOLIATH_ENV": "production"})

    with pytest.raises((SecretProviderError, KeyProviderSecurityError)):
        secret_provider_from_env({"GOLIATH_ENV": "production"})


def test_partial_env_dict_inherits_production_from_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Provider resolution must fail closed when the process is production but env omits GOLIATH_ENV."""
    kek_file = _write_local_kek(tmp_path / "kek.json")
    sec_file = tmp_path / "secrets.json"
    sec_file.write_text("{}", encoding="utf-8")
    partial = {
        "GOLIATH_KEY_PROVIDER": "local",
        "GOLIATH_LOCAL_KEK_FILE": str(kek_file),
        "GOLIATH_SECRET_PROVIDER": "local",
        "GOLIATH_LOCAL_SECRET_FILE": str(sec_file),
    }
    assert isinstance(key_provider_from_env(partial), LocalKeyProvider)
    monkeypatch.setenv("GOLIATH_ENV", "production")
    with pytest.raises(KeyProviderSecurityError, match="not allowed in production"):
        key_provider_from_env(partial)
    with pytest.raises(KeyProviderSecurityError, match="not allowed in production"):
        secret_provider_from_env(partial)


def test_local_key_and_secret_providers_are_refused_via_explicit_env(tmp_path: Path) -> None:
    kek_file = _write_local_kek(tmp_path / "kek.json")
    sec_file = tmp_path / "secrets.json"
    sec_file.write_text("{}", encoding="utf-8")

    # Works in explicit non-prod env, fails closed in explicit production or real-data env.
    dev_provider = LocalKeyProvider(kek_file, env={})
    _assert_key_provider_allowed(dev_provider, env={})

    for prod_env in (
        {"GOLIATH_ENV": "production"},
        {"GOLIATH_REAL_DATA_TARGET": "1"},
    ):
        with pytest.raises(KeyProviderSecurityError, match="prohibited in production"):
            LocalKeyProvider(kek_file, env=prod_env)

        with pytest.raises(SecretProviderError, match="prohibited in production"):
            LocalSecretProvider(sec_file, env=prod_env)

        with pytest.raises(KeyProviderSecurityError, match="not allowed in production"):
            key_provider_from_env(
                {
                    **prod_env,
                    "GOLIATH_KEY_PROVIDER": "local",
                    "GOLIATH_LOCAL_KEK_FILE": str(kek_file),
                }
            )

        with pytest.raises(KeyProviderSecurityError, match="not allowed in production"):
            secret_provider_from_env(
                {
                    **prod_env,
                    "GOLIATH_SECRET_PROVIDER": "local",
                    "GOLIATH_LOCAL_SECRET_FILE": str(sec_file),
                }
            )

        with pytest.raises(KeyProviderSecurityError, match="prohibited in production"):
            _assert_key_provider_allowed(dev_provider, env=prod_env)


def test_openbao_role_id_file_supported_and_device_adapters_fail_closed_in_prod(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from goliath_app.device_adapter.ha_adapter import HomeAssistantAdapterConfig, HomeAssistantDeviceAdapter
    from goliath_app.device_adapter.mqtt_adapter import MqttAdapterConfig, MqttDeviceAdapter
    from goliath_app.device_adapter.secrets import SecretRef
    from goliath_app.security.openbao import OpenBaoConfig

    role_file = tmp_path / "role_id"
    secret_file = tmp_path / "secret_id"
    role_file.write_text("docker-role-id\n", encoding="utf-8")
    secret_file.write_text("docker-secret-id\n", encoding="utf-8")

    cfg = OpenBaoConfig.from_env(
        {
            "GOLIATH_ENV": "goliath-prod",
            "GOLIATH_OPENBAO_ADDR": "https://bao.example:8200",
            "GOLIATH_OPENBAO_AUTH": "approle",
            "GOLIATH_OPENBAO_ROLE_ID_FILE": str(role_file),
            "GOLIATH_OPENBAO_SECRET_ID_FILE": str(secret_file),
        }
    )
    assert cfg.role_id is None
    assert cfg.role_id_file == str(role_file)

    monkeypatch.setenv("GOLIATH_ENV", "goliath-prod")
    with pytest.raises(KeyProviderSecurityError, match="verify_tls=False"):
        HomeAssistantDeviceAdapter(
            HomeAssistantAdapterConfig(
                adapter_id="ha1",
                organization_key="org",
                device_key="dev",
                token_ref=SecretRef(env_name="HA_TOK"),
                verify_tls=False,
            )
        )
    with pytest.raises(KeyProviderSecurityError, match="tls_insecure=True"):
        MqttDeviceAdapter(
            MqttAdapterConfig(
                adapter_id="mq1",
                organization_key="org",
                device_key="dev",
                use_tls=True,
                tls_insecure=True,
            )
        )
