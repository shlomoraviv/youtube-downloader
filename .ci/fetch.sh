#!/usr/bin/env bash
# One segment, downloaded over the WARP exit. A new WARP registration gets a new
# address and some addresses are refused by YouTube, so a round that fails gets
# a fresh address instead of the segment being given up on.
set -uo pipefail

PROXY="socks5://127.0.0.1:40000"
# YouTube hands out the media formats only to a client that brings a PO
# token, which the local bgutil server mints from the page's BotGuard run.
POT="--extractor-args youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
ID="$1"
WORK="/tmp/film/tmp-$ID"
OUT="/tmp/film/out"
mkdir -p "$WORK" "$OUT"

# A reconnect keeps the same WARP identity and therefore the same exit
# address, which is the one being refused. A fresh registration is a new
# identity and a new address, which is what made this work by hand.
rotate() {
  warp-cli --accept-tos disconnect >/dev/null 2>&1
  warp-cli --accept-tos registration delete >/dev/null 2>&1
  sleep 1
  warp-cli --accept-tos registration new >/dev/null 2>&1
  warp-cli --accept-tos mode proxy >/dev/null 2>&1
  warp-cli --accept-tos proxy port 40000 >/dev/null 2>&1
  warp-cli --accept-tos connect >/dev/null 2>&1
  sleep 7
  curl -s -m 12 -x "$PROXY" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -E "^ip=" || true
}

for round in 1 2 3 4 5 6 7 8; do
  [ "$round" -gt 1 ] && rotate
  rm -rf "$WORK"; mkdir -p "$WORK"
  echo "== $ID round $round"
  timeout 200 yt-dlp --proxy "$PROXY" --newline --no-warnings --no-playlist \
    $POT --retries 2 --fragment-retries 5 --socket-timeout 25 \
    -f 'bv*[height<=480]+ba/b' --merge-output-format mp4 \
    -o "$WORK/a.%(ext)s" \
    "https://www.youtube.com/watch?v=$ID" 2>&1 | grep -E "Destination|100% of|ERROR" | tail -4

  # yt-dlp merges the two streams itself when it can, so the finished file is
  # the thing to take first; only an unmerged pair needs ffmpeg by hand.
  if [ -f "$WORK/a.mp4" ]; then
    cp "$WORK/a.mp4" "$OUT/$ID.mp4"
  elif [ -f "$WORK/a.mkv" ]; then
    ffmpeg -y -v error -i "$WORK/a.mkv" -c copy -movflags +faststart "$OUT/$ID.mp4"
  else
    video=$(ls "$WORK"/a.f*.mp4 "$WORK"/a.f*.webm 2>/dev/null | head -1)
    if [ -n "$video" ]; then
      audio=$(ls "$WORK"/a.f*.m4a "$WORK"/a.f*.webm 2>/dev/null | grep -v "^$video$" | head -1)
      if [ -n "$audio" ]; then
        ffmpeg -y -v error -i "$video" -i "$audio" -c copy -movflags +faststart "$OUT/$ID.mp4"
      else
        ffmpeg -y -v error -i "$video" -c copy -movflags +faststart "$OUT/$ID.mp4"
      fi
    fi
  fi
  rm -rf "$WORK"
  if [ -s "$OUT/$ID.mp4" ]; then
    echo "++ $ID ok $(stat -c%s "$OUT/$ID.mp4") bytes"
    exit 0
  fi
done

echo "!! $ID failed"
exit 1
