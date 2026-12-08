# Ledger anchor verification: read-only.
path "goliath-kv/data/anchors/*" {
  capabilities = ["read"]
}

path "goliath-kv/metadata/anchors/*" {
  capabilities = ["list", "read"]
}
