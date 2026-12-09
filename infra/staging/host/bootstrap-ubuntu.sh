#!/usr/bin/env bash
# P07 staging host bootstrap — Ubuntu 24.04 LTS, root.
#
# Idempotent: safe to re-run. Never prints secret values.
# Creates the host prerequisites for infra/staging/compose.yaml:
#   * 4 GiB swap (build-time OOM protection on a 4 GiB VPS)
#   * Docker Engine + compose plugin (official repository)
#   * Caddy (Ubuntu archive) as the ONLY process bound to 80/443
#   * ufw: inbound 22/80/443 only
#   * state directories for the cloud witness and the report store
#   * Russian Trusted Root/Sub CA for platform-api2.max.ru (НУЦ Минцифры РФ)
#
# What it deliberately does NOT do: create database roles, apply migrations,
# issue launch proofs, or place any secret. Those are operator steps 0B/0C.
set -euo pipefail

readonly STAGING_DIR=/srv/fixlevelup
readonly SECRETS_DIR=/etc/fixlevelup/secrets
readonly CERTS_DIR=/etc/fixlevelup/certs
readonly WITNESS_DIR=/var/lib/fixlevelup/cloud-witness
readonly SWAP_FILE=/swapfile
readonly SWAP_SIZE_MB=4096

log() { printf '[staging] %s\n' "$*"; }
die() { printf '[staging] ERROR: %s\n' "$*" >&2; exit 1; }

[[ ${EUID} -eq 0 ]] || die "run as root (sudo)"
[[ -r /etc/os-release ]] || die "missing /etc/os-release"
# shellcheck disable=SC1091
. /etc/os-release
[[ ${ID} == ubuntu ]] || die "expected Ubuntu, found ${ID:-unknown}"
[[ ${VERSION_ID} == 24.04 ]] || die "expected Ubuntu 24.04, found ${VERSION_ID:-unknown} (26.04 is not the CI baseline)"

log "1/8 swap"
if swapon --show=NAME --noheadings | grep -qx "${SWAP_FILE}"; then
  log "    swap already active"
else
  if [[ ! -f ${SWAP_FILE} ]]; then
    # fallocate is refused on some filesystems; dd is the portable fallback.
    fallocate -l "${SWAP_SIZE_MB}M" "${SWAP_FILE}" 2>/dev/null \
      || dd if=/dev/zero of="${SWAP_FILE}" bs=1M count="${SWAP_SIZE_MB}" status=none
    chmod 600 "${SWAP_FILE}"
    mkswap "${SWAP_FILE}" >/dev/null
  fi
  swapon "${SWAP_FILE}"
  grep -q "^${SWAP_FILE} " /etc/fstab || printf '%s none swap sw 0 0\n' "${SWAP_FILE}" >> /etc/fstab
  log "    swap ${SWAP_SIZE_MB} MiB enabled"
fi
[[ $(sysctl -n vm.swappiness) == 10 ]] || printf 'vm.swappiness=10\n' > /etc/sysctl.d/99-fixlevelup.conf

log "2/8 base packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  ca-certificates curl gnupg jq openssl ufw debian-keyring debian-archive-keyring apt-transport-https

log "3/8 docker engine (official repository)"
if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  log "    docker + compose plugin already installed"
else
  install -m 0755 -d /etc/apt/keyrings
  if [[ ! -f /etc/apt/keyrings/docker.asc ]]; then
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
  fi
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu %s stable\n' \
    "$(dpkg --print-architecture)" "${VERSION_CODENAME}" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker >/dev/null

log "4/8 caddy (TLS termination on the host)"
# The Ubuntu archive ships Caddy 2.6.2 (2022). It is too old for the ACME and
# TLS behaviour this staging host depends on, so the OFFICIAL repository is
# used instead — the same channel the Caddy project maintains.
if command -v caddy >/dev/null 2>&1 && caddy version | grep -qE '^v2\.(1[0-9]|[3-9])\.'; then
  log "    caddy already installed: $(caddy version | head -n1)"
else
  if [[ ! -s /usr/share/keyrings/caddy-stable-archive-keyring.gpg ]]; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  fi
  if [[ ! -s /etc/apt/sources.list.d/caddy-stable.list ]]; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      > /etc/apt/sources.list.d/caddy-stable.list
    chmod o+r /etc/apt/sources.list.d/caddy-stable.list
  fi
  apt-get update -qq
  apt-get install -y -qq --allow-downgrades caddy
fi
# The site config is copied by step 0A-3, not by this script: bootstrap must not
# start Caddy against an empty/placeholder configuration.
systemctl enable caddy >/dev/null 2>&1 || true

