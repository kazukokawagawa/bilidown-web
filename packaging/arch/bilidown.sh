#!/usr/bin/env bash
set -euo pipefail

XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
FLAGS_FILE="${XDG_CONFIG_HOME}/bilidown-flags.conf"
USER_FLAGS=()

if [[ -f "${FLAGS_FILE}" ]]; then
  while IFS= read -r line; do
    line="${line%%#*}"
    [[ -z "${line// }" ]] && continue
    read -r -a line_flags <<< "${line}"
    USER_FLAGS+=("${line_flags[@]}")
  done < "${FLAGS_FILE}"
fi

exec /usr/bin/electron@electron_major@ \
  --require /usr/lib/bilidown/shim.js \
  /usr/lib/bilidown/app.asar \
  "${USER_FLAGS[@]}" "$@"
