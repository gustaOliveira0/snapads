#!/usr/bin/env bash
# Envia o SnapADS para a VPS e recarrega o nginx.
# Uso: ./deploy/enviar.sh [root@host] [porta]
set -euo pipefail

DESTINO="${1:-root@108.174.151.220}"
PORTA="${2:-22022}"
RAIZ="/var/www/snapads"
AQUI="$(cd "$(dirname "$0")/.." && pwd)"

echo "→ enviando index.html para $DESTINO:$RAIZ"
rsync -az -e "ssh -p $PORTA" "$AQUI/index.html" "$DESTINO:$RAIZ/index.html"
ssh -p "$PORTA" "$DESTINO" 'chown -R www-data:www-data /var/www/snapads && nginx -t && systemctl reload nginx'
echo "✓ publicado em https://snapads.108-174-151-220.sslip.io"
