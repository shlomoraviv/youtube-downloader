#!/usr/bin/env bash
# Download each segment, rotating the WARP exit address until YouTube answers.
set -uo pipefail

PROXY="socks5://127.0.0.1:40000"
OUT="/tmp/film/raw"
mkdir -p "$OUT"
IDS=$(node -e "console.log(require('./.ci/segments.json').map(s=>s.id).join('\n'))")
CLIENTS=("" "tv" "web" "mweb" "ios" "android_vr")

reconnect() {
  warp-cli --accept-tos disconnect >/dev/null 2>&1 || true
  sleep 2
  warp-cli --accept-tos connect >/dev/null 2>&1 || true
  sleep 6
  curl -s -m 12 -x "$PROXY" https://www.cloudflare.com/cdn-cgi/trace 2>/dev/null | grep -E "^ip=" || true
}

ok=0
fail=0
for id in $IDS; do
  target="$OUT/$id.mp4"
  if [ -s "$target" ]; then
    echo "== $id already here"
    ok=$((ok+1))
    continue
  fi
  got=0
  for round in 1 2 3 4 5 6 7 8; do
    if [ $((round % 2)) -eq 1 ]; then
      echo "-- rotating exit ($round)"
      reconnect
    fi
    for c in "${CLIENTS[@]}"; do
      args=()
      if [ -n "$c" ]; then args=(--extractor-args "youtube:player_client=$c"); fi
      echo "== $id round $round client '${c:-default}'"
      if yt-dlp --proxy "$PROXY" --no-warnings --no-playlist --retries 2 \
          --socket-timeout 25 "${args[@]}" \
          -f 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720]/b' \
          --merge-output-format mp4 -o "$target" \
          "https://www.youtube.com/watch?v=$id" 2>&1 | tail -4; then
        if [ -s "$target" ]; then
          echo "++ $id downloaded with client '${c:-default}'"
          got=1
          break 2
        fi
      fi
    done
  done
  if [ "$got" -eq 1 ]; then ok=$((ok+1)); else echo "!! $id failed"; fail=$((fail+1)); fi
done

echo "FETCH done ok=$ok fail=$fail"
ls -l "$OUT" | tail -20
