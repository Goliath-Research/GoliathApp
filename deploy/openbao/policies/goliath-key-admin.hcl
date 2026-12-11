# Security operator: KEK rotation, re-wrapping and retiring old key versions.
# Cannot export or delete the key (deletion_allowed stays false on the key).
path "transit/keys/goliath-kek" {
  capabilities = ["read"]
}

path "transit/keys/goliath-kek/rotate" {
  capabilities = ["update"]
}

path "transit/keys/goliath-kek/config" {
  capabilities = ["update"]
}

path "transit/rewrap/goliath-kek" {
  capabilities = ["update"]
}

path "transit/encrypt/goliath-kek" {
  capabilities = ["update"]
}

path "transit/decrypt/goliath-kek" {
  capabilities = ["update"]
}
