#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
set -eu
: "${KOZA_TURN_SECRET:?set KOZA_TURN_SECRET before starting the TURN profile}"
: "${KOZA_TURN_REALM:?set KOZA_TURN_REALM}"
if [ "${#KOZA_TURN_SECRET}" -lt 24 ] || [ "${#KOZA_TURN_SECRET}" -gt 256 ]; then
  echo "Use a fresh random TURN secret (24–256 characters)" >&2
  exit 1
fi
case "$KOZA_TURN_SECRET" in *[!A-Za-z0-9._+/=-]*) echo "Use a hex or base64 TURN secret" >&2; exit 1;; esac
case "$KOZA_TURN_REALM" in *[!A-Za-z0-9.:-]*) echo "Invalid TURN realm" >&2; exit 1;; esac
case "${KOZA_TURN_EXTERNAL_IP:-}" in *[!0-9A-Fa-f.:/]*) echo "Invalid TURN external IP" >&2; exit 1;; esac

# No secret in argv or logs; use an owner-only file in the container.
umask 077
config=$(mktemp /tmp/koza-turn.XXXXXX)
{
  cat /etc/coturn/turnserver.conf
  printf '\nstatic-auth-secret=%s\nrealm=%s\n' "$KOZA_TURN_SECRET" "$KOZA_TURN_REALM"
  if [ -n "${KOZA_TURN_EXTERNAL_IP:-}" ]; then printf 'external-ip=%s\n' "$KOZA_TURN_EXTERNAL_IP"; fi
} > "$config"
unset KOZA_TURN_SECRET
exec turnserver -c "$config"
