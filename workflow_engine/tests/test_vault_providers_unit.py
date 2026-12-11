"""Unit tests for the pluggable key/secret provider registry and the OpenBao client (no server)."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from typing import Any, Optional

import pytest

from goliath_app.security import providers as prov
from goliath_app.security.key_providers import KeyProviderSecurityError, LocalKeyProvider
from goliath_app.security.openbao import (
    OpenBaoClient,
    OpenBaoConfig,
    OpenBaoSecretProvider,
    OpenBaoTransitKeyProvider,
    ciphertext_version,
)
from goliath_app.security.providers import LocalSecretProvider, SecretProviderError


def _local_kek(tmp_path: Path) -> Path:
    p = tmp_path / "kek.json"
    p.write_text(json.dumps({"active_version": "v1", "keys": {"v1": base64.b64encode(b"k" * 32).decode()}}))
    return p


def test_builtin_kinds_and_default_is_openbao() -> None:
    assert prov.DEFAULT_PROVIDER_KIND == "openbao"
    kinds = prov.key_provider_kinds()
    assert {"local", "openbao", "azure_key_vault"} <= set(kinds)
    assert kinds["local"].production_allowed is False
    assert kinds["openbao"].production_allowed is True
    assert prov.secret_provider_kinds()["local"].production_allowed is False


def test_production_refuses_local_providers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """G8: production never runs the local key or secret provider, whatever the config says."""
    env = {"GOLIATH_KEY_PROVIDER": "local", "GOLIATH_LOCAL_KEK_FILE": str(_local_kek(tmp_path)),
           "GOLIATH_SECRET_PROVIDER": "local", "GOLIATH_LOCAL_SECRET_FILE": str(tmp_path / "s.json")}
    assert isinstance(prov.key_provider_from_env(env), LocalKeyProvider)
    monkeypatch.setenv("GOLIATH_ENV", "production")
    with pytest.raises(KeyProviderSecurityError, match="not allowed in production"):
        prov.key_provider_from_env(env)
    with pytest.raises(KeyProviderSecurityError, match="not allowed in production"):
        prov.secret_provider_from_env(env)
    with pytest.raises(KeyProviderSecurityError):
        LocalKeyProvider(_local_kek(tmp_path))
    with pytest.raises(KeyProviderSecurityError):
        LocalSecretProvider(tmp_path / "s.json")


def test_local_can_never_be_registered_for_production() -> None:
    with pytest.raises(ValueError, match="never be allowed in production"):
        prov.register_key_provider("local", lambda env: None, production_allowed=True, replace=True)  # type: ignore[arg-type, return-value]


def test_plugins_can_add_and_override_kinds(tmp_path: Path) -> None:
    sentinel = LocalSecretProvider(tmp_path / "plugin.json")
    prov.register_secret_provider("acme_vault", lambda env: sentinel, production_allowed=True)
    try:
        assert prov.secret_provider_from_env({"GOLIATH_SECRET_PROVIDER": "acme_vault"}) is sentinel
        with pytest.raises(ValueError, match="already registered"):
            prov.register_secret_provider("acme_vault", lambda env: sentinel, production_allowed=True)
    finally:
        prov._SECRET_PROVIDERS.pop("acme_vault", None)
    with pytest.raises(KeyProviderSecurityError, match="unknown provider kind"):
        prov.secret_provider_from_env({"GOLIATH_SECRET_PROVIDER": "nope"})


def test_azure_is_an_optional_plugin() -> None:
    try:
        import azure.identity  # type: ignore[import-not-found]  # noqa: F401
    except ImportError:
        with pytest.raises(KeyProviderSecurityError, match="optional plugin"):
            prov.key_provider_from_env({"GOLIATH_KEY_PROVIDER": "azure_key_vault"})


def test_openbao_config_requires_https_and_secret_files(monkeypatch: pytest.MonkeyPatch) -> None:
    with pytest.raises(KeyProviderSecurityError, match="https"):
        OpenBaoConfig(addr="http://bao.example:8200", auth_method="token", token_file="/x")
    with pytest.raises(KeyProviderSecurityError, match="loopback"):
        OpenBaoConfig(addr="http://bao.example:8200", auth_method="token", token_file="/x", allow_insecure_http=True)
    OpenBaoConfig(addr="http://127.0.0.1:8200", auth_method="token", token_file="/x", allow_insecure_http=True)
    monkeypatch.setenv("GOLIATH_ENV", "production")
    with pytest.raises(KeyProviderSecurityError, match="refused in production"):
        OpenBaoConfig(addr="http://127.0.0.1:8200", auth_method="token", token_file="/x", allow_insecure_http=True)
    with pytest.raises(KeyProviderSecurityError, match="ROLE_ID"):
        OpenBaoConfig(addr="https://bao.example:8200")
    with pytest.raises(KeyProviderSecurityError, match="GOLIATH_OPENBAO_ADDR"):
        OpenBaoConfig.from_env({})


class _FakeBao:
    """Records requests; answers AppRole login, transit and KV the way OpenBao does."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, Optional[dict[str, Any]], dict[str, str]]] = []
        self.version = 1
        self.forbid_once = False
        self.login_ttl = 3600

    def __call__(self, method: str, url: str, body: Optional[bytes], headers: dict[str, str]) -> tuple[int, bytes]:
        payload: dict[str, Any] = json.loads(body) if body else {}
        path = url.split("/v1/", 1)[1]
        self.calls.append((method, path, payload, headers))
        if path == "auth/approle/login":
            return 200, json.dumps({"auth": {"client_token": "tok-1", "lease_duration": self.login_ttl}}).encode()
        if self.forbid_once:
            self.forbid_once = False
            return 403, json.dumps({"errors": ["permission denied"]}).encode()
        if path.startswith("transit/encrypt/"):
            return 200, json.dumps({"data": {"ciphertext": f"vault:v{self.version}:" + payload["plaintext"]}}).encode()
        if path.startswith("transit/decrypt/"):
            return 200, json.dumps({"data": {"plaintext": payload["ciphertext"].split(":", 2)[2]}}).encode()
        if path.startswith("transit/keys/") and path.endswith("/rotate"):
            self.version += 1
            return 204, b""
        if path.startswith("transit/keys/"):
            return 200, json.dumps({"data": {"latest_version": self.version, "min_decryption_version": 1}}).encode()
        if path.startswith("database/creds/"):
            return 200, json.dumps({"lease_id": "database/creds/x/abc", "lease_duration": 600, "renewable": True,
                                    "data": {"username": "v-x", "password": "s3cr3t-pw"}}).encode()
        return 404, json.dumps({"errors": []}).encode()


