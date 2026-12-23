# OpenBao server template for a single-node GoliathApp vault (GP-32).
# Copy to /etc/openbao/openbao.hcl, replace <PUBLIC_DNS_OR_IP>, and keep TLS files 0600/0640.
ui            = false
# No disable_mlock: OpenBao 2.7 dropped mlock support and refuses to start if the line is
# present. Turn swap off (or encrypt it) on the host instead; see the OpenBao runbook.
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
  tls_min_version          = "tls13"
  tls_client_ca_file       = "/etc/openbao/tls/client-ca.crt"
  tls_require_and_verify_client_cert = true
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
