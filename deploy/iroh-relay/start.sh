#!/bin/sh
set -eu
umask 077
case "${RELAY_DOMAIN:?}" in
  *[!a-z0-9.-]*|.*|*.|*..*) echo 'Expected a lowercase DNS name' >&2; exit 1 ;;
esac
sed "s/RELAY_DOMAIN/$RELAY_DOMAIN/g" /etc/relay/relay.toml > /tmp/relay.toml

# Only the running process receives this variable, never the Compose model.
IROH_RELAY_HTTP_BEARER_TOKEN=$(cat /run/secrets/callback)
case "$IROH_RELAY_HTTP_BEARER_TOKEN" in
  *[!A-Za-z0-9_-]*) exit 1 ;;
esac
[ "${#IROH_RELAY_HTTP_BEARER_TOKEN}" -eq 43 ] || exit 1
export IROH_RELAY_HTTP_BEARER_TOKEN
exec iroh-relay --config-path /tmp/relay.toml
