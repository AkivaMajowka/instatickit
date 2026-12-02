#!/bin/sh
# Installs InstaticKit on a fresh Linux server, or upgrades an existing install.
#
#   curl -fsSL https://raw.githubusercontent.com/AkivaMajowka/instatickit/main/deploy/install.sh | sudo sh
#
# With options (after `sh -s --`):
#
#   curl -fsSL .../install.sh | sudo sh -s -- --domain instatickit.example.com --email you@example.com
#
# What it does: installs Docker if it's missing, fetches the release, writes deploy/.env with
# freshly generated secrets, opens ports 80 and 443 if a ufw firewall is on, starts InstaticKit
# and prints its address and setup code. Run it again to upgrade: it keeps deploy/.env (the
# secrets are never regenerated) and moves to the newest release.
#
# Options:
#   --domain HOST      InstaticKit's address. Default: instatickit.<server-ip>.sslip.io, which works
#                      without any DNS; add your own domain later in Settings → InstaticKit's address.
#   --email ADDRESS    Contact address for Let's Encrypt certificate notices.
#   --version X.Y.Z    The release to install. Default: the newest release.
#   --dir PATH         Where to install. Default: /opt/instatickit.
#   --source PATH      Build from an existing checkout instead of a release (development,
#                      testing, or servers the published images don't support).
#   --set KEY=VALUE    Extra deploy/.env setting for a new install (repeatable), for example
#                      --set EDGE_TLS=internal for a test server without public DNS.
#   --yes              Don't ask; take the defaults.
#
# Another server, for sites only (the dashboard shows this command with its token):
#
#   curl -fsSL .../install.sh | sudo sh -s -- --agent --url https://instatickit.example.com --token ike_...
#
#   --agent            Install only the agent, in /opt/instatickit-agent, and connect it.
#   --url URL          InstaticKit's address.
#   --token TOKEN      The one-time token from Hosting → Add a server (or Reconnect).
#   --replace          Reconnect: give an agent that is already connected a new identity.
set -eu

REPO="${INSTATICKIT_REPO:-AkivaMajowka/instatickit}"
DIR=""
DOMAIN=""
EMAIL=""
VERSION=""
SOURCE=""
EXTRA=""
ASSUME_YES=0
AGENT=0
INSTATICKIT_URL=""
TOKEN=""
REPLACE=0

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'Warning: %s\n' "$*" >&2; }
die() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

usage() {
  sed -n '2,/^set -eu/p' "$0" 2>/dev/null | sed '$d; s/^# \{0,1\}//' || say "See the comments at the top of install.sh."
}

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) DOMAIN="${2:?--domain needs a hostname}"; shift 2 ;;
    --email) EMAIL="${2:?--email needs an address}"; shift 2 ;;
    --version) VERSION="${2:?--version needs a version such as 0.1.0}"; shift 2 ;;
    --dir) DIR="${2:?--dir needs a path}"; shift 2 ;;
    --source) SOURCE="${2:?--source needs a path}"; shift 2 ;;
    --set)
      case "${2:-}" in
        [A-Z]*=*) EXTRA="${EXTRA}${2}
"; shift 2 ;;
        *) die "--set needs KEY=VALUE, for example --set EDGE_TLS=internal" ;;
      esac
      ;;
    --agent) AGENT=1; shift ;;
    --url) INSTATICKIT_URL="${2:?--url needs the address of InstaticKit}"; shift 2 ;;
    --token) TOKEN="${2:?--token needs the token from Hosting}"; shift 2 ;;
    --replace) REPLACE=1; shift ;;
    --yes | -y) ASSUME_YES=1; shift ;;
    --help | -h) usage; exit 0 ;;
    *) die "Unknown option: $1 (see --help)" ;;
  esac
done
VERSION="${VERSION#v}"
if [ "$AGENT" -eq 1 ]; then
  DIR="${DIR:-/opt/instatickit-agent}"
  [ -n "$INSTATICKIT_URL" ] || die "--agent needs --url with InstaticKit's address."
  case "$INSTATICKIT_URL" in https://* | http://*) ;; *) INSTATICKIT_URL="https://$INSTATICKIT_URL" ;; esac
  INSTATICKIT_URL="${INSTATICKIT_URL%/}"
  if [ -f /opt/instatickit/deploy/.env ] && grep -q '^INSTATICKIT_HOSTNAME=.' /opt/instatickit/deploy/.env; then
    die "InstaticKit itself runs on this server, and its agent connects by itself. --agent is for other servers."
  fi
