#!/usr/bin/env bash

PARENT_PID=$$
ROOT="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && cd .. && pwd )"

source "$ROOT/lib.sh"

main() {
    data_dir="$(mktemp -d)"
    firehose_version=${FIREHOSE_VERSION:-"3.1"}

    # Every Morph hardfork is active from genesis. As on Morph mainnet, transaction fees go to the
    # fee vault while the block coinbase stays the zero address. The L1 blob base fee is zero, so
    # the L1 data fee is zero and gas buys match the Ethereum goldens.
    genesis_file="$ROOT/morph_dev/genesis.json"

    "$morph_reth" init --datadir="$data_dir" --chain="$genesis_file" 2> /dev/null

    # Non-default ports so this instance does not conflict with another local node.
    morph_reth_args=(
        "node"
        "--datadir=$data_dir"
        "--chain=$genesis_file"
        "--dev"
        "--dev.block-max-transactions=1"
        "--http.port=9545"
        "--ws.port=9546"
        "--authrpc.port=9551"
        "--port=30403"
        "--disable-discovery"
    )

    echo "Running local Morph Reth --dev chain"
    echo "Address to fund: $address_to_fund"
    echo "Morph Reth Binary: $morph_reth"
    echo "Morph Reth Version: $($morph_reth --version | head -n1)"
    echo "Firehose version: $firehose_version"
    echo "Command: $morph_reth ${morph_reth_args[@]}"
    echo ""

    exec "$morph_reth" ${morph_reth_args[@]}
}

main "$@"
