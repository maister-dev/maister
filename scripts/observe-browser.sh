#!/usr/bin/env bash
# One private evidence directory per invocation, even in a two-build job.
set -euo pipefail
suffix=""
if [[ -n "${MAISTER_TEST_GROUP:-}" ]]; then
  [[ "$MAISTER_TEST_GROUP" =~ ^[a-zA-Z]+$ ]] || exit 2
  suffix="-$MAISTER_TEST_GROUP"
fi
export MAISTER_TEST_CI_RECEIPT=1
export MAISTER_TEST_EVIDENCE_DIR="$RUNNER_TEMP/maister-observation$suffix"
export PLAYWRIGHT_JSON_OUTPUT_FILE="$RUNNER_TEMP/external-browser$suffix.json"
mkdir -m 700 "$MAISTER_TEST_EVIDENCE_DIR"
status=0
node scripts/observe-tests.mjs cold "$@" --reporter=list,json || status=$?
# Read the build stamp before a later group can replace the output tree.
summary=0
node scripts/ci-test-receipt.mjs || summary=$?
if (( status != 0 )); then exit "$status"; fi
exit "$summary"
