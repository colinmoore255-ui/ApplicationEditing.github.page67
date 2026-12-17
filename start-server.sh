#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${ADMIN_PASSWORD:-}" ]] && [[ ${#ADMIN_PASSWORD} -ge 16 ]]; then
  npm run build
  exec node server.js
fi

if [[ -f .env ]] && node --env-file=.env -e 'process.exit(Buffer.byteLength(process.env.ADMIN_PASSWORD || "") >= 16 ? 0 : 1)' >/dev/null 2>&1; then
  npm run build
  exec node --env-file=.env server.js
fi

if [[ ! -t 0 ]]; then
  printf 'Set ADMIN_PASSWORD in .env or run this task from an interactive terminal.\n' >&2
  exit 1
fi

read -r -s -p 'Admin password (at least 16 characters; input is hidden): ' ADMIN_PASSWORD
printf '\n'
if [[ ${#ADMIN_PASSWORD} -lt 16 ]]; then
  printf 'Password is too short. Use at least 16 characters.\n' >&2
  exit 1
fi

export ADMIN_PASSWORD
npm run build
exec node server.js
