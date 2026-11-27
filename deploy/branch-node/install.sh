#!/usr/bin/env bash
# Branch Node installer for Ubuntu 22.04/24.04.
# Usage (from a checkout of this repository):
#   sudo ./deploy/branch-node/install.sh --cloud https://lims.example.com --token <enrollment token>
# Get the token in the cloud: Sync Center > Branch Nodes > Enrol (valid 24 h, one use).
# --cloud/--token are only needed the first time; re-running upgrades the node in place.
set -euo pipefail

CLOUD_URL=""
ENROLLMENT_TOKEN=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cloud) CLOUD_URL="$2"; shift 2 ;;
    --token) ENROLLMENT_TOKEN="$2"; shift 2 ;;
    *) echo "Unknown option $1" >&2; exit 2 ;;
  esac
done

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker Engine..."
  curl -fsSL https://get.docker.com | sh
fi

if [ ! -f .env ]; then
  rand() { head -c 32 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
  uuidv7() {
    local ms hex
    ms=$(date +%s%3N); hex=$(printf '%012x' "$ms")
    local r; r=$(head -c 10 /dev/urandom | od -An -tx1 | tr -d ' \n')
    printf '%s-%s-7%s-%x%s-%s\n' "${hex:0:8}" "${hex:8:4}" "${r:0:3}" $(( (0x${r:3:1} & 0x3) | 0x8 )) "${r:4:3}" "${r:7:12}"
  }
  cat > .env <<EOF
POSTGRES_PASSWORD=$(rand 32)
APP_DB_PASSWORD=$(rand 32)
JWT_ACCESS_SECRET=$(rand 48)
NODE_ID=$(uuidv7)
LIMS_PORT=8080
EOF
  chmod 600 .env
  echo "Wrote $HERE/.env with fresh secrets. Back it up somewhere safe."
fi

docker compose build
docker compose up -d db
docker compose run --rm migrate

# Register with the cloud once; the identity lives in the nodedata volume.
if ! docker compose run --rm --no-deps --entrypoint sh api -c 'test -f /data/node-identity.json'; then
  if [ -z "$CLOUD_URL" ] || [ -z "$ENROLLMENT_TOKEN" ]; then
    echo "This node is not registered yet. Run again with --cloud <url> --token <enrollment token>." >&2
    exit 2
  fi
  docker compose run --rm --no-deps api node dist/sync/register-cli.js --cloud "$CLOUD_URL" --token "$ENROLLMENT_TOKEN"
fi

docker compose up -d
echo "Waiting for the Branch Node to become healthy..."
for _ in $(seq 1 60); do
  if curl -fsS "http://localhost:$(grep LIMS_PORT .env | cut -d= -f2)/api/v1/health" >/dev/null 2>&1; then
    echo "Branch Node is up: http://$(hostname -I | awk '{print $1}'):$(grep LIMS_PORT .env | cut -d= -f2)/api/v1/health"
    exit 0
  fi
  sleep 2
done
echo "Branch Node did not become healthy. Check: docker compose logs" >&2
exit 1
