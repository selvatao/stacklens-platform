#!/usr/bin/env bash
# Breaks the clinic check-in demo.
#   ./break.sh db       stop billing-db                  → billing-service: "Database connection failed"  (heal: restart billing-db)
#   ./break.sh jam      jam billing-service's workers    → billing-service: "Worker pool exhausted"       (heal: restart billing-service)
#   ./break.sh outage   db, then jam 20 s later: the cascade the demo script follows → one incident
#   ./break.sh payer    toggle a slow insurance payer    → checkin-api: "insurance-verification timed out" (no restart fixes it)
#   ./break.sh reset    undo all of them by hand
#   ./break.sh status   show the containers and the last check-in lines
set -euo pipefail
case "${1:-}" in
  db)     docker stop billing-db >/dev/null && echo "billing-db stopped";;
  jam)    docker kill -s USR2 billing-service >/dev/null && echo "billing-service worker pool jammed";;
  outage)
    docker stop billing-db >/dev/null && echo "billing-db stopped; jamming billing-service's workers in 20 s…"
    sleep 20
    docker kill -s USR2 billing-service >/dev/null && echo "billing-service worker pool jammed: watch Incidents";;
  payer)  docker kill -s USR2 insurance-verification >/dev/null && echo "insurance payer speed toggled (run again to undo)";;
  reset)
    docker start billing-db >/dev/null
    docker restart billing-service insurance-verification >/dev/null
    echo "Reset: billing-db running, billing-service and insurance-verification restarted";;
  status)
    docker ps -a --filter label=com.docker.compose.project=stacklens-clinic --format '{{.Names}}\t{{.Status}}'
    echo; docker logs --tail 4 front-desk 2>&1;;
  *) sed -n '2,8p' "$0"; exit 1;;
esac
