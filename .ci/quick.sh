#!/usr/bin/env bash
set -uo pipefail
P="socks5://127.0.0.1:40000"
ID=jNQXAC9IVRw
rm -rf /tmp/q && mkdir -p /tmp/q
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  echo "### attempt $attempt"
  rm -f /tmp/q/a.mp4
  timeout 180 yt-dlp --proxy "$P" --no-warnings --retries 3 --socket-timeout 20 \
    -f 'bv*[height<=480]+ba/b' --merge-output-format mp4 \
    -o /tmp/q/a.mp4 "https://www.youtube.com/watch?v=$ID" 2>&1 | tail -3
  if [ -s /tmp/q/a.mp4 ]; then
    echo "SUCCESS size=$(stat -c%s /tmp/q/a.mp4)"
    ffprobe -v error -show_entries format=duration:stream=codec_name,height -of default=nw=1 /tmp/q/a.mp4 | head -8
    exit 0
  fi
  sleep 3
done
echo "ALL FAILED"
