#!/bin/bash
set -euo pipefail

# Hosted Ubuntu images can leave both the release and launcher parents writable.
if [[ ${GITHUB_ACTIONS:-} != true || ${RUNNER_OS:-} != Linux || ${RUNNER_ENVIRONMENT:-} != github-hosted ]]; then
  echo 'Expected a disposable GitHub-hosted Linux runner' >&2
  exit 1
fi
for directory in /opt /usr/local /usr/local/bin; do
  if [[ ! -d "$directory" || -L "$directory" || "$(stat -c '%u' "$directory")" != 0 ]]; then
    echo "Expected a root-owned directory at $directory" >&2
    exit 1
  fi
  sudo -n /bin/chmod go-w "$directory"
done
