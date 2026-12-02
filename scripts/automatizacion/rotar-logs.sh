#!/usr/bin/env bash
# Rotacion y retencion segura de logs operativos fuera del repositorio

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/_common.sh"

SCRIPT_NAME="rotar-logs.sh"
START_MS="$(now_ms)"
MAX_BYTES="${DM_LOG_MAX_BYTES:-524288}"
KEEP_ROTATED="${DM_LOG_KEEP_ROTATED:-5}"

if ! acquire_lock "log_rotate"; then
    log_json "WARN" "$SCRIPT_NAME" "rotacion_lock" "bloqueado" "0" "Rotacion previa en ejecucion"
    exit 75
fi

ROTADOS=0
DEPURADOS=0
STAMP="$(date +%Y%m%d_%H%M%S)"

for f in "$LOG_DIR"/*.jsonl; do
    [ -f "$f" ] || continue
    SZ="$(stat -c%s "$f")"
    if [ "$SZ" -gt "$MAX_BYTES" ]; then
        cp "$f" "${f}.${STAMP}.bak"
        : > "$f"
        gzip -f "${f}.${STAMP}.bak" 2>/dev/null || true
        ROTADOS=$((ROTADOS + 1))
    fi
done

mapfile -t OLDS < <(ls -1t "$LOG_DIR"/*.jsonl.*.bak* 2>/dev/null || true)
if [ "${#OLDS[@]}" -gt "$KEEP_ROTATED" ]; then
    for ((i=KEEP_ROTATED; i<${#OLDS[@]}; i++)); do
        rm -f "${OLDS[$i]}"
        DEPURADOS=$((DEPURADOS + 1))
    done
fi

END_MS="$(now_ms)"
log_json "INFO" "$SCRIPT_NAME" "rotar_logs" "exito" "$((END_MS - START_MS))" "max_bytes=$MAX_BYTES rotados=$ROTADOS depurados=$DEPURADOS"
exit 0
