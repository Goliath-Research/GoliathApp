"""Unit tests for Phase 2 KeyProvider (W11), envelope crypto (W12), storage redaction (W13), and anchoring (W15)."""

from __future__ import annotations

import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import pytest

from goliath_app.security import (
    AzureKeyVaultKeyProvider,
    DestroyedKeyError,
    KeyProviderSecurityError,
    LocalKeyProvider,
    REDACTED_PLACEHOLDER,
    SHREDDED_PLACEHOLDER,
    compare_checkpoint_against_anchor,
    compute_blind_index,
    compute_checkpoint_hash,
    decrypt_restricted_fields,
    encrypt_restricted_fields,
    is_encrypted_envelope,
)
from workflow_engine.cfg.storage_expand import assemble_storage_location, redact_credential


def _has_cryptography() -> bool:
    try:
        import cryptography  # noqa: F401
        return True
    except ImportError:
        return False


class KeyProviderAndEnvelopeTests(unittest.TestCase):
    def test_local_key_provider_refused_in_production(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            key_file = Path(td) / "kek.json"
            key_file.write_text(
                json.dumps(
                    {
                        "active_version": "v1",
                        "keys": {"v1": base64.b64encode(b"k" * 32).decode("ascii")},
                    }
                ),
                encoding="utf-8",
            )
            with mock.patch.dict(os.environ, {"GOLIATH_ENV": "production"}, clear=False):
                with self.assertRaises(KeyProviderSecurityError) as ctx:
                    LocalKeyProvider(key_file)
            self.assertNotIn("Azure", str(ctx.exception))

    def test_azure_key_vault_provider_wrap_unwrap_destroy_with_mock_transport(self) -> None:
        calls: list[tuple[str, dict[str, object]]] = []

        def fake_post(url: str, payload: dict[str, object], headers: dict[str, str]) -> dict[str, object]:
            self.assertIn("Bearer test-token", headers["Authorization"])
            calls.append((url, payload))
            if url.endswith("/wrapkey?api-version=7.4"):
                return {"value": f"wrapped::{payload['value']}"}
            if url.endswith("/unwrapkey?api-version=7.4"):
                raw = str(payload["value"]).removeprefix("wrapped::")
                return {"value": raw}
            if url.endswith("/rotate?api-version=7.4"):
                return {"key": {"kid": "https://vault.example.net/keys/kek/v2"}}
            return {}

        provider = AzureKeyVaultKeyProvider(
            vault_url="https://vault.example.net",
            key_name="kek",
            key_version="v1",
            token_provider=lambda: "test-token",
            http_post_json=fake_post,
        )
        dek = os.urandom(32)
        wrapped = provider.wrap_key(dek)
        self.assertEqual(wrapped.kek_version, "v1")
        self.assertEqual(
            provider.unwrap_key(wrapped.wrapped_key_b64, kek_version="v1", data_key_id="dk-1"),
            dek,
        )
        self.assertEqual(provider.rotate_kek(), "v2")
        provider.destroy_key("dk-1")
        with self.assertRaises(DestroyedKeyError):
            provider.unwrap_key(wrapped.wrapped_key_b64, kek_version="v1", data_key_id="dk-1")
        self.assertGreaterEqual(len(calls), 3)

    @pytest.mark.skipif(not _has_cryptography(), reason="cryptography package installed in CI/runtime")
    def test_local_key_rotation_envelope_and_shred_cycle(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            key_file = Path(td) / "kek.json"
            key_file.write_text(
                json.dumps(
                    {
                        "active_version": "v1",
                        "keys": {"v1": base64.b64encode(os.urandom(32)).decode("ascii")},
                    }
                ),
                encoding="utf-8",
            )
            provider = LocalKeyProvider(key_file)
            dek = os.urandom(32)
            wrapped_v1 = provider.wrap_key(dek)

            doc = encrypt_restricted_fields(
                {"Label": "Row", "NationalId": "999-11-2222"},
                restricted_fields={"NationalId"},
                data_key=dek,
                data_key_id="dk-subj-9",
                class_name="domain/Subject",
            )
            self.assertTrue(is_encrypted_envelope(doc["NationalId"]))
            self.assertNotIn("999-11-2222", json.dumps(doc))

            v2 = provider.rotate_kek()
            self.assertEqual(v2, "v2")
            raw_dek = provider.unwrap_key(wrapped_v1.wrapped_key_b64, kek_version="v1", data_key_id="dk-subj-9")
            wrapped_v2 = provider.wrap_key(raw_dek)

            unauth = decrypt_restricted_fields(
                doc,
                restricted_fields={"NationalId"},
                class_name="domain/Subject",
                authorized=False,
                resolve_data_key=lambda dk_id: provider.unwrap_key(wrapped_v2.wrapped_key_b64, kek_version="v2", data_key_id=dk_id),
            )
            self.assertEqual(unauth["NationalId"], REDACTED_PLACEHOLDER)

            auth = decrypt_restricted_fields(
                doc,
                restricted_fields={"NationalId"},
                class_name="domain/Subject",
                authorized=True,
                resolve_data_key=lambda dk_id: provider.unwrap_key(wrapped_v2.wrapped_key_b64, kek_version="v2", data_key_id=dk_id),
            )
            self.assertEqual(auth["NationalId"], "999-11-2222")

            provider.destroy_key("dk-subj-9")
            shredded = decrypt_restricted_fields(
                doc,
                restricted_fields={"NationalId"},
                class_name="domain/Subject",
                authorized=True,
                resolve_data_key=lambda dk_id: provider.unwrap_key(wrapped_v2.wrapped_key_b64, kek_version="v2", data_key_id=dk_id),
            )
            self.assertEqual(shredded["NationalId"], SHREDDED_PLACEHOLDER)


class StorageExpandRedactionTests(unittest.TestCase):
    def test_concrete_and_encrypted_secrets_are_never_embedded_in_task_json(self) -> None:
        secret = {
            "authMode": "static_keys",
            "accessKeyId": "AKIA_FAKE_KEY",
            "secretAccessKey": "SUPER_SECRET_VALUE_123",
            "sasToken": "?sv=2025&sig=secret",
            "data_key_id": "dk-cred-1",
        }
        loc = assemble_storage_location(
            {"bucket": "regulated-bucket", "secretAccessKey": "LEAK_IN_LOCATION"},
            provider="s3",
            prefix="runs/",
            credential_name="primary-s3-cred",
            credential_version="2",
            content_hash="abc123",
            secret=secret,
        )
        serialized = json.dumps(loc)
        self.assertNotIn("SUPER_SECRET_VALUE_123", serialized)
        self.assertNotIn("AKIA_FAKE_KEY", serialized)
        self.assertNotIn("LEAK_IN_LOCATION", serialized)
        self.assertNotIn("?sv=2025", serialized)
        self.assertEqual(loc["credentials"]["authMode"], "credential_ref")
        self.assertEqual(loc["credentials"]["credentialName"], "primary-s3-cred")
        self.assertEqual(loc["credentials"]["dataKeyId"], "dk-cred-1")
        self.assertTrue(loc["credentials"]["auditRequired"])
        self.assertTrue(loc["auditRequired"])

    def test_safe_reference_modes_preserved_and_redact_credential(self) -> None:
        loc = assemble_storage_location(
            {"accountName": "acct", "container": "data"},
            provider="azure_blob",
            credential_name="akv-blob",
            credential_version="1",
            secret={
                "authMode": "azure_key_vault",
                "vaultUrl": "https://vault.example.net",
                "secretName": "blob-sas",
            },
        )
        self.assertEqual(loc["credentials"]["authMode"], "azure_key_vault")
        self.assertEqual(loc["credentials"]["vaultUrl"], "https://vault.example.net")
        self.assertTrue(loc["credentials"]["auditRequired"])

        redacted = redact_credential(
            {"$goliath_enc": "v1", "authMode": "credential_ref", "data_key_id": "dk-1"}
        )
        self.assertEqual(redacted, {"authMode": "credential_ref", "dataKeyId": "dk-1", "encrypted": True})


class LedgerAnchoringTests(unittest.TestCase):
    def test_checkpoint_hash_and_rewrite_detection(self) -> None:
        digest, snapshot = compute_checkpoint_hash(
            [
                {"ledger_name": "portal.shred_ledger", "last_seq": 2, "last_hash_hex": "bb" * 32},
                {"ledger_name": "portal.access_audit", "last_seq": 5, "last_hash_hex": "aa" * 32},
            ]
        )
        self.assertEqual(len(digest), 64)
        self.assertEqual(snapshot[0]["ledger_name"], "portal.access_audit")

        comparisons = compare_checkpoint_against_anchor(
            snapshot,
            current_hashes_by_ledger_and_seq={
                ("portal.access_audit", 5): "cc" * 32,  # rewritten even if chain was recomputed
                ("portal.shred_ledger", 2): "bb" * 32,
            },
        )
        by_name = {c.ledger_name: c.status for c in comparisons}
        self.assertEqual(by_name["portal.access_audit"], "REWRITTEN")
        self.assertEqual(by_name["portal.shred_ledger"], "MATCH")

    def test_blind_index_normalization(self) -> None:
        key = b"x" * 32
        self.assertEqual(
            compute_blind_index(" Patient@Example.COM ", blind_index_key=key, class_name="c", field_name="Email"),
            compute_blind_index("patient@example.com", blind_index_key=key, class_name="c", field_name="Email"),
        )


if __name__ == "__main__":
    unittest.main()
