#!/bin/sh
# Run every fixture from a clean process environment. Only local paths for installed tools are accepted.
set -eu
cd "$(dirname "$0")/.."
qa_dom=${QA_JSDOM:-jsdom}
ffmpeg_bin=$(command -v ffmpeg)
ffprobe_bin=$(command -v ffprobe)
test -n "$ffmpeg_bin" && test -n "$ffprobe_bin"
fixture_home=$(mktemp -d)
fixture_home=$(cd "$fixture_home" && pwd -P)
trap 'test -z "$fixture_home" || rm -rf -- "$fixture_home"' EXIT
clean() {
  env -i PATH="$PATH" HOME="$fixture_home" TMPDIR="$fixture_home" QA_JSDOM="$qa_dom" FFMPEG_PATH="$ffmpeg_bin" FFPROBE_PATH="$ffprobe_bin" TSX_DISABLE_CACHE=1 PYTHONDONTWRITEBYTECODE=1 "$@"
}
clean npm run lint:css
clean npm run typecheck
clean npm run build
clean npm run lint:budget
clean node --import tsx --test --test-concurrency=2 test/revision-plan.test.ts test/revision-execution.test.mjs test/studio-upgrades.test.mjs test/workflow-*.test.mjs test/operator-privacy.test.mjs test/trial-*.test.mjs
clean python3 -B test/workflow-browser.py --dom
clean python3 -B test/workflow-browser.py --unconfigured-ui
clean node test/trial-panels-dom.mjs
clean python3 -B test/trial-e2e.py
