# Ledger anchoring: create-only. Without "update" an existing anchor can never be overwritten,
# and without "delete"/"destroy" no version can be removed.
path "goliath-kv/data/anchors/*" {
  capabilities = ["create"]
}

path "goliath-kv/metadata/anchors/*" {
  capabilities = ["list"]
}
