#!/bin/sh
# Restart tailscaled when the public Funnel name stops serving.
#
# The phone reaches the Pi only through https://ballast-pi.tail1d7c7e.ts.net,
# and that path has broken twice in ways the Pi itself never notices:
#   - 2026-09-21: after a Wi-Fi outage Tailscale deleted the public DNS record
#     and never republished it (NXDOMAIN for 13 hours);
#   - 2026-10-05: after control-plane reconnects the relays kept accepting TCP
#     but dropped every TLS handshake, one relay IP for longer than the other.
# Both times the API, Funnel config and tailnet were healthy, and both times
# `systemctl restart tailscaled` was the fix. Toggling Funnel was not.
#
# So probe the name the way the phone does — public DNS, through EVERY relay
# IP, since the phone gets whichever one the resolver hands it — and restart
# after FAILS_NEEDED consecutive bad runs. A cooldown keeps a Tailscale-side
# outage from turning into a restart loop.
set -u
HOST=ballast-pi.tail1d7c7e.ts.net
STATE=/var/lib/ballast-funnel-watchdog
FAILS_NEEDED=3
COOLDOWN=900
mkdir -p "$STATE"

# The Pi's own resolver is MagicDNS, which answers from the netmap and hides
# the public record entirely. Ask a public resolver over DoH instead.
ips=$(curl -s -m 10 -H 'accept: application/dns-json' \
  "https://1.1.1.1/dns-query?name=$HOST&type=A" \
  | grep -o '"data":"[0-9.]*"' | cut -d'"' -f4)

bad=""
if [ -z "$ips" ]; then
  # Could be the record vanishing or the Pi being offline; only the first is ours.
  curl -s -m 10 -o /dev/null https://1.1.1.1/ || exit 0
  bad="no public A record"
else
  for ip in $ips; do
    code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' \
      --resolve "$HOST:443:$ip" "https://$HOST/health")
    [ "$code" = 200 ] || bad="$bad $ip=$code"
  done
fi

if [ -z "$bad" ]; then
  rm -f "$STATE/fails"
  exit 0
fi

fails=$(( $(cat "$STATE/fails" 2>/dev/null || echo 0) + 1 ))
echo "$fails" > "$STATE/fails"
echo "funnel probe failed ($fails/$FAILS_NEEDED):$bad"
[ "$fails" -ge "$FAILS_NEEDED" ] || exit 0

last=$(cat "$STATE/last-restart" 2>/dev/null || echo 0)
now=$(date +%s)
if [ $(( now - last )) -lt "$COOLDOWN" ]; then
  echo "within cooldown of the last restart; not restarting again yet"
  exit 0
fi
echo "restarting tailscaled"
echo "$now" > "$STATE/last-restart"
rm -f "$STATE/fails"
systemctl restart tailscaled
