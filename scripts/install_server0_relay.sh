#!/usr/bin/env bash
# Install HK SDR Hub Central Relay Server on server0 (no RTL-SDR hardware needed on server0)
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run with sudo: sudo $0"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "${SCRIPT_DIR}/.." && pwd)"
RUN_USER="${SUDO_USER:-albert}"

echo "==> [1/3] Installing hk-sdr-relay systemd service (127.0.0.1:8090)..."
cat > /etc/systemd/system/hk-sdr-relay.service << EOF
[Unit]
Description=HK SDR Hub Central Relay Server (sdr.alberttalkstech.com)
After=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${REPO}
ExecStart=${REPO}/.venv/bin/uvicorn backend.relay_server:app --host 127.0.0.1 --port 8090
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
EOF

systemctl disable --now hk-sdr-hub 2>/dev/null || true
systemctl daemon-reload
systemctl enable --now hk-sdr-relay
systemctl restart hk-sdr-relay

echo "==> [2/3] Pointing sdr.alberttalkstech.com Apache vhosts to local relay 127.0.0.1:8090..."
for f in /etc/apache2/sites-available/sdr-hk-hub.conf /etc/apache2/sites-available/sdr-hk-hub-le-ssl.conf; do
  if [[ -f "$f" ]]; then
    sed -i -E "s|(http|ws)://[0-9a-zA-Z._-]+:[0-9]+|\1://127.0.0.1:8090|g" "$f"
  fi
done

apachectl configtest
systemctl reload apache2

echo "==> [3/3] Verifying relay server..."
sleep 1
curl -fsS http://127.0.0.1:8090/api/status
echo ""
echo "DONE! Central Relay Hub is live at https://sdr.alberttalkstech.com"
