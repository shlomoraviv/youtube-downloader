#!/usr/bin/env bash
set -uo pipefail
P="socks5://127.0.0.1:40000"
ID=jNQXAC9IVRw
rm -rf /tmp/q && mkdir -p /tmp/q
ip=$(curl -s -m 10 -x "$P" https://www.cloudflare.com/cdn-cgi/trace | grep -E "^ip=" | cut -d= -f2)
echo "ip=$ip"
set -x
timeout 200 yt-dlp --proxy "$P" --newline --retries 3 --fragment-retries 5 --socket-timeout 25 \
  -f 'bv*[height<=480]+ba/b' --merge-output-format mp4 \
  -o '/tmp/q/a.%(ext)s' "https://www.youtube.com/watch?v=$ID" 2>&1 | tail -30
set +x
echo "--- files ---"
ls -l /tmp/q
