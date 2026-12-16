#!/bin/sh
# SPDX-License-Identifier: MPL-2.0
# Run only in an empty network namespace or a VM with no external interfaces.
set -eu
[ "$(ls -1 /sys/class/net | wc -l)" -eq 1 ] && [ -d /sys/class/net/lo ] || {
  echo "TURN fixture needs a network namespace with only loopback" >&2
  exit 1
}
read -r KOZA_TURN_SECRET
read -r udp_user
read -r udp_password
read -r tcp_user
read -r tcp_password
[ "$udp_user" != "$tcp_user" ]
export KOZA_TURN_SECRET
export KOZA_TURN_REALM=fixture.test
unset KOZA_TURN_EXTERNAL_IP
ip link set lo up
ip addr add 198.51.100.10/32 dev lo
umask 077
fixture=$(dirname "$0")
mkdir -p /etc/coturn /run
cat "$fixture/turnserver.conf" > /etc/coturn/turnserver.conf
cat >> /etc/coturn/turnserver.conf <<'EOF'

# Isolated fixture routing; production peer restrictions remain active.
listening-ip=198.51.100.10
relay-ip=198.51.100.10
relay-threads=1
pidfile=/run/koza-turn-check.pid
userdb=/tmp/koza-turn-check.db
EOF

log=$(mktemp /tmp/koza-turn-check.XXXXXX)
sh "$fixture/start.sh" > "$log" 2>&1 &
server=$!
unset KOZA_TURN_SECRET
trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT
tries=0
until grep -Fq 'Relay ports initialization done' "$log"; do
  tries=$((tries + 1))
  if [ "$tries" -gt 40 ] || ! kill -0 "$server" 2>/dev/null; then
    echo "coturn did not initialize its relay ports" >&2
    exit 1
  fi
  sleep 0.25
done

low=$(sed -n 's/^min-port=//p' /etc/coturn/turnserver.conf)
high=$(sed -n 's/^max-port=//p' /etc/coturn/turnserver.conf)
run() {
  protocol=$1
  shift
  result=$(mktemp /tmp/koza-turn-transfer.XXXXXX)
  timeout 20 turnutils_uclient -c -m 2 -n 6 -l 160 -v -y "$@" 198.51.100.10 > "$result" 2>&1 &&
    grep -Fq 'tot_send_msgs=12, tot_recv_msgs=12' "$result" &&
    awk -v low="$low" -v high="$high" '
      /Received relay addr:/ {
        split($NF, addr, ":");
        if (addr[1] != "198.51.100.10" || addr[2] + 0 < low || addr[2] + 0 > high) invalid++;
        else if (!(addr[2] in seen)) { seen[addr[2]] = 1; count++; }
      }
      END { exit !(count >= 2 && !invalid); }
    ' "$result" || {
      echo "TURN $protocol: relay, message count or port range check failed" >&2
      exit 1
    }
  echo "TURN $protocol: 12/12 messages and at least two relay ports within $low–$high"
}
run udp -u "$udp_user" -w "$udp_password"
run tcp -t -u "$tcp_user" -w "$tcp_password"
