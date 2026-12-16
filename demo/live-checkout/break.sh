#!/usr/bin/env bash
# Breaks the live-checkout demo. Each break has a real fix that auto-heal can run.
#   ./break.sh disk    fill checkout-app's /tmp/cache    → "No space left on device"   (heal: empty /tmp/cache)
#   ./break.sh db      stop the orders-db container      → "Database connection failed" (heal: restart orders-db)
#   ./break.sh stuck   jam checkout-app's worker pool    → "Worker pool exhausted"      (heal: restart checkout-app)
#   ./break.sh incident  db, then stuck 20 s later: two errors close together → one incident, db listed first
#   ./break.sh reset   undo all of them by hand
#   ./break.sh status  show the containers and checkout-app's last lines
set -euo pipefail
case "${1:-}" in
  disk)   docker exec checkout-app sh -c 'head -c 1048576 /dev/zero > /tmp/cache/fill.bin' && echo "Disk full: /tmp/cache filled";;
  db)     docker stop orders-db >/dev/null && echo "orders-db stopped";;
  stuck)  docker kill -s USR2 checkout-app >/dev/null && echo "checkout-app worker pool jammed";;
  incident)
    # A cascade: the database goes away, then checkout requests pile up and the worker pool jams.
    # Two different serious errors within 5 minutes are grouped into one incident.
    docker stop orders-db >/dev/null && echo "orders-db stopped; jamming checkout-app's worker pool in 20 s…"
    sleep 20
    docker kill -s USR2 checkout-app >/dev/null && echo "checkout-app worker pool jammed: watch Incidents";;
  reset)
    docker start orders-db >/dev/null
    docker exec checkout-app sh -c 'rm -f /tmp/cache/*' || true
    docker restart checkout-app >/dev/null
    echo "Reset: cache emptied, orders-db running, checkout-app restarted";;
  status)
    docker ps -a --filter label=com.docker.compose.project=stacklens-demo --format '{{.Names}}\t{{.Status}}'
    echo; docker logs --tail 5 checkout-app 2>&1;;
  *) sed -n '2,8p' "$0"; exit 1;;
esac
