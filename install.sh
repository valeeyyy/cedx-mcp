#!/usr/bin/env bash
# Install the "cis" MCP server for Claude Code. Safe to re-run: an existing .env is never overwritten.
set -euo pipefail

cd "$(dirname "$0")"
ROOT="$(pwd)"
SERVER_NAME="cis"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!!\033[0m %s\n' "$*" >&2; }

# ---------- 1. .env ----------
quote_env() {
  # Single-quote the value unless it contains a single quote; then double-quote with escapes.
  local v="$1"
  if [[ "$v" != *"'"* ]]; then
    printf "'%s'" "$v"
  else
    v="${v//\\/\\\\}"; v="${v//\"/\\\"}"
    printf '"%s"' "$v"
  fi
}

if [[ -f .env ]]; then
  say ".env sudah ada, tidak ditimpa."
else
  say "Membuat .env dari .env.example"
  username=""; password=""
  if [[ -t 0 ]]; then
    read -r -p "Username / email / NIM CEdX (kosongkan untuk mengisi nanti): " username
    if [[ -n "$username" ]]; then
      read -r -s -p "Password CEdX: " password; echo
    fi
  fi
  umask 077
  tmp="$(mktemp .env.XXXXXX)"
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      CIS_USERNAME=*) printf 'CIS_USERNAME=%s\n' "$( [[ -n "$username" ]] && quote_env "$username" )" ;;
      CIS_PASSWORD=*) printf 'CIS_PASSWORD=%s\n' "$( [[ -n "$password" ]] && quote_env "$password" )" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < .env.example > "$tmp"
  mv "$tmp" .env
  unset password
fi
chmod 600 .env

# ---------- 2. dependencies ----------
node_ok() {
  command -v node >/dev/null 2>&1 &&
    node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'
}

pnpm_cmd() {
  if command -v pnpm >/dev/null 2>&1; then echo "pnpm"
  elif command -v corepack >/dev/null 2>&1; then echo "corepack pnpm"
  else echo "npx --yes pnpm"
  fi
}

RUNTIME=""
if node_ok; then
  RUNTIME="node"
  say "Node $(node -v) ditemukan. Menginstall dependency..."
  $(pnpm_cmd) install --frozen-lockfile 2>/dev/null || $(pnpm_cmd) install
elif command -v docker >/dev/null 2>&1; then
  RUNTIME="docker"
  warn "Node >= 22.18 tidak ditemukan; memakai Docker node:24. (Fallback tab Chrome tidak tersedia di dalam Docker.)"
  docker run --rm -v "$ROOT":/app -w /app node:24 sh -c "corepack enable && pnpm install"
else
  warn "Butuh Node >= 22.18 atau Docker. Install salah satu, lalu jalankan ulang ./install.sh"
  exit 1
fi

CONFIG_DIR="${CIS_CONFIG_DIR:-$HOME/.config/cis-mcp}"
mkdir -p "$CONFIG_DIR" && chmod 700 "$CONFIG_DIR"

if [[ "$RUNTIME" == "node" ]]; then
  SERVER_CMD=(node "$ROOT/src/index.ts")
  SIGNIN_CMD=(node "$ROOT/src/cli/login.ts")
else
  DOCKER_BASE=(docker run --rm -i -v "$ROOT":/app -v "$CONFIG_DIR":/root/.config/cis-mcp -w /app node:24)
  SERVER_CMD=("${DOCKER_BASE[@]}" node src/index.ts)
  SIGNIN_CMD=(docker run --rm -it -v "$ROOT":/app -v "$CONFIG_DIR":/root/.config/cis-mcp -w /app node:24 node src/cli/login.ts)
fi

# ---------- 3. login once to check the credentials ----------
if grep -qE '^CIS_USERNAME=.+' .env && grep -qE '^CIS_PASSWORD=.+' .env; then
  say "Mencoba login untuk memeriksa kredensial..."
  if ! "${SIGNIN_CMD[@]}"; then
    warn "Login gagal. Perbaiki CIS_USERNAME/CIS_PASSWORD di $ROOT/.env lalu jalankan: pnpm signin"
  fi
else
  warn "Kredensial belum diisi di .env. Login nanti dengan: pnpm signin  (atau tool cis_login, atau tab Chrome yang sudah login)"
fi

# ---------- 4. register with Claude Code ----------
if command -v claude >/dev/null 2>&1; then
  if claude mcp get "$SERVER_NAME" >/dev/null 2>&1; then
    say "Server \"$SERVER_NAME\" sudah terdaftar; mendaftarkan ulang dengan path terbaru."
    claude mcp remove "$SERVER_NAME" --scope user >/dev/null 2>&1 || claude mcp remove "$SERVER_NAME" >/dev/null 2>&1 || true
  fi
  claude mcp add "$SERVER_NAME" --scope user -- "${SERVER_CMD[@]}"
  say "Selesai. Cek dengan: claude mcp list"
else
  warn "CLI 'claude' tidak ditemukan. Daftarkan manual:"
  printf '  claude mcp add %s --scope user --' "$SERVER_NAME"; printf ' %q' "${SERVER_CMD[@]}"; echo
fi
