#!/usr/bin/env bash
set -euo pipefail
set -x

# The hosted runner recipe is Intel-only. Local ARM qualification uses its own
# container runtime and never invokes this script.
if test "$(uname -s)" != Darwin || test "$(uname -m)" != x86_64; then
  printf 'Hosted isolation runtime requires Darwin/x86_64; got %s/%s. Local ARM uses its existing runtime.\n' "$(uname -s)" "$(uname -m)" >&2
  exit 1
fi
: "${RUNNER_TEMP:?GitHub runner temporary directory is required}"
: "${GITHUB_ENV:?GitHub environment file is required}"
: "${GITHUB_PATH:?GitHub path file is required}"

runtime_dir="$RUNNER_TEMP/maister-isolation-runtime"
mkdir -p "$runtime_dir/bin"
export COLIMA_HOME="$runtime_dir/colima"
export LIMA_HOME="$runtime_dir/lima"
# Colima 0.10.3 honors COLIMA_HOME only when it already exists, and honors an
# ambient LIMA_HOME independently. Own both locations before its first call.
mkdir -p "$COLIMA_HOME" "$LIMA_HOME"
# Lima 2.3.1 checks the resolved home plus its longest SSH socket name and
# rejects paths of 104 bytes or more on Darwin. Check before any downloads.
node -e '
  const { realpathSync } = require("node:fs");
  const { join } = require("node:path");
  const socket = join(realpathSync(process.argv[1]), "colima-maister-s52", "ssh.sock.1234567890123456");
  const bytes = Buffer.byteLength(socket);
  if (bytes >= 104) {
    process.stderr.write(`Lima 2.3.1 SSH socket path must be shorter than 104 bytes: received ${bytes} bytes at ${socket}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`colima_profile=maister-s52 lima_longest_socket=${socket} socket_path_bytes=${bytes} maximum_exclusive_bytes=104\n`);
  }
' "$LIMA_HOME"
export PATH="$runtime_dir/bin:$PATH"
printf '%s\n' "$runtime_dir/bin" >> "$GITHUB_PATH"
printf 'COLIMA_HOME=%s\n' "$COLIMA_HOME" >> "$GITHUB_ENV"
printf 'LIMA_HOME=%s\n' "$LIMA_HOME" >> "$GITHUB_ENV"

curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 180 \
  https://github.com/abiosoft/colima/releases/download/v0.10.3/colima-Darwin-x86_64 \
  --output "$runtime_dir/bin/colima"
printf '%s  %s\n' \
  3082737fe8a98afda11cba7d9a20b6e56fe80c6153464beda04bec630758770b \
  "$runtime_dir/bin/colima" | shasum -a 256 --check
chmod +x "$runtime_dir/bin/colima"
curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 180 \
  https://github.com/lima-vm/lima/releases/download/v2.3.1/lima-2.3.1-Darwin-x86_64.tar.gz \
  --output "$runtime_dir/lima.tar.gz"
printf '%s  %s\n' \
  56a2c9f6a78267d333ebd48da3e254898dc5dce81eb16757e8908404de909baf \
  "$runtime_dir/lima.tar.gz" | shasum -a 256 --check
tar -xzf "$runtime_dir/lima.tar.gz" -C "$runtime_dir"
# Intel runners can trigger lengthy source builds when Homebrew drops a bottle.
# Extract only the two job-local tools from verified binaries.
curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 180 \
  https://download.docker.com/mac/static/stable/x86_64/docker-cli_29.10.1.tgz \
  --output "$runtime_dir/docker-cli.tgz"
printf '%s  %s\n' \
  8d8858a06dd5acf89aec39b8dd6754cc657648a8f50263adfef0971df63ab925 \
  "$runtime_dir/docker-cli.tgz" | shasum -a 256 --check
tar -xzOf "$runtime_dir/docker-cli.tgz" bin/docker > "$runtime_dir/bin/docker"

# Homebrew/core coreutils 9.11's Sonoma Intel gtimeout links only libSystem.
# GHCR accepts Homebrew's public anonymous pull header for this bottle.
coreutils_sha256=8b7880f72dbbcebbeb2205dcd89c1b080c37348f4b88c0bae97ba27d7cd8ff9f
curl --fail --location --retry 5 --retry-all-errors --connect-timeout 30 --max-time 180 --header 'Authorization: Bearer QQ==' \
  "https://ghcr.io/v2/homebrew/core/coreutils/blobs/sha256:$coreutils_sha256" \
  --output "$runtime_dir/coreutils.tar.gz"
printf '%s  %s\n' "$coreutils_sha256" "$runtime_dir/coreutils.tar.gz" | shasum -a 256 --check
tar -xzOf "$runtime_dir/coreutils.tar.gz" coreutils/9.11/bin/gtimeout > "$runtime_dir/bin/gtimeout"
chmod +x "$runtime_dir/bin/docker" "$runtime_dir/bin/gtimeout"
colima version
limactl --version
docker --version
gtimeout --version
printf 'profile=maister-s52\n' > "$runtime_dir/maister-s52.start-attempted"
# Allocate 2 of the 4 Intel host vCPUs to the VZ guest (Colima's default) so
# boot/preflight stay well inside budget without starving the macOS host.
start=(colima --profile maister-s52 start
  --runtime docker --vm-type vz --mount-type virtiofs
  --cpu 2 --memory 6 --disk 20 --dns 1.1.1.1)

# Retry only a DHCP stall, a stalled mid-start Docker VM restart, or a transient
# image download failure before READY.
boot_log="$runtime_dir/colima-start.log"
# Cold Docker provisioning can require two VZ boots. Share the 540 + 45 + 240
# second budget if Lima exits before the first start exhausts its allowance.
boot_deadline=$((SECONDS + 540 + 45 + 240))
if ! gtimeout --signal=TERM --kill-after=10s 540s "${start[@]}" 2>&1 | tee "$boot_log"; then
  statuses=("${PIPESTATUS[@]}")
  if test "${statuses[1]}" -ne 0; then exit "${statuses[1]}"; fi
  recovery=(240s "${start[@]}")
  if test "${statuses[0]}" -eq 124 && awk '
    /Failed to wait for the guest SSH server/ && /dhcp\/leases.*context deadline exceeded/ { stalled = 1 }
    /READY\. Run/ { stalled = 0 }
    END { exit !stalled }
  ' "$boot_log"; then
    printf '::warning::Lima timed out waiting for guest DHCP and SSH. Restarting the job-owned Colima profile once.\n' >&2
    gtimeout --signal=TERM --kill-after=10s 45s colima --profile maister-s52 stop --force
  elif test "${statuses[0]}" -eq 1 && awk '
    /READY\. Run/ { ready = 1 }
    /Failed to wait for the guest SSH server/ && /dhcp\/leases.*context deadline exceeded/ { phase = "waiting" }
    phase == "waiting" && /Driver stopped due to error:.*dhcp\/leases.*context deadline exceeded/ { phase = "stopped" }
    phase == "stopped" && /level=fatal.*exiting, status=\{Running:false .*Exiting:true / { phase = "exited" }
    END { exit (ready || phase != "exited") }
  ' "$boot_log"; then
    # Lima already shut down the guest. Its first successful boot will still
    # need a second boot to establish Docker group membership.
    remaining=$((boot_deadline - SECONDS))
    if test "$remaining" -le 0; then exit "${statuses[0]}"; fi
    if test "$remaining" -gt 540; then remaining=540; fi
    printf '::warning::Lima exited after a DHCP deadline. Resuming the stopped Colima profile once within %s seconds.\n' "$remaining" >&2
    recovery=("${remaining}s" "${start[@]}")
  elif test "${statuses[0]}" -eq 124 && awk '
    /READY\. Run/ { phase = "ready" }
    phase == "ready" && /starting \.\.\..*context=docker/ { phase = "docker" }
    phase == "docker" && /Sending SIGINT to hostagent/ { phase = "stopping" }
    phase == "stopping" && /Using the existing instance/ { phase = "restarting" }
    END { exit (phase != "restarting") }
  ' "$boot_log"; then
    printf '::warning::Colima timed out restarting its guest during Docker startup. Resuming the provisioned profile once.\n' >&2
    # Preserve Docker group membership on disk. A fresh profile would need
    # both boots again. Let the warm start use any unused stop time.
    recovery=(285s bash -exc '
      gtimeout --signal=TERM --kill-after=10s 45s colima --profile maister-s52 stop --force
      exec "$@"
    ' bash "${start[@]}")
  elif test "${statuses[0]}" -eq 1 && awk '
    /error during image download/ && /connection reset by peer|connection timed out|i\/o timeout|TLS handshake timeout/ { interrupted = 1 }
    /READY\. Run/ { ready = 1 }
    END { exit !(interrupted && !ready) }
  ' "$boot_log"; then
    printf '::warning::Colima guest image transfer failed before boot. Retrying the job-owned profile once.\n' >&2
  else
    exit "${statuses[0]}"
  fi
  gtimeout --signal=TERM --kill-after=10s "${recovery[@]}"
fi
status_json="$(colima --profile maister-s52 status --json)"
printf 'colima_status=%s\n' "$status_json"
socket_path="$(node -e '
  const { realpathSync } = require("node:fs");
  const { isAbsolute, join } = require("node:path");
  try {
    const status = JSON.parse(process.argv[1]);
    const uri = new URL(status.docker_socket);
    if (uri.protocol !== "unix:" || uri.hostname || !isAbsolute(uri.pathname))
      throw new Error("docker_socket must be an absolute unix URI");
    const socket = realpathSync(decodeURIComponent(uri.pathname));
    const expectedSocket = join(realpathSync(process.argv[2]), "maister-s52", "docker.sock");
    if (socket !== expectedSocket)
      throw new Error(`docker_socket must resolve to the job-owned profile socket: expected ${expectedSocket}, received ${socket}`);
    process.stdout.write(socket);
  } catch (error) {
    process.stderr.write(`Colima status has no usable docker_socket URI: ${error.message}\n`);
    process.exitCode = 1;
  }
' "$status_json" "$COLIMA_HOME")"
printf 'colima_profile=maister-s52 resolved_host_socket=%s vm_socket=/var/run/docker.sock\n' "$socket_path"
if ! test -S "$socket_path"; then
  printf 'Colima profile maister-s52 is ready but its reported Docker socket is missing: %s\n' "$socket_path" >&2
  exit 1
fi
printf 'colima_profile=maister-s52 guest_kernel=\n'
colima --profile maister-s52 ssh -- uname -a
printf 'colima_profile=maister-s52 guest_dns_file=/etc/resolv.conf\n'
colima --profile maister-s52 ssh -- cat /etc/resolv.conf
printf 'colima_profile=maister-s52 guest_dns_file=/etc/dnsmasq.d/01-colima.conf\n'
colima --profile maister-s52 ssh -- cat /etc/dnsmasq.d/01-colima.conf
export DOCKER_HOST="unix://$socket_path"
printf 'DOCKER_HOST=%s\n' "$DOCKER_HOST" >> "$GITHUB_ENV"
printf '%s\n' 'TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/var/run/docker.sock' >> "$GITHUB_ENV"
docker version
docker info --format '{{json .DriverStatus}}'
