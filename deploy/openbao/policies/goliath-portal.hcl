# Portal host: short-lived database login and field-encryption key wrapping (Transit).
path "database/creds/goliath-portal" {
  capabilities = ["read"]
}

path "transit/encrypt/goliath-kek" {
  capabilities = ["update"]
}

path "transit/decrypt/goliath-kek" {
  capabilities = ["update"]
}

path "transit/keys/goliath-kek" {
  capabilities = ["read"]
}

path "sys/leases/revoke" {
  capabilities = ["update"]
}
