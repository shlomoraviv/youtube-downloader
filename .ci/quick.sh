#!/usr/bin/env bash
set -uo pipefail
P="socks5://127.0.0.1:40000"
ID=jNQXAC9IVRw
for round in 1 2 3 4 5 6; do
  warp-cli --accept-tos disconnect >/dev/null 2>&1
  sleep 2
  warp-cli --accept-tos connect >/dev/null 2>&1
  sleep 5
  ip=$(curl -s -m 10 -x "$P" https://www.cloudflare.com/cdn-cgi/trace | grep -E "^ip=")
  echo "### round $round $ip"
  for c in "" tv mweb; do
    a=()
    [ -n "$c" ] && a=(--extractor-args "youtube:player_client=$c")
    echo "-- client '${c:-default}'"
    timeout 60 yt-dlp --proxy "$P" --no-warnings "${a[@]}" -F "https://www.youtube.com/watch?v=$ID" 2>&1 | grep -E "ERROR|^18 |^137 |^140 |[0-9]+ +mp4" | head -4
  done
done
