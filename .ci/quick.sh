#!/usr/bin/env bash
set -uo pipefail
P="socks5://127.0.0.1:40000"
ID=jNQXAC9IVRw
rm -rf /tmp/q && mkdir -p /tmp/q
win=0
for round in $(seq 1 10); do
  warp-cli --accept-tos disconnect >/dev/null 2>&1
  sleep 2
  warp-cli --accept-tos connect >/dev/null 2>&1
  sleep 5
  ip=$(curl -s -m 10 -x "$P" https://www.cloudflare.com/cdn-cgi/trace | grep -E "^ip=" | cut -d= -f2)
  rm -f /tmp/q/a.mp4
  out=$(timeout 150 yt-dlp --proxy "$P" --no-warnings --retries 2 --socket-timeout 20 \
    -f 'bv*[height<=480]+ba/b' --merge-output-format mp4 \
    -o /tmp/q/a.mp4 "https://www.youtube.com/watch?v=$ID" 2>&1 | tail -2)
  if [ -s /tmp/q/a.mp4 ]; then
    win=$((win+1))
    echo "ROUND $round ip=$ip OK size=$(stat -c%s /tmp/q/a.mp4)"
  else
    echo "ROUND $round ip=$ip FAIL $(echo "$out" | head -1 | cut -c1-70)"
  fi
done
echo "WINS=$win/10"
