#!/usr/bin/env bash
# Starts the clinic check-in demo on Docker: five services that call each other (front-desk → checkin-api →
# appointments, insurance-verification, billing-service), a Postgres billing-db, Fluent Bit shipping every
# container's logs to StackLens, and (optional) the auto-heal runner. Safe to run again: it replaces them.
#
#   STACKLENS_URL           e.g. https://your-stacklens.onrender.com  (or http://localhost:4001)
#   STACKLENS_INGEST_TOKEN  slk_… from Admin → Integrations → Log sources
#   STACKLENS_RUNNER_TOKEN  slr_… from Admin → Integrations → Auto-heal → Runners (optional)
#
# Tokens can also live in files: ~/.stacklens-demo/ingest-token and ~/.stacklens-demo/runner-token
# (chmod 600). They are never printed. Stops the live-checkout demo's containers if they are running.
set -euo pipefail
cd "$(dirname "$0")"
DIR="$(pwd)"

: "${STACKLENS_URL:?Set STACKLENS_URL, e.g. https://your-stacklens.onrender.com}"
STACKLENS_URL="${STACKLENS_URL%/}"
CONF="$HOME/.stacklens-demo"
[ -z "${STACKLENS_INGEST_TOKEN:-}" ] && [ -f "$CONF/ingest-token" ] && STACKLENS_INGEST_TOKEN="$(tr -d '[:space:]' < "$CONF/ingest-token")"
[ -z "${STACKLENS_RUNNER_TOKEN:-}" ] && [ -f "$CONF/runner-token" ] && STACKLENS_RUNNER_TOKEN="$(tr -d '[:space:]' < "$CONF/runner-token")"
case "${STACKLENS_INGEST_TOKEN:-}" in slk_*) ;; *) echo "Set STACKLENS_INGEST_TOKEN (slk_…)"; exit 1;; esac
# Passed to docker by name (-e NAME), so the values never appear on a command line.
export STACKLENS_INGEST_TOKEN STACKLENS_RUNNER_TOKEN="${STACKLENS_RUNNER_TOKEN:-}"

proto="${STACKLENS_URL%%://*}"; hostport="${STACKLENS_URL#*://}"; hostport="${hostport%%/*}"
host="${hostport%%:*}"; port="${hostport##*:}"; [ "$port" = "$host" ] && port=$([ "$proto" = https ] && echo 443 || echo 80)
case "$host" in localhost|127.0.0.1) host=host.docker.internal;; esac
tls=$([ "$proto" = https ] && echo On || echo Off)
runner_url="$proto://$host$([ "$port" = 443 ] || [ "$port" = 80 ] || echo ":$port")"

NET=stacklens-clinic
LABELS=(--label com.docker.compose.project=stacklens-clinic)
LOGS=(--log-driver fluentd --log-opt fluentd-address=127.0.0.1:24224 --log-opt fluentd-async=true
      --log-opt fluentd-sub-second-precision=true --log-opt 'tag={{.Name}}')
SERVICES=(appointments insurance-verification billing-service checkin-api front-desk)

echo "Replacing clinic demo containers…"
docker stop checkout-app orders-db >/dev/null 2>&1 || true   # the older live-checkout demo, if running
docker rm -f fluent-bit heal-runner billing-db "${SERVICES[@]}" >/dev/null 2>&1 || true
docker network create "$NET" >/dev/null 2>&1 || true

docker run -d --name fluent-bit --restart unless-stopped "${LABELS[@]}" -p 127.0.0.1:24224:24224 \
  -e STACKLENS_HOST="$host" -e STACKLENS_PORT="$port" -e STACKLENS_TLS="$tls" -e STACKLENS_INGEST_TOKEN \
  -v "$DIR/fluent-bit.conf:/fluent-bit/etc/fluent-bit.conf:ro" fluent/fluent-bit:latest >/dev/null
echo "  fluent-bit              → $host:$port (tls $tls)"

docker run -d --name billing-db --restart unless-stopped --network "$NET" "${LABELS[@]}" "${LOGS[@]}" \
  -e POSTGRES_DB=billing -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine >/dev/null
echo "  billing-db              (Postgres 16, demo only: no password, not reachable from outside Docker)"
for _ in $(seq 1 30); do docker exec billing-db pg_isready -q -U postgres 2>/dev/null && break; sleep 1; done

for s in "${SERVICES[@]}"; do
  docker run -d --init --name "$s" --restart unless-stopped --network "$NET" "${LABELS[@]}" "${LOGS[@]}" \
    -e SERVICE="$s" -e ROUND_SECONDS="${ROUND_SECONDS:-10}" -v "$DIR/services.js:/app/services.js:ro" \
    node:22-alpine node /app/services.js >/dev/null
  printf '  %-23s\n' "$s"
done

if [[ "${STACKLENS_RUNNER_TOKEN:-}" == slr_* ]]; then
  docker run -d --init --name heal-runner --restart unless-stopped "${LABELS[@]}" -v /var/run/docker.sock:/var/run/docker.sock \
    -e STACKLENS_URL="$runner_url" -e STACKLENS_RUNNER_TOKEN -e HEAL_ALLOWED_CONTAINERS=billing-service,billing-db \
    node:22-alpine sh -c 'wget -qO /heal-runner.mjs "$STACKLENS_URL/api/heal/runner.mjs" && node /heal-runner.mjs' >/dev/null
  echo "  heal-runner             → $runner_url (may act on billing-service, billing-db)"
else
  echo "  heal-runner             skipped (no STACKLENS_RUNNER_TOKEN)"
fi
echo "Done. One check-in every ${ROUND_SECONDS:-10}s. Break it with ./break.sh db|jam|outage|payer; ./break.sh reset puts it right."
