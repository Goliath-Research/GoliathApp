"""Platform security primitives: KeyProvider (W11), envelope encryption (W12), anchoring (W15)."""

from .anchoring import AnchorComparison, compute_checkpoint_hash, compare_checkpoint_against_anchor
from .envelope import (
    ENVELOPE_ALG,
    ENVELOPE_VERSION,
    REDACTED_PLACEHOLDER,
    SHREDDED_PLACEHOLDER,
    compute_blind_index,
    decrypt_restricted_fields,
    decrypt_value,
    encrypt_restricted_fields,
    encrypt_value,
    is_encrypted_envelope,
)
from .key_providers import (
    AzureKeyVaultKeyProvider,
    DestroyedKeyError,
    KeyProvider,
    KeyProviderSecurityError,
    LocalKeyProvider,
    WrappedKeyResult,
)

__all__ = [
    "AnchorComparison",
    "AzureKeyVaultKeyProvider",
    "DestroyedKeyError",
    "ENVELOPE_ALG",
    "ENVELOPE_VERSION",
    "KeyProvider",
    "KeyProviderSecurityError",
    "LocalKeyProvider",
    "REDACTED_PLACEHOLDER",
    "SHREDDED_PLACEHOLDER",
    "WrappedKeyResult",
    "compare_checkpoint_against_anchor",
    "compute_blind_index",
    "compute_checkpoint_hash",
    "decrypt_restricted_fields",
    "decrypt_value",
    "encrypt_restricted_fields",
    "encrypt_value",
    "is_encrypted_envelope",
]
