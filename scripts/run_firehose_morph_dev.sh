#!/usr/bin/env bash

set -e

ROOT="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
source "$ROOT/lib.sh"

main() {
  check_fireeth
  check_morph_reth

  echo "Running Morph Reth dev node with Firehose tracer activated via 'fireeth'"
  FIREHOSE_VERSION="3.1" run_fireeth 0 "bash" "$ROOT/morph_dev/wrapped_morph_dev.sh" "$@"
}

usage() {
  echo "Usage: $0"
  echo ""
  echo "Runs a Morph Reth dev node with the Firehose tracer activated using version 3.1."
}

main "$@"
