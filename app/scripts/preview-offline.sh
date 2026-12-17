#!/bin/sh
# Linux/macOS disposable preview. Ignore production process settings inherited from a caller.
set -eu
cd "$(dirname "$0")/.."
app_dir=$(pwd -P)
if [ ! -f web/dist/index.html ]; then
  echo "请先运行 npm run build。" >&2
  exit 1
fi
ffmpeg_bin=$(command -v ffmpeg || true)
ffprobe_bin=$(command -v ffprobe || true)
node_bin=$(command -v node)
# ffmpeg-static is also supported when its npm install scripts were enabled.
if [ -n "$ffmpeg_bin" ]; then set -- "FFMPEG_PATH=$ffmpeg_bin"; else set --; fi
if [ -n "$ffprobe_bin" ]; then set -- "$@" "FFPROBE_PATH=$ffprobe_bin"; fi
exec env -i PATH="$PATH" HOME="$HOME" NODE_ENV=production HOST=127.0.0.1 PORT="${STUDIO_PREVIEW_PORT:-8799}" \
  STUDIO_LOCAL_HTTP_PREVIEW=1 \
  STUDIO_DATA_DIR="$app_dir/.preview-data" STUDIO_OFFLINE=1 STUDIO_PASSWORD="" \
  "$@" "$node_bin" --import tsx server/src/index.ts
