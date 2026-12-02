#!/usr/bin/env bash
# Auditoria de integridad de solo lectura en PostgreSQL local

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/_common.sh"

SCRIPT_NAME="auditoria-integridad.sh"
START_MS="$(now_ms)"

if ! acquire_lock "heavy_ops"; then
    log_json "WARN" "$SCRIPT_NAME" "auditoria_lock" "bloqueado" "0" "Otra tarea pesada en ejecucion (flock)"
    exit 75
fi

SQL_AUDIT="
SELECT
    (SELECT COUNT(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') || '|' ||
    (SELECT valor_booleano FROM public.configuracion_operativa WHERE clave='bloquear_venta_directa_mesas') || '|' ||
    (SELECT COUNT(*) FROM public.ventas v WHERE v.total IS DISTINCT FROM COALESCE((SELECT SUM(dv.subtotal) FROM public.detalle_ventas dv WHERE dv.venta_id=v.id),0)) || '|' ||
    (SELECT COUNT(*) FROM public.detalle_ventas dv WHERE dv.subtotal IS DISTINCT FROM ROUND(dv.precio_unitario * dv.cantidad, 2)) || '|' ||
    (SELECT COUNT(*) FROM (SELECT clave_idempotencia FROM public.ventas WHERE clave_idempotencia IS NOT NULL GROUP BY clave_idempotencia HAVING COUNT(*) > 1) d1) || '|' ||
    (SELECT COUNT(*) FROM (SELECT comanda_origen FROM public.ventas WHERE comanda_origen IS NOT NULL GROUP BY comanda_origen HAVING COUNT(*) > 1) d2) || '|' ||
    (SELECT COUNT(*) FROM public.comanda_operaciones_idempotentes WHERE estado_operacion = 'en_progreso') || '|' ||
    (SELECT COUNT(*) FROM public.ventas);
"

RAW_RES="$(docker exec "$DB_CONTAINER" psql -U postgres -d postgres -t -A -c "$SQL_AUDIT" 2>/dev/null || echo "")"
if [ -z "$RAW_RES" ]; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "auditoria_sql" "error_tecnico" "$((END_MS - START_MS))" "No se pudo consultar PostgreSQL"
    exit 30
fi

IFS='|' read -r FN_CNT FLAG_TRUE DESF_V DESF_D DUP_KEY DUP_CMD EN_PROG VENTAS_CNT <<< "$RAW_RES"
END_MS="$(now_ms)"
DUR="$((END_MS - START_MS))"

ANOMALIAS=$((DESF_V + DESF_D + DUP_KEY + DUP_CMD + EN_PROG))
if [ "$FN_CNT" != "44" ] || { [ "$FLAG_TRUE" != "t" ] && [ "$FLAG_TRUE" != "true" ]; } || [ "$ANOMALIAS" -gt 0 ]; then
    log_json "ERROR" "$SCRIPT_NAME" "auditoria_integridad" "anomalia_detectada" "$DUR" "fn=$FN_CNT flag=$FLAG_TRUE desfV=$DESF_V desfD=$DESF_D dupKey=$DUP_KEY dupCmd=$DUP_CMD enProg=$EN_PROG ventas=$VENTAS_CNT"
    exit 31
fi

log_json "INFO" "$SCRIPT_NAME" "auditoria_integridad" "exito" "$DUR" "fn=$FN_CNT flag=$FLAG_TRUE desfases=0 duplicados=0 en_progreso=0 ventas=$VENTAS_CNT"
exit 0