else
  DIR="${DIR:-/opt/instatickit}"
fi

# Prompts read from the terminal, so they work when the script is piped into sh.
can_ask() { [ "$ASSUME_YES" -eq 0 ] && [ -r /dev/tty ] && [ -w /dev/tty ] && (: </dev/tty) 2>/dev/null; }
ask() {
  # ask "Question" default -> prints the answer
  if can_ask; then
    printf '%s [%s]: ' "$1" "$2" >/dev/tty
    read -r answer </dev/tty || answer=""
    printf '%s' "${answer:-$2}"
  else
    printf '%s' "$2"
  fi
}

# ---- Checks -----------------------------------------------------------------

[ "$(uname -s)" = "Linux" ] || die "InstaticKit installs on a Linux server (Ubuntu 22.04+ or Debian 12+ recommended)."
[ "$(id -u)" -eq 0 ] || die "Run this as root, for example: curl -fsSL <url> | sudo sh"

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64 | amd64) ARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 ;;
esac
if [ -z "$SOURCE" ] && [ "$ARCH" != "amd64" ]; then
  die "Published images are for x86-64 (amd64) servers; this one is $ARCH. Use --source with a checkout to build here."
fi

if [ "$AGENT" -eq 0 ] && [ -r /proc/meminfo ]; then
  mem_mb=$(awk '/^MemTotal:/ { printf "%d", $2 / 1024 }' /proc/meminfo)
  [ "$mem_mb" -ge 1800 ] || warn "This server has ${mem_mb} MB of memory. InstaticKit plus a few sites wants 2 GB or more."
fi

APT=0
command -v apt-get >/dev/null 2>&1 && APT=1
need() {
  # need command package
  command -v "$1" >/dev/null 2>&1 && return 0
  [ "$APT" -eq 1 ] || die "$1 is missing. Install it, then run this again."
  say "Installing $2…"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$2" >/dev/null
}
need curl curl
need openssl openssl

# Random secrets. Hex for the database password: it goes into a connection URL.
random_hex() { openssl rand -hex "$1"; }
random_b64() { openssl rand -base64 "$1" | tr -d '\n'; }

# ---- Docker -----------------------------------------------------------------

step "Docker"
if command -v docker >/dev/null 2>&1; then
  say "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo '(not running)') is installed."
else
  case "$(ask "Docker isn't installed. Install it now with Docker's official script (get.docker.com)?" "Y")" in
    [Nn]*) die "Install Docker (https://docs.docker.com/engine/install/), then run this again." ;;
  esac
  curl -fsSL https://get.docker.com | sh
fi
docker info >/dev/null 2>&1 || die "Docker isn't running. Start it (systemctl start docker), then run this again."
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing. Install the docker-compose-plugin package, then run this again."

# ---- The files --------------------------------------------------------------

if [ -n "$SOURCE" ]; then
  DIR="$(cd "$SOURCE" && pwd)"
  [ -f "$DIR/deploy/docker-compose.yml" ] || die "$SOURCE isn't an InstaticKit checkout (no deploy/docker-compose.yml)."
  step "Using the checkout in $DIR"
else
  need git git
  if [ -z "$VERSION" ]; then
    VERSION=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null |
      sed -n 's/.*"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' | head -n 1)
    [ -n "$VERSION" ] || die "Couldn't find the newest release of $REPO on GitHub. Pass --version, or --source to build from a checkout."
  fi
  step "InstaticKit $VERSION"
  if [ -d "$DIR/.git" ]; then
    git -C "$DIR" fetch --quiet --depth 1 origin "refs/tags/v$VERSION:refs/tags/v$VERSION" ||
      die "Release v$VERSION wasn't found in $REPO."
    git -C "$DIR" -c advice.detachedHead=false checkout --quiet "v$VERSION"
  elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
    die "$DIR already exists and isn't an InstaticKit install. Choose another place with --dir."
  else
    git -c advice.detachedHead=false clone --quiet --depth 1 --branch "v$VERSION" "https://github.com/$REPO.git" "$DIR" ||
      die "Couldn't download release v$VERSION of $REPO."
  fi
fi

