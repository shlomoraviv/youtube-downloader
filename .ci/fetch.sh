#!/usr/bin/env bash
# Download every segment over the WARP exit. A new WARP registration gets a new
# address, and some addresses are refused by YouTube, so a segment that fails is
# retried on a fresh address instead of being given up on.
set -uo pipefail

PROXY="socks5://127.0.0.1:40000"
OUT="/tmp/film/raw"
mkdir -p "$OUT"
IDS=$(node -e "console.log(require('./.ci/segments.json').map(s=>s.id).join('\n'))")

rotate() {
  warp-cli --accept-tos disconnect >/dev/null 2>&1
  sleep 2
  warp-cli --accept-tos connect >/dev/null 2>&1
  sleep 6
  curl -s -m 12 -x "$PROXY" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -E "^ip=" || true
}

ok=0
fail=0
for id in $IDS; do
  if [ -s "$OUT/$id.mp4" ]; then
    echo "== $id already here"
    ok=$((ok+1))
    continue
  fi
  got=0
  for round in 1 2 3 4 5 6 7 8; do
    if [ "$round" -gt 1 ]; then rotate; fi
    rm -rf "/tmp/film/tmp-$id"
    mkdir -p "/tmp/film/tmp-$id"
    echo "== $id round $round (client default)"
    timeout 240 yt-dlp --proxy "$PROXY" --newline --no-warnings --no-playlist \
      --retries 2 --fragment-retries 5 --socket-timeout 25 \
      -f 'bv*[height<=480]+ba/b' \
      -o "/tmp/film/tmp-$id/a.%(ext)s" \
      "https://www.youtube.com/watch?v=$id" 2>&1 | grep -E "Destination|100% of|ERROR" | tail -4
    video=$(ls "/tmp/film/tmp-$id"/a.f*.mp4 "/tmp/film/tmp-$id"/a.f*.webm 2>/dev/null | head -1)
    if [ -n "$video" ]; then
      if [ -f "/tmp/film/tmp-$id/a.mp4" ]; then
        mv "/tmp/film/tmp-$id/a.mp4" "$OUT/$id.mp4"
      else
        audio=$(ls "/tmp/film/tmp-$id"/a.f*.m4a "/tmp/film/tmp-$id"/a.f*.webm 2>/dev/null | grep -v "^$video$" | head -1)
        if [ -n "$audio" ]; then
          ffmpeg -y -v error -i "$video" -i "$audio" -c copy -movflags +faststart "$OUT/$id.mp4"
        else
          ffmpeg -y -v error -i "$video" -c copy -movflags +faststart "$OUT/$id.mp4"
        fi
      fi
    fi
    rm -rf "/tmp/film/tmp-$id"
    if [ -s "$OUT/$id.mp4" ]; then
      echo "++ $id ok $(stat -c%s "$OUT/$id.mp4") bytes"
      got=1
      break
    fi
  done
  if [ "$got" -eq 1 ]; then ok=$((ok+1)); else echo "!! $id failed"; fail=$((fail+1)); fi
done

echo "FETCH ok=$ok fail=$fail"
ls -l "$OUT"
