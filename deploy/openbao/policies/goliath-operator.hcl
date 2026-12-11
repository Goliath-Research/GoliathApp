# Day-to-day operator token (replaces the revoked root token): manage engines, policies,
# AppRoles and leases, read the (declarative) audit configuration. It cannot read application secrets
# or use the Transit key.
path "sys/mounts" { capabilities = ["read"] }
path "sys/mounts/*" { capabilities = ["create", "read", "update"] }
path "sys/policies/acl/*" { capabilities = ["create", "read", "update", "list"] }
path "sys/auth" { capabilities = ["read"] }
path "sys/auth/*" { capabilities = ["create", "read", "update", "sudo"] }
path "sys/audit" { capabilities = ["read", "sudo"] }
path "sys/leases/lookup/*" { capabilities = ["list", "sudo"] }
path "sys/leases/revoke" { capabilities = ["update"] }
path "sys/leases/revoke-prefix/*" { capabilities = ["update", "sudo"] }
path "sys/storage/raft/snapshot" { capabilities = ["read"] }
path "auth/approle/role/*" { capabilities = ["create", "read", "update", "list"] }
path "database/config/*" { capabilities = ["create", "read", "update"] }
path "database/roles/*" { capabilities = ["create", "read", "update", "list"] }
path "database/rotate-root/*" { capabilities = ["update"] }
path "transit/keys/goliath-kek" { capabilities = ["read"] }
path "goliath-kv/config" { capabilities = ["read", "update"] }
path "goliath-kv/metadata/*" { capabilities = ["list", "read"] }
