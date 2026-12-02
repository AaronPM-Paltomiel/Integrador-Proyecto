#!/usr/bin/env bash
# Prueba de restauracion real en una base de datos temporal aislada, comparacion de datos y limpieza exclusiva

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/_common.sh"

SCRIPT_NAME="restore-test.sh"
START_MS="$(now_ms)"
TARGET_DUMP="${1:-}"

if ! acquire_lock "heavy_ops"; then
    log_json "WARN" "$SCRIPT_NAME" "restore_lock" "bloqueado" "0" "Otra tarea pesada en ejecucion (flock)"
    exit 75
fi

if [ -z "$TARGET_DUMP" ]; then
    TARGET_DUMP="$(ls -1t "$BACKUP_DIR"/dmonster_auto_*.dump 2>/dev/null | head -n 1 || true)"
fi

if [ -z "$TARGET_DUMP" ] || [ ! -f "$TARGET_DUMP" ]; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "restore_preflight" "error_tecnico" "$((END_MS - START_MS))" "No existe archivo .dump para probar restauracion"
    exit 40
fi

TEMP_DB="dmonster_restore_test_$(date +%Y%m%d_%H%M%S)"
cleanup_temp_db() {
    docker exec "$DB_CONTAINER" psql -U postgres -d postgres -c "DROP DATABASE IF EXISTS \"$TEMP_DB\" WITH (FORCE);" >/dev/null 2>&1 || true
}
trap cleanup_temp_db EXIT

if ! docker exec "$DB_CONTAINER" psql -U postgres -d postgres -c "CREATE DATABASE \"$TEMP_DB\";" >/dev/null 2>&1; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "crear_bd_temporal" "error_tecnico" "$((END_MS - START_MS))" "No se pudo crear $TEMP_DB"
    exit 41
fi

# Restaurar unicamente el esquema publico y auth necesario o el dump completo capturando avisos esperados de roles sistema
docker exec -i "$DB_CONTAINER" pg_restore -U postgres -d "$TEMP_DB" --no-owner --no-privileges < "$TARGET_DUMP" >/tmp/dmonster_restore_out.log 2>/tmp/dmonster_restore_err.log || true

SQL_CMP="
SELECT
    (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE') || '|' ||
    (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') || '|' ||
    (SELECT COUNT(*) FROM public.ventas) || '|' ||
    (SELECT COALESCE(SUM(total), 0)::NUMERIC(12,2) FROM public.ventas) || '|' ||
    (SELECT COUNT(*) FROM public.productos) || '|' ||
    (SELECT COUNT(*) FROM public.mesas WHERE activa = TRUE) || '|' ||
    (SELECT COUNT(*) FROM public.ventas v WHERE v.total IS DISTINCT FROM COALESCE((SELECT SUM(dv.subtotal) FROM public.detalle_ventas dv WHERE dv.venta_id=v.id),0));
"

LIVE_CMP="$(docker exec "$DB_CONTAINER" psql -U postgres -d postgres -t -A -c "$SQL_CMP" 2>/dev/null || echo "")"
REST_CMP="$(docker exec "$DB_CONTAINER" psql -U postgres -d "$TEMP_DB" -t -A -c "$SQL_CMP" 2>/dev/null || echo "")"

cleanup_temp_db
trap - EXIT

END_MS="$(now_ms)"
DUR="$((END_MS - START_MS))"

if [ -z "$LIVE_CMP" ] || [ -z "$REST_CMP" ] || [ "$LIVE_CMP" != "$REST_CMP" ]; then
    log_json "ERROR" "$SCRIPT_NAME" "comparar_restauracion" "error_tecnico" "$DUR" "live=$LIVE_CMP restore=$REST_CMP file=$(basename "$TARGET_DUMP")"
    exit 42
fi

log_json "INFO" "$SCRIPT_NAME" "restore_test" "exito" "$DUR" "file=$(basename "$TARGET_DUMP") temp_db_cleaned=$TEMP_DB paridad=$REST_CMP"
exit 0
