#!/usr/bin/env bash
# One on-demand download: fetch a video (with sound merged in) or just its
# sound, over the WARP exit. YouTube refuses some WARP addresses, so a round
# that fails moves on to a fresh registration instead of giving up.
set -uo pipefail

PROXY="socks5://127.0.0.1:40000"
POT="--extractor-args youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416"
ID="$1"
HEIGHT="${2:-480}"
KIND="${3:-video}"
WORK="/tmp/order/tmp-$ID"
OUT="/tmp/order/out"
mkdir -p "$WORK" "$OUT"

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

for round in 1 2 3 4; do
  [ "$round" -gt 1 ] && rotate
  rm -rf "$WORK"; mkdir -p "$WORK"
  echo "== $ID height=$HEIGHT kind=$KIND round $round"
  if [ "$KIND" = "audio" ]; then
    timeout 420 yt-dlp --proxy "$PROXY" --newline --no-warnings --no-playlist \
      $POT --retries 2 --fragment-retries 5 --socket-timeout 25 --concurrent-fragments 4 \
      -f 'ba[ext=m4a]/ba/b' -o "$WORK/a.%(ext)s" \
      "https://www.youtube.com/watch?v=$ID" 2>&1 | grep -E "Destination|100% of|ERROR" | tail -4
    found=$(ls "$WORK"/a.* 2>/dev/null | head -1)
    if [ -n "$found" ]; then
      case "$found" in
        *.m4a) cp "$found" "$OUT/audio.m4a" ;;
        *) ffmpeg -y -v error -i "$found" -vn -c:a aac -b:a 192k "$OUT/audio.m4a" ;;
      esac
    fi
  else
    timeout 420 yt-dlp --proxy "$PROXY" --newline --no-warnings --no-playlist \
      $POT --retries 2 --fragment-retries 5 --socket-timeout 25 --concurrent-fragments 4 \
      -f "bv*[height<=$HEIGHT][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=$HEIGHT]+ba[ext=m4a]/bv*[height<=$HEIGHT]+ba/b[height<=$HEIGHT]" \
      --merge-output-format mp4 -o "$WORK/a.%(ext)s" \
      "https://www.youtube.com/watch?v=$ID" 2>&1 | grep -E "Destination|100% of|ERROR" | tail -6
    if [ -f "$WORK/a.mp4" ]; then
      cp "$WORK/a.mp4" "$OUT/video.mp4"
    elif [ -f "$WORK/a.mkv" ]; then
      ffmpeg -y -v error -i "$WORK/a.mkv" -c copy -movflags +faststart "$OUT/video.mp4"
    else
      video=$(ls "$WORK"/a.f*.mp4 "$WORK"/a.f*.webm "$WORK"/a.f*.mkv 2>/dev/null | head -1)
      audio=$(ls "$WORK"/a.f*.m4a "$WORK"/a.f*.webm "$WORK"/a.f*.mp4 2>/dev/null | grep -v "^$video$" | head -1)
      if [ -n "$video" ] && [ -n "$audio" ]; then
        ffmpeg -y -v error -i "$video" -i "$audio" -c copy -movflags +faststart "$OUT/video.mp4"
      elif [ -n "$video" ]; then
        ffmpeg -y -v error -i "$video" -c copy -movflags +faststart "$OUT/video.mp4"
      fi
    fi
    if [ -s "$OUT/video.mp4" ]; then
      # make sure it really holds both tracks before it is handed over
      v=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_type -of csv=p=0 "$OUT/video.mp4" 2>/dev/null | head -1)
      a=$(ffprobe -v error -select_streams a:0 -show_entries stream=codec_type -of csv=p=0 "$OUT/video.mp4" 2>/dev/null | head -1)
      echo "tracks: video=${v:-none} audio=${a:-none}"
      if [ -z "$a" ]; then
        echo "!! merged file lost its sound"
        rm -f "$OUT/video.mp4"
      fi
    fi
  fi
  rm -rf "$WORK"
  if [ "$KIND" = "audio" ] && [ -s "$OUT/audio.m4a" ]; then
    echo "++ audio ok $(stat -c%s "$OUT/audio.m4a") bytes"
    exit 0
  fi
  if [ "$KIND" != "audio" ] && [ -s "$OUT/video.mp4" ]; then
    echo "++ video ok $(stat -c%s "$OUT/video.mp4") bytes"
    exit 0
  fi
done

echo "!! order failed"
exit 1