ENV_FILE="$DIR/deploy/.env"
[ "$AGENT" -eq 0 ] || ENV_FILE="$DIR/deploy/agent.env"
set_env() {
  # set_env KEY VALUE: replaces the line, or appends it. Values never contain a newline.
  if grep -q "^$1=" "$ENV_FILE"; then
    tmp="$ENV_FILE.tmp.$$"
    awk -v key="$1" -v value="$2" 'index($0, key "=") == 1 { print key "=" value; next } { print }' "$ENV_FILE" >"$tmp"
    cat "$tmp" >"$ENV_FILE" && rm -f "$tmp"
  else
    printf '%s=%s\n' "$1" "$2" >>"$ENV_FILE"
  fi
}
env_value() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# ---- Settings ---------------------------------------------------------------

if [ "$AGENT" -eq 1 ]; then
  if [ -f "$ENV_FILE" ]; then FRESH=0; else FRESH=1; : >"$ENV_FILE"; chmod 600 "$ENV_FILE"; fi
  set_env INSTATICKIT_URL "$INSTATICKIT_URL"
  ip=""
elif [ -f "$ENV_FILE" ]; then
  FRESH=0
  step "Keeping the settings in $ENV_FILE"
  [ -z "$DOMAIN" ] || [ "$DOMAIN" = "$(env_value INSTATICKIT_HOSTNAME)" ] ||
    warn "--domain is ignored for an existing install. Add a domain in Settings → InstaticKit's address instead."
  [ -z "$EXTRA" ] || warn "--set only applies to a new install; change $ENV_FILE by hand instead."
else
  FRESH=1
  step "Settings"
  # This server's public IPv4 address, if it has one on an interface (not behind NAT).
  ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)
  case "$ip" in
    10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 127.* | 100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) ip="" ;;
  esac
  if [ -z "$DOMAIN" ]; then
    suggested=""
    [ -z "$ip" ] || suggested="instatickit.$(printf '%s' "$ip" | tr . -).sslip.io"
    if [ -n "$suggested" ]; then
      say "Without a domain of your own, InstaticKit can use $suggested, which points at this server."
      DOMAIN=$(ask "InstaticKit's address" "$suggested")
    elif can_ask; then
      say "This server's public address couldn't be found (it may be behind NAT)."
      DOMAIN=$(ask "InstaticKit's address (a domain whose A record points at this server)" "")
    fi
    [ -n "$DOMAIN" ] || die "Pass --domain with a domain whose A record points at this server."
  fi
  DOMAIN=$(printf '%s' "$DOMAIN" | tr '[:upper:]' '[:lower:]' | sed 's#^https\{0,1\}://##; s#/.*$##')
  printf '%s' "$DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' ||
    die "\"$DOMAIN\" isn't a hostname such as instatickit.example.com."
  [ -n "$EMAIL" ] || EMAIL=$(ask "Email for Let's Encrypt certificate notices (optional)" "")

  cp "$DIR/deploy/.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  set_env INSTATICKIT_HOSTNAME "$DOMAIN"
  set_env ACME_EMAIL "$EMAIL"
  set_env POSTGRES_PASSWORD "$(random_hex 32)"
  set_env INSTATICKIT_MASTER_KEY "$(random_b64 32)"
  set_env INSTATICKIT_SETUP_TOKEN "$(random_hex 16)"
  printf '%s' "$EXTRA" | while IFS= read -r line; do
    [ -n "$line" ] && set_env "${line%%=*}" "${line#*=}"
  done
  say "Wrote $ENV_FILE with new secrets (readable by root only)."
fi
[ -n "$SOURCE" ] || set_env INSTATICKIT_VERSION "$VERSION"

DOMAIN=$(env_value INSTATICKIT_HOSTNAME)
[ "$AGENT" -eq 0 ] || DOMAIN=""
HTTP_PORT=$(env_value EDGE_HTTP_PORT); HTTP_PORT=${HTTP_PORT:-80}
HTTPS_PORT=$(env_value EDGE_HTTPS_PORT); HTTPS_PORT=${HTTPS_PORT:-443}
APP_PORT=$(env_value INSTATICKIT_PORT); APP_PORT=${APP_PORT:-8080}

