#!/bin/sh
set -eu
if [ "$#" -ne 7 ]; then
  exit 64
fi
/usr/bin/install -d -o root -g wheel -m 0755 /private/var/run/maister-supervisor
exec "$@"
