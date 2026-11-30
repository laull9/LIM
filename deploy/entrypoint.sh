#!/bin/bash
set -euo pipefail

if (( $# > 0 )); then
    exec "$@"
fi

umask 077
config=/data/lim.json
operator_file=/data/operator.token
exec 9>/data/.lim-container.lock
if ! flock -n 9; then
    echo 'LIM: another container is using this data directory' >&2
    exit 1
fi

if [[ ! -e "$config" ]]; then
    if [[ -e /data/lim.db ]]; then
        echo 'LIM: /data/lim.json is required for the existing database' >&2
        exit 1
    fi
    if [[ ! -e "$operator_file" ]]; then
        token_tmp=$(mktemp /data/.operator.XXXXXX)
        openssl rand -hex 32 > "$token_tmp"
        mv "$token_tmp" "$operator_file"
    fi
    token=$(< "$operator_file")
    if [[ ! "$token" =~ ^[0-9a-f]{64}$ ]]; then
        echo 'LIM: invalid operator token file' >&2
        exit 1
    fi
    digest=$(printf '%s' "$token" | sha256sum)
    config_tmp=$(mktemp /data/.lim.XXXXXX)
    jq -n --arg generation "$(cat /proc/sys/kernel/random/uuid)" \
        --arg digest "${digest%% *}" \
        --arg origin "${LIM_PUBLIC_ORIGIN:-http://localhost:8080}" \
        '{port: 7400, generation: $generation, storage: {backend: "sqlite", file: "lim.db"},
          operator_token_sha256: $digest, devices: [], passkey_origin: $origin}' > "$config_tmp"
    mv "$config_tmp" "$config"
fi

if ! LIM_BACKEND_PORT=$(jq -er '(.port // 7400) |
    select(type == "number" and floor == . and . >= 1 and . <= 65535 and . != 8080)' "$config"); then
    echo 'LIM: configure an explicit backend port distinct from the proxy port 8080' >&2
    exit 1
fi
export LIM_BACKEND_PORT

children=()
stop_children() {
    trap '' INT TERM
    if (( ${#children[@]} )); then
        kill -TERM "${children[@]}" 2>/dev/null || true
        wait "${children[@]}" 2>/dev/null || true
    fi
}
trap 'stop_children; exit 0' INT TERM

lim-server --config "$config" &
children+=("$!")
caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
children+=("$!")

status=0
wait -n "${children[@]}" || status=$?
stop_children
if (( status == 0 )); then
    status=1
fi
exit "$status"
