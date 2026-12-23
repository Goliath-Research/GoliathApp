# Gateway: short-lived database login and vault-backed storage credentials (credential_ref).
path "database/creds/goliath-gateway" {
  capabilities = ["read"]
}

# Static storage secrets referenced as kv:storage/<name> by cfg.credential (auth_mode vault_ref).
path "goliath-kv/data/storage/*" {
  capabilities = ["read"]
}

# Per-app static storage secrets, referenced as kv:goliath/apps/<app>/storage/<name>
# (the layout the GP-33 import used; <app> is goliathapp or omics).
path "goliath-kv/data/goliath/apps/+/storage/*" {
  capabilities = ["read"]
}

# Shared long-term store (myQNAPcloud One): account keys plus the reference and PHI
# bucket entries, referenced as kv:goliath/shared/storage/myqnapcloud-one[/reference|/phi].
# Workers never hold these keys; every hand-out goes through POST /v1/workers/storage/credentials,
# which writes the credential_issue row to portal.storage_access_audit first.
path "goliath-kv/data/goliath/shared/storage/myqnapcloud-one" {
  capabilities = ["read"]
}

path "goliath-kv/data/goliath/shared/storage/myqnapcloud-one/*" {
  capabilities = ["read"]
}

# Dynamic storage engines (for example aws/creds/<role>) are granted per deployment:
# add one path block per engine role the gateway may issue to workers.

# G3: storage_object data-key wrapping and lease-bound unwrapping via OpenBao Transit.
path "transit/encrypt/goliath-kek" {
  capabilities = ["update"]
}

path "transit/decrypt/goliath-kek" {
  capabilities = ["update"]
}

path "transit/keys/goliath-kek" {
  capabilities = ["read"]
}

path "sys/leases/renew" {
  capabilities = ["update"]
}

path "sys/leases/revoke" {
  capabilities = ["update"]
}
