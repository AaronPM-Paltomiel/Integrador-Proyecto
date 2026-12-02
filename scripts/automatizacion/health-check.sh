#!/usr/bin/env bash
# Health check local: Supabase, frontend, Uptime Kuma y servicios auxiliares

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/_common.sh"

SCRIPT_NAME="health-check.sh"
START_MS="$(now_ms)"

if ! acquire_lock "health_check"; then
    log_json "WARN" "$SCRIPT_NAME" "health_lock" "bloqueado" "0" "Health check previo aun en ejecucion"
    exit 75
fi

FALLOS=0
DETALLES=""

# 1. Contenedores clave
for c in "$DB_CONTAINER" "supabase_kong_dmonster-local" "supabase_auth_dmonster-local" "supabase_rest_dmonster-local" "dmonster-uptime-kuma" "dmonster-frontend-test" "dmonster-alert-webhook"; do
    if ! docker ps --format '{{.Names}}' | grep -qx "$c"; then
        FALLOS=$((FALLOS + 1))
        DETALLES="${DETALLES}down:${c} "
    fi
done

# 2. Endpoints HTTP locales (desde contenedor de monitoreo o localhost)
check_http() {
    local nombre="$1"
    local url="$2"
    local code
    code="$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 "$url" || echo "000")"
    if [ "$code" != "200" ]; then
        FALLOS=$((FALLOS + 1))
        DETALLES="${DETALLES}${nombre}=http_${code} "
    fi
}

check_http "frontend" "http://127.0.0.1:5500/login.html"
check_http "uptime_kuma" "http://127.0.0.1:3001/dashboard"
check_http "webhook" "http://127.0.0.1:3901/health"
check_http "supabase_auth" "http://127.0.0.1:54321/auth/v1/health"

# 3. REST con publishable key leida dinamicamente desde js/env.js (sin hardcodear)
PUB_KEY="$(grep -oE 'sb_publishable_[A-Za-z0-9_-]+' "$REPO_DIR/js/env.js" 2>/dev/null | head -n 1 || true)"
if [ -n "$PUB_KEY" ]; then
    REST_CODE="$(curl -s -o /dev/null -w "%{http_code}" --max-time 4 -H "apikey: $PUB_KEY" "http://127.0.0.1:54321/rest/v1/productos?select=id&limit=1" || echo "000")"
    if [ "$REST_CODE" != "200" ]; then
        FALLOS=$((FALLOS + 1))
        DETALLES="${DETALLES}supabase_rest=http_${REST_CODE} "
    fi
fi

# 4. PostgreSQL SELECT 1
if ! docker exec "$DB_CONTAINER" psql -U postgres -d postgres -t -A -c "SELECT 1;" >/dev/null 2>&1; then
    FALLOS=$((FALLOS + 1))
    DETALLES="${DETALLES}pg=down "
fi

END_MS="$(now_ms)"
DUR="$((END_MS - START_MS))"

if [ "$FALLOS" -gt 0 ]; then
    log_json "ERROR" "$SCRIPT_NAME" "health_check" "degradado" "$DUR" "fallos=$FALLOS $DETALLES"
    exit 20
fi

log_json "INFO" "$SCRIPT_NAME" "health_check" "exito" "$DUR" "servicios=ok pg=ok frontend=200 rest=200 auth=200 kuma=200 webhook=200"
exit 0
