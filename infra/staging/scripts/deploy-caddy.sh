#!/usr/bin/env bash
# P07 staging — deploy the Caddyfile safely.
#
# THE FOOTGUN THIS SCRIPT EXISTS FOR
# `caddy validate` runs as root when invoked by an operator, and Caddy 2.11
# OPENS the configured log writers during validation. Any log file that does not
# exist yet is therefore created root-owned, and the service — which runs as the
# unprivileged `caddy` user — then fails at startup with:
#     open /var/log/caddy/<site>.access.log: permission denied
# Validating, chowning and only then reloading removes that failure mode.
#
# Usage (on the host, as root):
#   bash infra/staging/scripts/deploy-caddy.sh
set -euo pipefail

readonly SRC=${1:-/srv/fixlevelup/src/infra/staging/host/Caddyfile}
readonly DEST=/etc/caddy/Caddyfile
readonly LOG_DIR=/var/log/caddy

[[ -r ${SRC} ]] || { echo "missing ${SRC}" >&2; exit 1; }

install -m 0644 "${SRC}" "${DEST}"
caddy fmt --overwrite "${DEST}" >/dev/null

# Environment the Caddyfile interpolates; kept out of the file itself.
export ACME_EMAIL=${ACME_EMAIL:-vsioffo@gmail.com}
export API_PORT=${API_PORT:-3001}
export WEB_PORT=${WEB_PORT:-3000}

if ! caddy validate --config "${DEST}" --adapter caddyfile >/dev/null 2>&1; then
  echo "Caddyfile is INVALID — not reloading" >&2
  caddy validate --config "${DEST}" --adapter caddyfile 2>&1 | tail -20 >&2
  exit 1
fi

# Validation may have created root-owned log files; hand the whole directory back.
install -d -o caddy -g caddy -m 0750 "${LOG_DIR}"
chown -R caddy:caddy "${LOG_DIR}"

if systemctl is-active --quiet caddy; then
  systemctl reload caddy || systemctl restart caddy
else
  systemctl restart caddy
fi
sleep 3
systemctl is-active caddy
echo "caddy deployed; log ownership: $(stat -c '%U:%G %a' "${LOG_DIR}")"
