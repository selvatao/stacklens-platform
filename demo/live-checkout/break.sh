#!/usr/bin/env bash
# Breaks the live-checkout demo in one of three ways, each with a real fix that auto-heal can run.
#   ./break.sh disk    fill checkout-app's /tmp/cache    → "No space left on device"   (heal: empty /tmp/cache)
#   ./break.sh db      stop the orders-db container      → "Database connection failed" (heal: restart orders-db)
#   ./break.sh stuck   jam checkout-app's worker pool    → "Worker pool exhausted"      (heal: restart checkout-app)
#   ./break.sh reset   undo all three by hand
#   ./break.sh status  show the containers and checkout-app's last lines
set -euo pipefail
case "${1:-}" in
  disk)   docker exec checkout-app sh -c 'head -c 1048576 /dev/zero > /tmp/cache/fill.bin' && echo "Disk full: /tmp/cache filled";;
  db)     docker stop orders-db >/dev/null && echo "orders-db stopped";;
  stuck)  docker kill -s USR2 checkout-app >/dev/null && echo "checkout-app worker pool jammed";;
  reset)
    docker start orders-db >/dev/null
    docker exec checkout-app sh -c 'rm -f /tmp/cache/*' || true
    docker restart checkout-app >/dev/null
    echo "Reset: cache emptied, orders-db running, checkout-app restarted";;
  status)
    docker ps -a --filter label=com.docker.compose.project=stacklens-demo --format '{{.Names}}\t{{.Status}}'
    echo; docker logs --tail 5 checkout-app 2>&1;;
  *) sed -n '2,7p' "$0"; exit 1;;
esac
