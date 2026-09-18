#!/usr/bin/env bash
# Envia o SnapADS para a VPS: página, script do Google Ads, fila e vhost.
# Uso: ./deploy/enviar.sh [root@host] [porta]
set -euo pipefail

DESTINO="${1:-root@108.174.151.220}"
PORTA="${2:-22022}"
RAIZ="/var/www/snapads"
AQUI="$(cd "$(dirname "$0")/.." && pwd)"
SSH=(ssh -p "$PORTA" "$DESTINO")

echo "→ enviando arquivos para $DESTINO"
"${SSH[@]}" 'mkdir -p /opt/snapads /etc/snapads'
rsync -az -e "ssh -p $PORTA" "$AQUI/index.html" "$AQUI/google-ads/snapads-google-ads.js" "$DESTINO:$RAIZ/"
rsync -az -e "ssh -p $PORTA" "$AQUI/server/fila.mjs" "$DESTINO:/opt/snapads/fila.mjs"
rsync -az -e "ssh -p $PORTA" "$AQUI/deploy/snapads-fila.service" "$DESTINO:/etc/systemd/system/snapads-fila.service"
rsync -az -e "ssh -p $PORTA" "$AQUI/deploy/nginx-snapads.conf" "$DESTINO:/etc/nginx/sites-available/snapads"

"${SSH[@]}" bash -s <<'REMOTO'
set -euo pipefail
# a chave é gerada uma vez e nunca sai do servidor pelo deploy
if [ ! -s /etc/snapads/fila.env ]; then
  umask 077
  echo "SNAPADS_KEY=$(openssl rand -hex 24)" > /etc/snapads/fila.env
  echo "→ chave nova gerada em /etc/snapads/fila.env"
fi
chmod 600 /etc/snapads/fila.env
chmod 644 /opt/snapads/fila.mjs
chown -R www-data:www-data /var/www/snapads
systemctl daemon-reload
systemctl enable --quiet snapads-fila
systemctl restart snapads-fila
sleep 1
systemctl is-active --quiet snapads-fila || { journalctl -u snapads-fila -n 20 --no-pager; exit 1; }
nginx -t && systemctl reload nginx
REMOTO
echo "✓ publicado em https://snapads.108-174-151-220.sslip.io"
echo "  chave da fila: ssh -p $PORTA $DESTINO cat /etc/snapads/fila.env"