# The ports must be free, except for InstaticKit's own proxy on a re-run.
if [ "$FRESH" -eq 1 ] && command -v ss >/dev/null 2>&1; then
  for port in "$HTTP_PORT" "$HTTPS_PORT"; do
    if ss -Hltn "sport = :$port" 2>/dev/null | grep -q .; then
      die "Port $port is already in use on this server. InstaticKit's proxy needs ports $HTTP_PORT and $HTTPS_PORT; stop what uses it (ss -ltnp shows it), then run this again."
    fi
  done
fi

if [ "$FRESH" -eq 1 ] && [ -n "$DOMAIN" ] && command -v getent >/dev/null 2>&1 && [ -n "${ip:-}" ]; then
  resolved=$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk 'NR == 1 { print $1 }')
  if [ -n "$resolved" ] && [ "$resolved" != "$ip" ]; then
    warn "$DOMAIN points to $resolved, but this server is $ip. The HTTPS certificate needs it to point here."
  elif [ -z "$resolved" ]; then
    warn "$DOMAIN doesn't resolve yet. Create an A record to ${ip}; the HTTPS certificate follows once it does."
  fi
fi

if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  step "Firewall"
  ufw allow "$HTTP_PORT/tcp" >/dev/null && ufw allow "$HTTPS_PORT/tcp" >/dev/null && ufw allow "$HTTPS_PORT/udp" >/dev/null
  say "Opened ports $HTTP_PORT and $HTTPS_PORT in ufw. If your provider has its own firewall, open them there too."
fi

# ---- Start ------------------------------------------------------------------

cd "$DIR"
if [ "$AGENT" -eq 1 ]; then
  compose() {
    if [ -n "$SOURCE" ]; then
      docker compose -f deploy/agent-compose.yml --env-file "$ENV_FILE" "$@"
    else
      docker compose -f deploy/agent-compose.yml -f deploy/agent-compose.release.yml --env-file "$ENV_FILE" "$@"
    fi
  }
  if [ -n "$SOURCE" ]; then
    step "Building and starting the agent (the first build takes a few minutes)"
    compose up -d --build
  else
    step "Starting the agent"
    compose up -d
  fi
  if [ -n "$TOKEN" ]; then
    step "Connecting to $INSTATICKIT_URL"
    flag=""
    [ "$REPLACE" -eq 0 ] || flag="--replace"
    # shellcheck disable=SC2086 # flag is empty or one word
    compose exec -T agent instatickit-agent enroll --url "$INSTATICKIT_URL" --token "$TOKEN" $flag ||
      die "The agent couldn't connect. Check the address, and get a new token in Hosting if this one expired (they last 15 minutes)."
    # A reconnected agent loads its new identity on restart.
    [ "$REPLACE" -eq 0 ] || compose restart agent >/dev/null
  fi
  step "Done"
  if [ -n "$TOKEN" ]; then
    say "This server is connected to InstaticKit. It shows as online under Hosting within a few seconds."
  else
    say "The agent is running. To connect it, choose Add a server under Hosting in InstaticKit and run the command it shows."
  fi
  say "To upgrade the agent later, run this script again with --agent --url $INSTATICKIT_URL."
  exit 0
fi
if [ -n "$SOURCE" ]; then
  step "Building and starting InstaticKit (the first build takes a few minutes)"
  docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build --wait
else
  step "Starting InstaticKit"
  docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.release.yml --env-file deploy/.env up -d --wait
fi

needs_setup=$(curl -fsS "http://127.0.0.1:$APP_PORT/api/v1/setup/status" 2>/dev/null | grep -c '"needsSetup":true' || true)
url="https://$DOMAIN"
[ "$HTTPS_PORT" = "443" ] || url="$url:$HTTPS_PORT"

step "Done"
say "InstaticKit is running at $url"
if [ "$needs_setup" = "1" ]; then
  say ""
  say "Open it and create the owner account with this setup code:"
  say ""
  say "    $(env_value INSTATICKIT_SETUP_TOKEN)"
  say ""
  say "The HTTPS certificate can take a minute after the first visit."
fi
if [ "$FRESH" -eq 1 ]; then
  say ""
  say "Keep a copy of $ENV_FILE somewhere safe, away from this server. Its INSTATICKIT_MASTER_KEY unlocks"
  say "every site's key and hosting token; without it, a restored database is unreadable."
fi
say ""
say "This server connects to InstaticKit by itself once you've created the owner account; it then"
say "shows under Hosting, ready for sites. To upgrade later, run this script again."