def _client(tmp_path: Path, fake: _FakeBao) -> OpenBaoClient:
    secret = tmp_path / "sid"
    secret.write_text("secret-id")
    cfg = OpenBaoConfig(addr="https://bao.example:8200", role_id="rid", secret_id_file=str(secret), namespace="goliath")
    return OpenBaoClient(cfg, transport=fake)


def test_transit_provider_versions_and_relogin(tmp_path: Path) -> None:
    fake = _FakeBao()
    kp = OpenBaoTransitKeyProvider(_client(tmp_path, fake))
    wrapped = kp.wrap_key(b"\x01" * 32, aad=b"subject-9")
    assert wrapped.kek_version == "v1" and ciphertext_version(wrapped.wrapped_key_b64) == "v1"
    enc_call = [c for c in fake.calls if c[1].startswith("transit/encrypt/")][0]
    assert enc_call[2] and enc_call[2]["associated_data"] == base64.b64encode(b"subject-9").decode()
    assert enc_call[3]["X-Vault-Token"] == "tok-1" and enc_call[3]["X-Vault-Namespace"] == "goliath"
    assert kp.unwrap_key(wrapped.wrapped_key_b64, kek_version="v1", aad=b"subject-9") == b"\x01" * 32
    with pytest.raises(KeyProviderSecurityError, match="does not match"):
        kp.unwrap_key(wrapped.wrapped_key_b64, kek_version="v2")
    assert kp.rotate_kek() == "v2"
    fake.forbid_once = True  # expired token: one re-login, then success
    assert kp.active_kek_version() == "v2"
    assert sum(1 for c in fake.calls if c[1] == "auth/approle/login") == 2
    kp.destroy_key("dk-1")
    from goliath_app.security.key_providers import DestroyedKeyError
    with pytest.raises(DestroyedKeyError):
        kp.unwrap_key(wrapped.wrapped_key_b64, kek_version="v1", data_key_id="dk-1")


def test_secret_provider_refs_and_db_credentials(tmp_path: Path) -> None:
    sp = OpenBaoSecretProvider(_client(tmp_path, _FakeBao()))
    cred = sp.issue_database_credential("goliath-gateway")
    assert cred.username == "v-x" and cred.lease_duration_seconds == 600
    assert cred.password == "s3cr3t-pw" and "s3cr3t-pw" not in repr(cred)
    for bad in ("sys/leases/lookup", "goliath-kv/data/../x", "transit/keys/goliath-kek", "kv:"):
        with pytest.raises(SecretProviderError):
            sp.issue_secret(bad)


def test_db_credential_is_issued_on_a_fresh_login_and_capped_by_the_token(tmp_path: Path) -> None:
    # The login is a child lease of the AppRole token; OpenBao drops it with the token.
    fake = _FakeBao()
    sp = OpenBaoSecretProvider(_client(tmp_path, fake))
    sp.issue_database_credential("goliath-gateway")
    sp.issue_database_credential("goliath-gateway")
    assert sum(1 for c in fake.calls if c[1] == "auth/approle/login") == 2
    fake.login_ttl = 120
    cred = sp.issue_database_credential("goliath-portal")
    assert 0 < cred.lease_duration_seconds <= 120


def test_local_secret_provider_versions_and_cas(tmp_path: Path) -> None:
    sp = LocalSecretProvider(tmp_path / "s.json")
    assert sp.write_secret("anchors/x/1", {"a": 1}, cas=0) == 1
    with pytest.raises(SecretProviderError, match="check-and-set"):
        sp.write_secret("anchors/x/1", {"a": 2}, cas=0)
    assert sp.read_secret("anchors/x/1") == {"a": 1}
    assert sp.list_secrets("anchors/x") == ["1"]
    assert sp.issue_secret("kv:anchors/x/1").data == {"a": 1}
    assert (tmp_path / "s.json").stat().st_mode & 0o777 == 0o600
