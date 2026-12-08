# Gateway: short-lived database login and vault-backed storage credentials (credential_ref).
path "database/creds/goliath-gateway" {
  capabilities = ["read"]
}

# Static storage secrets referenced as kv:storage/<name> by cfg.credential (auth_mode vault_ref).
path "goliath-kv/data/storage/*" {
  capabilities = ["read"]
}

# Dynamic storage engines (for example aws/creds/<role>) are granted per deployment:
# add one path block per engine role the gateway may issue to workers.

path "sys/leases/renew" {
  capabilities = ["update"]
}
