#!/usr/bin/env bash
# Instala o actualiza el bloque DMONSTER_AUTO en el crontab del usuario actual preservando entradas previas

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRON_SRC="${1:-$SCRIPT_DIR/crontab.dmonster}"

if [ ! -f "$CRON_SRC" ]; then
    echo "No existe archivo cron: $CRON_SRC" >&2
    exit 1
fi

TMP_CRON="$(mktemp)"
crontab -l 2>/dev/null | awk '
    /^# BEGIN DMONSTER_AUTO$/ { skip=1; next }
    /^# END DMONSTER_AUTO$/ { skip=0; next }
    !skip { print }
' > "$TMP_CRON" || true

{
    echo "# BEGIN DMONSTER_AUTO"
    cat "$CRON_SRC"
    echo "# END DMONSTER_AUTO"
} >> "$TMP_CRON"

crontab "$TMP_CRON"
rm -f "$TMP_CRON"
echo "Crontab actualizado correctamente:"
crontab -l
