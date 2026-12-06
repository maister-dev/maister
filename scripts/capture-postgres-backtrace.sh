#!/usr/bin/env bash
set -euo pipefail
umask 077
shopt -s nullglob

: "${MAISTER_TEST_POSTGRES_CORES_DIR:?Private PostgreSQL core directory is required}"
: "${MAISTER_TEST_EVIDENCE_DIR:?Isolation evidence directory is required}"

cores=("$MAISTER_TEST_POSTGRES_CORES_DIR"/*.core.gz)
if ((${#cores[@]} == 0)); then
  printf 'No PostgreSQL crash core was preserved. See the fixture log for capture errors.\n'
  exit 0
fi

for core in "${cores[@]}"; do
  prefix="${core%.core.gz}"
  image_id=$(cat "$prefix.image")
  if [[ ! "$image_id" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    printf 'Invalid PostgreSQL image ID in %s\n' "$prefix.image" >&2
    exit 1
  fi
  platform=$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image_id")
  base_image="maister-postgres-backtrace-base:${image_id#sha256:}"
  debug_image="maister-postgres-backtrace:${image_id#sha256:}"

  docker tag "$image_id" "$base_image"
  docker build --platform "$platform" --tag "$debug_image" --build-arg "BASE=$base_image" - <<'DOCKERFILE'
ARG BASE
FROM ${BASE}
RUN set -eu; \
  postgres=/usr/lib/postgresql/16/bin/postgres; \
  executable_hash="$(sha256sum "$postgres")"; \
  version="$(dpkg-query -W -f='${Version}' postgresql-16)"; \
  architecture="$(dpkg --print-architecture)"; \
  apt-get update; \
  apt-get install -y --no-install-recommends gdb binutils curl ca-certificates; \
  curl --fail --silent --show-error --retry 2 \
    "https://apt.postgresql.org/pub/repos/apt/pool/main/p/postgresql-16/postgresql-16-dbgsym_${version}_${architecture}.deb" \
    --output /tmp/postgres-dbgsym.deb; \
  dpkg-deb -x /tmp/postgres-dbgsym.deb /; \
  build_id="$(readelf -n "$postgres" | awk '/Build ID:/ { print $3; exit }')"; \
  test -n "$build_id"; \
  test -s "/usr/lib/debug/.build-id/$(printf '%.2s' "$build_id")/${build_id#??}.debug"; \
  printf '%s\n' "$executable_hash" | sha256sum -c -; \
  rm /tmp/postgres-dbgsym.deb
DOCKERFILE

  # GDB may include the process command line in its banner. Only allow stack
  # frames, the signal and version metadata into the upload directory.
  docker run --rm --platform "$platform" --network none \
    --mount "type=bind,src=$core,dst=/postgres.core.gz,readonly" \
    --entrypoint /bin/sh "$debug_image" -ec '
      postgres=/usr/lib/postgresql/16/bin/postgres
      gzip -dc /postgres.core.gz > /tmp/postgres.core
      printf "postgres=%s\n" "$(dpkg-query -W -f=\${Version} postgresql-16)"
      readelf -n "$postgres" | awk "/Build ID:/ { print; exit }"
      timeout 20s gdb --batch --nx --quiet \
        -iex "set auto-load off" -iex "set debuginfod enabled off" \
        -ex "set print frame-arguments none" \
        -ex "printf \"MAISTER POSTGRES BACKTRACE\\n\"" -ex "bt 40" \
        "$postgres" /tmp/postgres.core
    ' > "$prefix.gdb" 2>&1

  report="$MAISTER_TEST_EVIDENCE_DIR/postgres-backtrace-${prefix##*/}.txt"
  {
    printf 'image=%s\nplatform=%s\n' "$image_id" "$platform"
    LC_ALL=C awk '
      /^postgres=|^[[:space:]]*Build ID:|^Program terminated with signal/ { print }
      /^MAISTER POSTGRES BACKTRACE$/ { in_backtrace = 1 }
      in_backtrace && /^#[0-9]+[[:space:]]/ {
        sub(/ \([^()]*\)/, "")
        print
      }
    ' "$prefix.gdb"
  } > "$report"
  if ! grep -Eq '^#[0-9]+[[:space:]]+.*[[:space:]](at|from)[[:space:]]' "$report"; then
    printf 'GDB produced no symbolized stack frames for %s\n' "${prefix##*/}" >&2
    exit 1
  fi
  rm -f "$core" "$prefix.image" "$prefix.gdb"
done
