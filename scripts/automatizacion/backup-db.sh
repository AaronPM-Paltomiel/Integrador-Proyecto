#!/usr/bin/env bash
# Genera respaldo PostgreSQL local en formato custom (.dump) + SHA-256 + retencion segura

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/_common.sh"

SCRIPT_NAME="backup-db.sh"
START_MS="$(now_ms)"
VERIFY_AFTER="${1:-}"

if ! acquire_lock "heavy_ops"; then
    log_json "WARN" "$SCRIPT_NAME" "backup_lock" "bloqueado" "0" "Otra tarea pesada en ejecucion (flock)"
    exit 75
fi

if ! docker ps --format '{{.Names}}' | grep -qx "$DB_CONTAINER"; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "backup_preflight" "error_tecnico" "$((END_MS - START_MS))" "Contenedor $DB_CONTAINER no esta activo"
    exit 1
fi

STAMP="$(date +%Y%m%d_%H%M%S)"
DUMP_FILE="$BACKUP_DIR/dmonster_auto_${STAMP}.dump"
SHA_FILE="${DUMP_FILE}.sha256"

if ! docker exec "$DB_CONTAINER" pg_dump -U postgres -d postgres -Fc -Z 6 > "$DUMP_FILE" 2>/tmp/dmonster_pgdump_err.log; then
    rm -f "$DUMP_FILE"
    END_MS="$(now_ms)"
    ERR_MSG="$(head -c 160 /tmp/dmonster_pgdump_err.log 2>/dev/null || echo 'pg_dump fallo')"
    log_json "ERROR" "$SCRIPT_NAME" "generar_dump" "error_tecnico" "$((END_MS - START_MS))" "$ERR_MSG"
    exit 2
fi

if [ ! -s "$DUMP_FILE" ]; then
    rm -f "$DUMP_FILE"
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "generar_dump" "error_tecnico" "$((END_MS - START_MS))" "Dump generado vacio (0 bytes)"
    exit 3
fi

(cd "$BACKUP_DIR" && sha256sum "$(basename "$DUMP_FILE")" > "$(basename "$SHA_FILE")")
BYTES="$(stat -c%s "$DUMP_FILE")"
END_MS="$(now_ms)"
log_json "INFO" "$SCRIPT_NAME" "generar_dump" "exito" "$((END_MS - START_MS))" "file=$(basename "$DUMP_FILE") bytes=$BYTES"

if [ "$VERIFY_AFTER" = "--verify" ]; then
    if ! "$SCRIPT_DIR/verificar-backup.sh" "$DUMP_FILE"; then
        log_json "ERROR" "$SCRIPT_NAME" "verificar_post_backup" "error_tecnico" "0" "Fallo verificacion de $(basename "$DUMP_FILE"); retencion omitida"
        exit 4
    fi
fi

# Retencion segura: conservar los N respaldos automaticos mas recientes (minimo 7 y nunca eliminar el ultimo)
KEEP="${RETENCION_MINIMA:-7}"
if [ "$KEEP" -lt 1 ]; then
    KEEP=7
fi

mapfile -t DUMPS < <(ls -1t "$BACKUP_DIR"/dmonster_auto_*.dump 2>/dev/null || true)
TOTAL_DUMPS="${#DUMPS[@]}"
REMOVED=0
if [ "$TOTAL_DUMPS" -gt "$KEEP" ]; then
    for ((i=KEEP; i<TOTAL_DUMPS; i++)); do
        OLD_DUMP="${DUMPS[$i]}"
        # Nunca eliminar el respaldo recien creado
        if [ "$OLD_DUMP" = "$DUMP_FILE" ]; then
            continue
        fi
        rm -f "$OLD_DUMP" "${OLD_DUMP}.sha256"
        REMOVED=$((REMOVED + 1))
    done
fi

log_json "INFO" "$SCRIPT_NAME" "retencion_backups" "exito" "0" "total=$TOTAL_DUMPS conservados=$((TOTAL_DUMPS - REMOVED)) eliminados=$REMOVED"
exit 0
