# OpenBao server template for a single-node GoliathApp vault (GP-32).
# Copy to /etc/openbao/openbao.hcl, replace <PUBLIC_DNS_OR_IP>, and keep TLS files 0600/0640.
ui            = false
disable_mlock = false   # the systemd unit grants CAP_IPC_LOCK; never swap secrets to disk
cluster_name  = "goliath-vault"
api_addr      = "https://<PUBLIC_DNS_OR_IP>:8200"
cluster_addr  = "https://127.0.0.1:8201"

storage "raft" {
  path    = "/var/lib/openbao/raft"
  node_id = "goliath-vault-1"
}

listener "tcp" {
  address                  = "0.0.0.0:8200"
  cluster_address          = "127.0.0.1:8201"
  tls_cert_file            = "/etc/openbao/tls/server.crt"
  tls_key_file             = "/etc/openbao/tls/server.key"
  tls_min_version          = "tls12"
  tls_disable_client_certs = true
  # Only /v1/sys/health is unauthenticated; telemetry and pprof stay off.
}

# OpenBao 2.x accepts audit devices only from server configuration, not the API.
audit "file" "goliath-file" {
  options {
    file_path = "/var/log/openbao/audit.log"
    mode      = "0600"
  }
}

# Audit logs hold HMAC'd request data only; rotate with logrotate (copytruncate is unsafe,
# send SIGHUP instead) and ship them off the host.
