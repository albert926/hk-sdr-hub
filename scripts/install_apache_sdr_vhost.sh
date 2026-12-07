#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: sudo $0 <your-domain> [backend-host:port]"
  echo "Examples:"
  echo "  Local backend on same server:  sudo $0 alberttalkstech.com"
  echo "  Remote Mac backend over LAN:   sudo $0 alberttalkstech.com 192.168.1.83:8080"
  exit 1
fi

DOMAIN="$1"
BACKEND="${2:-127.0.0.1:8080}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATE="${REPO_DIR}/deploy/sdr-subdomain-vhost.conf"

if [[ "${EUID}" -ne 0 ]]; then
  echo "Run with sudo: sudo $0 ${DOMAIN} ${BACKEND}"
  exit 1
fi

render_vhost() {
  sed -e "s|__DOMAIN__|${DOMAIN}|g" -e "s|__BACKEND__|${BACKEND}|g" "${TEMPLATE}"
}

OS="$(uname -s)"
if [[ "${OS}" == "Darwin" ]]; then
  VHOST_DST="/etc/apache2/other/sdr-hk-hub.conf"
  HTTPD_CONF="/etc/apache2/httpd.conf"

  echo "==> Enabling required Apache proxy/rewrite modules in ${HTTPD_CONF} (backup made)..."
  cp "${HTTPD_CONF}" "${HTTPD_CONF}.bak.hksdr.$(date +%Y%m%d-%H%M%S)"
  for mod in mod_proxy.so mod_proxy_http.so mod_proxy_wstunnel.so mod_rewrite.so; do
    sed -i '' -E "s|^#LoadModule ([a-zA-Z0-9_]+ libexec/apache2/${mod})|LoadModule \1|" "${HTTPD_CONF}"
  done

  echo "==> Writing ${VHOST_DST} for sdr.${DOMAIN} -> ${BACKEND} ..."
  render_vhost > "${VHOST_DST}"
  chmod 644 "${VHOST_DST}"

  echo "==> Testing Apache config..."
  apachectl configtest
  echo "==> Reloading existing Apache gracefully..."
  apachectl graceful
else
  VHOST_DST="/etc/apache2/sites-available/sdr-hk-hub.conf"
  echo "==> Enabling Apache modules (proxy, proxy_http, proxy_wstunnel, rewrite)..."
  a2enmod proxy proxy_http proxy_wstunnel rewrite

  echo "==> Writing ${VHOST_DST} for sdr.${DOMAIN} -> ${BACKEND} ..."
  render_vhost > "${VHOST_DST}"
  chmod 644 "${VHOST_DST}"
  a2ensite sdr-hk-hub.conf

  echo "==> Testing Apache config..."
  apachectl configtest
  echo "==> Reloading Apache gracefully..."
  systemctl reload apache2 || apachectl graceful
fi

echo "Done! HK SDR Hub is configured at: http://sdr.${DOMAIN} -> ${BACKEND}"
