#!/usr/bin/env bash
# Verifica existencia, tamano, SHA-256 y estructura TOC (pg_restore --list) de un respaldo

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/_common.sh"

SCRIPT_NAME="verificar-backup.sh"
START_MS="$(now_ms)"
TARGET_DUMP="${1:-}"

if [ -z "$TARGET_DUMP" ]; then
    TARGET_DUMP="$(ls -1t "$BACKUP_DIR"/dmonster_auto_*.dump 2>/dev/null | head -n 1 || true)"
fi

if [ -z "$TARGET_DUMP" ] || [ ! -f "$TARGET_DUMP" ]; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "verificar_existencia" "error_tecnico" "$((END_MS - START_MS))" "Archivo de respaldo no encontrado"
    exit 10
fi

BYTES="$(stat -c%s "$TARGET_DUMP")"
if [ "$BYTES" -le 0 ]; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "verificar_tamano" "error_tecnico" "$((END_MS - START_MS))" "Archivo vacio: $(basename "$TARGET_DUMP")"
    exit 11
fi

SHA_FILE="${TARGET_DUMP}.sha256"
if [ ! -f "$SHA_FILE" ]; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "verificar_sha256" "error_tecnico" "$((END_MS - START_MS))" "Falta manifiesto .sha256 para $(basename "$TARGET_DUMP")"
    exit 12
fi

if ! (cd "$(dirname "$TARGET_DUMP")" && sha256sum -c "$(basename "$SHA_FILE")" >/dev/null 2>&1); then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "verificar_sha256" "error_tecnico" "$((END_MS - START_MS))" "Checksum SHA-256 invalido para $(basename "$TARGET_DUMP")"
    exit 13
fi

TOC_LINES="$(docker exec -i "$DB_CONTAINER" pg_restore --list < "$TARGET_DUMP" 2>/dev/null | wc -l || echo 0)"
if [ "$TOC_LINES" -lt 10 ]; then
    END_MS="$(now_ms)"
    log_json "ERROR" "$SCRIPT_NAME" "verificar_estructura" "error_tecnico" "$((END_MS - START_MS))" "pg_restore --list invalido (toc_lines=$TOC_LINES)"
    exit 14
fi

END_MS="$(now_ms)"
log_json "INFO" "$SCRIPT_NAME" "verificar_backup" "exito" "$((END_MS - START_MS))" "file=$(basename "$TARGET_DUMP") bytes=$BYTES toc_lines=$TOC_LINES sha256_ok=true"
exit 0
