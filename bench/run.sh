#!/bin/sh
# Run the server-tick bench in release mode: bench/run.sh [HIRSEL]
# PACKAGE_STORE names a package store to read instead of the default one.
set -eu
HIRSEL=${1:-hirsel}
cd "$(dirname "$0")/.."
trap 'rm -f netcode-bench' EXIT
"$HIRSEL" build bench --frozen ${PACKAGE_STORE:+--package-store "$PACKAGE_STORE"} --release --grant Clock --grant Stdout -o netcode-bench
./netcode-bench
