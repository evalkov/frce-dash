#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
for candidate in /opt/homebrew/bin/python3 /usr/local/bin/python3 "$(command -v python3 || true)"; do
  if [ -x "$candidate" ] && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 11))'; then
    exec "$candidate" -m frce_dashboard launch "$@"
  fi
done
echo 'FRCE Dashboard requires Python 3.11 or newer.' >&2
exit 1
