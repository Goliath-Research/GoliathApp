#!/usr/bin/env bash
# Start a throwaway OpenBao dev server with TLS for CI integration tests.
# Exports GOLIATH_TEST_OPENBAO_ADDR / _CACERT / _ROOT_TOKEN_FILE and puts bao on PATH.
# The dev root token is random, lives only in a 0600 file, and dies with the job.
set -euo pipefail

version="${OPENBAO_VERSION:-2.7.3}"
sha256="${OPENBAO_SHA256:-131df9a21cf3dd2dff47107110b369c9974cbdaa482bcbc723b81b3403c68ecd}"
dir="${RUNNER_TEMP:-/tmp}/openbao"
mkdir -p "$dir/tls"
chmod 700 "$dir"

curl -fsSL -o "$dir/bao.tgz" \
  "https://github.com/openbao/openbao/releases/download/v${version}/openbao_${version}_linux_amd64.tar.gz"
echo "${sha256}  $dir/bao.tgz" | sha256sum -c -
tar -xzf "$dir/bao.tgz" -C "$dir" bao

umask 077
head -c 32 /dev/urandom | base64 | tr -d '/+=\n' > "$dir/root.token"
"$dir/bao" server -dev -dev-tls -dev-tls-cert-dir="$dir/tls" \
  -dev-root-token-id="$(cat "$dir/root.token")" \
  -dev-listen-address=127.0.0.1:8200 > "$dir/server.log" 2>&1 &

for _ in $(seq 1 30); do
  if curl -fsS --cacert "$dir/tls/vault-ca.pem" https://127.0.0.1:8200/v1/sys/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fsS --cacert "$dir/tls/vault-ca.pem" https://127.0.0.1:8200/v1/sys/health >/dev/null

if [[ -n "${GITHUB_ENV:-}" ]]; then
  {
    echo "GOLIATH_TEST_OPENBAO_ADDR=https://127.0.0.1:8200"
    echo "GOLIATH_TEST_OPENBAO_CACERT=$dir/tls/vault-ca.pem"
    echo "GOLIATH_TEST_OPENBAO_ROOT_TOKEN_FILE=$dir/root.token"
  } >> "$GITHUB_ENV"
  echo "$dir" >> "$GITHUB_PATH"
fi
"$dir/bao" version