log "5/8 firewall"
ufw --force default deny incoming >/dev/null
ufw --force default allow outgoing >/dev/null
ufw allow 22/tcp   >/dev/null
ufw allow 80/tcp   >/dev/null
ufw allow 443/tcp  >/dev/null
ufw --force enable >/dev/null
log "    inbound: 22, 80, 443"

log "6/8 directories"
install -d -m 0755 "${STAGING_DIR}" "${STAGING_DIR}/miniapp" "${STAGING_DIR}/reports"
install -d -m 0700 "${SECRETS_DIR}"
install -d -m 0755 "${CERTS_DIR}"
for sub in revocation client-files pending floor; do
  install -d -m 0700 "${WITNESS_DIR}/${sub}"
done
# Caddy runs as the unprivileged `caddy` user (User=caddy in its unit) and writes
# its access logs here. A root-owned log file left behind by an earlier run makes
# every later start fail with `open ...: permission denied`, so the directory and
# its contents are owned by that user explicitly.
install -d -o caddy -g caddy -m 0750 /var/log/caddy
chown -R caddy:caddy /var/log/caddy

log "7/8 Russian Trusted CA (НУЦ Минцифры РФ)"
# MAX Bot API serves platform-api2.max.ru from the Russian Trusted PKI, which
# Node.js does not ship. Without this the LIVE TLS probe fails with
# RUSSIAN_TRUSTED_CA_MISSING (apps/api/src/channels/live/tls-trust.ts).
readonly CA_ROOT_URL=https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt
readonly CA_SUB_URL=https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt
readonly CA_ROOT=/usr/local/share/ca-certificates/russian_trusted_root_ca.crt
readonly CA_SUB=/usr/local/share/ca-certificates/russian_trusted_sub_ca.crt

fetch_ca() {
  local url=$1 dest=$2
  if [[ -s ${dest} ]]; then log "    $(basename "${dest}") present"; return 0; fi
  if ! curl -fsSL --max-time 30 "${url}" -o "${dest}"; then
    log "    DOWNLOAD FAILED: ${url}"
    log "    place the PEM at ${dest} manually (source: https://www.gosuslugi.ru/crt) and re-run"
    return 1
  fi
  log "    $(basename "${dest}") downloaded"
}
fetch_ca "${CA_ROOT_URL}" "${CA_ROOT}" || true
fetch_ca "${CA_SUB_URL}"  "${CA_SUB}"  || true

if [[ -s ${CA_ROOT} && -s ${CA_SUB} ]]; then
  update-ca-certificates >/dev/null
  # A single PEM bundle for NODE_EXTRA_CA_CERTS: Node reads every certificate
  # in the file, so root + sub CA together is exactly what the probe expects.
  #
  # Two details matter and both were observed to break Node's parser:
  #   * the upstream files use CRLF, which OpenSSL reports as
  #     `bad end line` when the bundle is loaded through NODE_EXTRA_CA_CERTS;
  #   * the last certificate must be followed by a newline, otherwise the
  #     closing `-----END CERTIFICATE-----` has no line terminator at EOF.
  # `sed 's/\r$//'` plus an explicit trailing newline fixes both.
  : > "${CERTS_DIR}/russian-trusted.pem"
  for pem in "${CA_ROOT}" "${CA_SUB}"; do
    sed 's/\r$//' "${pem}" >> "${CERTS_DIR}/russian-trusted.pem"
    printf '\n' >> "${CERTS_DIR}/russian-trusted.pem"
  done
  chmod 0644 "${CERTS_DIR}/russian-trusted.pem"
  log "    bundle: ${CERTS_DIR}/russian-trusted.pem ($(grep -c 'BEGIN CERTIFICATE' "${CERTS_DIR}/russian-trusted.pem") certificates, LF, trailing newline)"
  log "    VERIFY these fingerprints against https://www.gosuslugi.ru/crt before the live run:"
  openssl x509 -in "${CA_ROOT}" -noout -subject -fingerprint -sha256 | sed 's/^/      root /'
  openssl x509 -in "${CA_SUB}"  -noout -subject -fingerprint -sha256 | sed 's/^/      sub  /'
else
  log "    WARNING: Russian Trusted CA incomplete — LIVE channel probes will fail closed"
fi

log "8/8 summary"
{
  printf 'docker   %s\n' "$(docker --version)"
  printf 'compose  %s\n' "$(docker compose version --short)"
  printf 'caddy    %s\n' "$(caddy version | head -n1)"
  printf 'swap     %s\n' "$(swapon --show=NAME,SIZE --noheadings | tr '\n' ' ')"
  printf 'disk     %s\n' "$(df -h / | awk 'NR==2{print $4" free of "$2}')"
  printf 'memory   %s\n' "$(free -h | awk 'NR==2{print $2}')"
} | sed 's/^/    /'

log "done. Next: infra/staging/README.md step 0A-2 (DNS), then 0B (database)."
