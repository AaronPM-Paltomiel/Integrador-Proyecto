#!/usr/bin/env bash
# Utilidades comunes para automatizacion D'Monster (Bloque Academico 2)

set -u

export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

REPO_DIR="${DM_REPO_DIR:-/mnt/e/OneDrive/Escritorio/Taller de Programacion Web}"
BACKUP_DIR="${DM_BACKUP_DIR:-/mnt/e/Desarrollo/backups/dmonster_automaticos}"
LOG_DIR="${DM_LOG_DIR:-/mnt/e/Desarrollo/logs/dmonster_automatizacion}"
DB_CONTAINER="${DM_DB_CONTAINER:-supabase_db_dmonster-local}"
RETENCION_MINIMA="${DM_RETENCION_BACKUPS:-7}"

mkdir -p "$BACKUP_DIR" "$LOG_DIR"

now_iso() {
    date -u +"%Y-%m-%dT%H:%M:%SZ"
}

now_ms() {
    date +%s%3N 2>/dev/null || echo $(( $(date +%s) * 1000 ))
}

json_escape() {
    local s="${1:-}"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/ }"
    s="${s//$'\r'/ }"
    s="${s//$'\t'/ }"
    printf '%s' "$s"
}

log_json() {
    local nivel="$1"
    local script_name="$2"
    local evento="$3"
    local resultado="$4"
    local duracion_ms="${5:-0}"
    local detalle="${6:-}"
    local log_file="$LOG_DIR/${script_name%.sh}.jsonl"
    local ts
    ts="$(now_iso)"

    local line
    line="$(printf '{"timestamp":"%s","nivel":"%s","script":"%s","evento":"%s","resultado":"%s","duracion_ms":%s,"detalle":"%s"}' \
        "$ts" \
        "$(json_escape "$nivel")" \
        "$(json_escape "$script_name")" \
        "$(json_escape "$evento")" \
        "$(json_escape "$resultado")" \
        "$duracion_ms" \
        "$(json_escape "$detalle")")"

    printf '%s\n' "$line" >> "$log_file"
    printf '%s\n' "$line"
}

acquire_lock() {
    local lock_name="$1"
    local lock_file="/tmp/dmonster_${lock_name}.lock"
    exec 9>"$lock_file"
    if ! flock -n 9; then
        return 1
    fi
    return 0
}
