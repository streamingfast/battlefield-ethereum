root_dir="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"

firehose_data_dir="${FIREHOSE_DATA_DIR:-"$root_dir/.firehose-data"}"

private_key_to_fund="${PRIVATE_KEY_TO_FUND:-"0x52e1cc4b9c8b4fc9b202adf06462bdcc248e170c9abd56b2adb84c8d87bee674"}"
# FIXME: Ideally we would derive the address from the private key to fund directly, for now, they must both match
address_to_fund="${ADDRESS_TO_FUND:-"0x821b55d8abe79bc98f05eb675fdc50dfe796b7ab"}"

monad_devnet_genesis_private_key="${MONAD_DEVNET_GENESIS_PRIVATE_KEY:-"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"}"

fireeth="${FIREETH_BINARY:-fireeth}"
geth="${GETH_BINARY:-geth}"
nitro="${NITRO_BINARY:-nitro}"
seid="${SEID_BINARY:-seid}"
bor="${BOR_BINARY:-bor}"
reth="${RETH_BINARY:-reth}"
reth_bsc="${RETH_BSC_BINARY:-reth-bsc}"
morph_reth="${MORPH_RETH_BINARY:-morph-reth}"
op_node="${OP_NODE_BINARY:-op-node}"
op_geth="${OP_GETH_BINARY:-op-geth}"
op_reth="${OP_RETH_BINARY:-op-reth}"
world_chain="${WORLD_CHAIN_BINARY:-world-chain}"
besu="${BESU_BINARY:-besu}"
arc_node="${ARC_NODE_BINARY:-arc-node-execution}"
base_reth_node="${BASE_RETH_NODE_BINARY:-base-reth-node}"
base_consensus="${BASE_CONSENSUS_BINARY:-base-consensus}"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# Usage: run_fireeth <first_streamable_block> <node_binary> <node_args>
run_fireeth() {
  if [[ $# -lt 3 ]]; then
    lib_error "Wrong method call 'run_fireeth <first_streamable_block> <node_binary> <node_args>'"
  fi

  first_streamable_block="$1"; shift
  node_binary="$1"; shift
  node_args="$1"; shift

  data_dir="$firehose_data_dir"

  if [[ -d "$data_dir" ]]; then
    rm -rf "$data_dir"
  fi

  "$fireeth" \
    start \
    reader-node,relayer,merger,firehose,substreams-tier1,substreams-tier2 \
    -c '' \
    -d "$data_dir" \
    --advertise-chain-name=battlefield \
    --common-first-streamable-block=${first_streamable_block} \
    --reader-node-path="$node_binary" \
    --reader-node-arguments="$node_args" \
    --firehose-grpc-listen-addr="localhost:8089" \
    --substreams-tier1-block-type="sf.ethereum.type.v2.Block" $@ &
  local fireeth_pid=$!

  # Stopping the launcher stops the whole stack: the signal is forwarded to fireeth, which shuts
  # down its reader node. Without this, `kill <launcher pid>` leaves fireeth and the node running.
  trap "kill -s TERM $fireeth_pid 2> /dev/null" TERM INT

  local exit_code=0
  wait "$fireeth_pid" || exit_code=$?
  # A trapped signal interrupts the first wait, this one lasts until fireeth has shut down.
  if kill -0 "$fireeth_pid" 2> /dev/null; then
    exit_code=0
    wait "$fireeth_pid" || exit_code=$?
  fi

  return $exit_code
}

# force_devnet_finality makes fireeth keep each block's LIB at most 10 blocks behind it, through
# firehose-core's FORCE_FINALITY_AFTER_BLOCKS. It is for devnets whose node reports no finality:
# their LIB trails the head by 200 blocks, so Firehose would serve nothing before block 300 and
# each block would wait 200 more blocks to become final.
force_devnet_finality() {
  export FORCE_FINALITY_AFTER_BLOCKS="${FORCE_FINALITY_AFTER_BLOCKS:-10}"
}

check_docker() {
    if ! command -v "docker" &> /dev/null; then
        echo "The 'docker' command is required for this script, please install it"
        echo "by following instructions at https://docs.docker.com/get-docker/"
        exit 1
    fi
    if [[ -n "$1" ]]; then
        container_name="$1"
        found_container="$(find_docker_by_name_ends_with "$container_name")"

        if [[ "$found_container" == "" ]]; then
            ERR="You should run the appropriate Docker Compose recipe first"
            [[ -n "$2" ]] && ERR="$2"
            echo "Docker container '$container_name' is not running. $ERR"
            exit 1
        fi
    fi
}

find_docker_by_name_ends_with() {
    if [[ -n "$1" ]]; then
        echo "$(docker ps --format '{{.Names}}' | grep "$1$" | head -n1)"
    else
        lib_error "Wrong method call 'find_docker_by_name_ends_with \"<name_suffix>\"'"
    fi
}

check_fireeth() {
  if ! command -v "$fireeth" &> /dev/null; then
    echo "The '$fireeth' binary could not be found, you can install it through one of those means:"
    echo ""
    echo "- By running 'brew install streamingfast/tap/firehose-ethereum' on Mac or Linux system (with Homebrew installed)"
    echo "- By building it from source cloning https://github.com/streamingfast/firehose-ethereum.git and then 'go install ./cmd/fireeth'"
    echo "- By downloading a pre-compiled binary from https://github.com/streamingfast/firehose-ethereum/releases"
    exit 1
  fi
}

wait_geth_up() {
    endpoint="$1"

    i=0
    max_attempts=15

    # The ending space is on-purpose
    printf "Waiting for Geth to be ready at $endpoint "
    while true; do
        i=$((i+1))
        if [[ $i -gt $max_attempts ]]; then
            echo
            echo "Failed to connect to node after $max_attempts attempts"
            exit 1
        fi
        curl --connect-timeout 1 "$endpoint" -sS -X POST --data '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' -H "content-type: application/json" --fail &> /dev/null && break
        sleep 1
        printf "."
    done

    # The leading space is on-purpose
    printf " now up and running\n"
    return 0
}

# usage: wait_rpc_block_at_least <rpc_url> <block_number> [<timeout_seconds>]
#
# Waits until the node at <rpc_url> reports a head block at or past <block_number>. Returns 1
# after <timeout_seconds> (default 300) so callers fail with a message instead of hanging.
wait_rpc_block_at_least() {
  local endpoint="$1" target="$2" timeout="${3:-300}"
  local deadline=$((SECONDS + timeout)) hex=""

  printf "Waiting for block #%d at %s " "$target" "$endpoint"
  while true; do
    hex="$(curl --connect-timeout 1 -sS -X POST -H "content-type: application/json" \
      --data '{"jsonrpc":"2.0","method":"eth_blockNumber","params":[],"id":1}' "$endpoint" 2> /dev/null \
      | sed -n 's/.*"result":"\(0x[0-9a-fA-F]*\)".*/\1/p')"

    if [[ -n "$hex" ]] && (( hex >= target )); then
      printf " reached #%d\n" "$((hex))"
      return 0
    fi

    if (( SECONDS >= deadline )); then
      echo ""
      echo "Block #$target was not reached at $endpoint within ${timeout}s (last head: ${hex:-no answer})"
      return 1
    fi

    sleep 1
    printf "."
  done
}

check_geth() {
  if ! command -v "$geth" &> /dev/null; then
    echo "The '$geth' binary could not be found, you can install it with:"
    echo ""
    echo "- go install github.com/streamingfast/go-ethereum/cmd/geth@latest"
    echo ""
    echo "> *Note* Install the correct version for the chain you want to test against, see the README for more information"
    exit 1
  fi
  if [[ -n "$1" ]]; then
      if ! geth --help |grep -q "$1"; then
          echo "Your geth version is not compatible with '$1' Chain (grepping the string '$1' in 'geth --help' output)"
          exit 1
      fi
  fi
}

check_reth_bsc() {
    if ! command -v "$reth_bsc" &> /dev/null; then
        echo "The 'reth-bsc' binary is required for this script. Set RETH_BSC_BINARY to the"
        echo "path of a Firehose-instrumented reth-bsc build (streamingfast/reth-bsc, branch"
        echo "firehose/0.1.x)."
        exit 1
    fi
}

check_morph_reth() {
  if ! command -v "$morph_reth" &> /dev/null; then
    echo "The '$morph_reth' binary could not be found. Build the Firehose-enabled Morph Reth"
    echo "(streamingfast/morph-reth) and place it on your PATH as 'morph-reth', or set"
    echo "MORPH_RETH_BINARY=/path/to/morph-reth."
    exit 1
  fi
  if ! "$morph_reth" node --help | grep -q -- "--no-firehose"; then
    echo "Your '$morph_reth' binary has no '--no-firehose' flag, it is not a Firehose-instrumented build"
    exit 1
  fi
}

check_arc_node() {
  if ! command -v "$arc_node" &> /dev/null; then
    echo "The '$arc_node' binary could not be found, you can install it with:"
    echo ""
    echo "- cargo build --release --bin arc-node-execution, from streamingfast/arc-node-priv 'release/v0.x'"
    echo ""
    echo "> *Note* The private reth fork is fetched over SSH, so you may need"
    echo "> 'git config --global url.\"git@github.com:\".insteadOf \"https://github.com/\"'"
    exit 1
  fi
  if ! "$arc_node" node --help | grep -q -- "--firehose"; then
    echo "Your '$arc_node' binary has no '--firehose' flag, it is not a Firehose-instrumented build"
    exit 1
  fi
}

check_base_reth_node() {
  if ! command -v "$base_reth_node" &> /dev/null; then
    echo "The '$base_reth_node' binary could not be found, build it from our fork:"
    echo ""
    echo "- git clone -b release/1.x https://github.com/streamingfast/base.git"
    echo "- cd base && cargo build --release --package base-reth-node --bin base-reth-node --package base-consensus --bin base-consensus"
    echo ""
    echo "Then put target/release on your PATH or set BASE_RETH_NODE_BINARY and BASE_CONSENSUS_BINARY."
    exit 1
  fi
}

check_base_consensus() {
  if ! command -v "$base_consensus" &> /dev/null; then
    echo "The '$base_consensus' binary could not be found, it is built with base-reth-node, see"
    echo "'./scripts/run_firehose_base_devnet.sh --help'. Set BASE_CONSENSUS_BINARY to its path."
    exit 1
  fi
}

check_reth_firehose_tracer() {
  if ! command -v "$reth" &> /dev/null; then
    echo "The '$reth' binary could not be found, you can install it with:"
    echo ""
    echo "- Download from https://firehose.streamingfast.io/firehose/overview/chains and place as 'reth' on PATH"
    echo ""
    echo "> *Note* Install the correct version for the chain you want to test against, see the README for more information"
    exit 1
  fi
  if [[ -n "$1" ]]; then
      if ! "$reth" --help | grep -q "$1"; then
          echo "Your $reth version is not compatible with '$1' Chain (grepping the string '$1' in '$reth --help' output)"
          exit 1
      fi
  fi
}

check_bor() {
  if ! command -v "$bor" &> /dev/null; then
    echo "The '$bor' binary could not be found, you can install it with:"
    echo ""
    echo "- make bor"
    echo ""
    echo "> *Note* Install the correct version for the chain you want to test against, see the README for more information"
    exit 1
  fi
}

# Karst (the OP devnet's fork) needs op-node v1.19.1 or later.
op_node_min_version="1.19.1"
op_node_install_version="v1.19.11"

check_op_node() {
  local problem=""
  if ! command -v "$op_node" &> /dev/null; then
    problem="The '$op_node' binary could not be found."
  else
    local version
    version="$("$op_node" --version 2>/dev/null | grep -oE 'v[0-9]+\.[0-9]+\.[0-9]+' | head -n1)"
    if [[ -z "$version" ]] || ! version_at_least "${version#v}" "$op_node_min_version"; then
      problem="The '$op_node' binary reports version '${version:-unknown}', v$op_node_min_version or later is required for Karst."
    fi
  fi

  if [[ -n "$problem" ]]; then
    echo "$problem Install op-node $op_node_install_version on your PATH (or set OP_NODE_BINARY):"
    echo ""
    echo "- Linux (amd64), copy it out of the official image:"
    echo "    docker create --name op-node-bin us-docker.pkg.dev/oplabs-tools-artifacts/images/op-node:$op_node_install_version"
    echo "    docker cp op-node-bin:/usr/local/bin/op-node \"\$(go env GOPATH)/bin/op-node\" && docker rm op-node-bin"
    echo ""
    echo "- macOS or other platforms, build it from source (needs 'just' and 'yq'):"
    echo "    git clone --depth 1 --branch op-node/$op_node_install_version https://github.com/ethereum-optimism/optimism.git"
    echo "    cd optimism && just build-superchain-go"
    echo "    cd op-node && just op-node && cp ./bin/op-node \"\$(go env GOPATH)/bin/\""
    exit 1
  fi
}

# usage: version_at_least <version> <minimum>, both as MAJOR.MINOR.PATCH without a leading 'v'
version_at_least() {
  [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" == "$2" ]]
}

check_op_geth() {
  if ! command -v "$op_geth" &> /dev/null; then
    echo "The '$op_geth' binary could not be found, install required"
    echo "binary from our fork."
    echo ""
    echo "- git clone https://github.com/streamingfast/go-ethereum.git"
    echo "- cd go-ethereum"
    echo "- go build -o \`go env GOPATH\`/bin/op-geth ./cmd/geth"
    echo ""
    echo "> *Note* Install the correct version for the chain you want to test against, see the README for more information"
    exit 1
  fi
}

check_op_reth() {
  if ! command -v "$op_reth" &> /dev/null; then
    echo "The '$op_reth' binary could not be found, install the firehose-enabled"
    echo "Op Stack Reth execution client."
    echo ""
    echo "- Download the Firehose-instrumented op-reth from https://firehose.streamingfast.io/firehose/overview/chains"
    echo "  and place it as 'op-reth' on your PATH (or set OP_RETH_BINARY=/path/to/op-reth)"
    echo ""
    echo "> *Note* Install the correct version for the chain you want to test against, see the README for more information"
    exit 1
  fi
}

check_nitro() {
  if ! command -v "$nitro" &> /dev/null; then
    echo "The '$nitro' binary could not be found, install the firehose-enabled"
    echo "Arbitrum Nitro execution client from our fork."
    echo ""
    echo "- Download the Firehose-instrumented nitro from https://firehose.streamingfast.io/firehose/overview/chains"
    echo "  and place it as 'nitro' on your PATH (or set NITRO_BINARY=/path/to/nitro)"
    echo ""
    echo "> *Note* Install the correct version for the chain you want to test against, see the README for more information"
    exit 1
  fi
}

check_seid() {
  if ! command -v "$seid" &> /dev/null; then
    echo "The '$seid' binary could not be found, you can install it with:"
    echo ""
    echo "- go install github.com/streamingfast/sei-chain/cmd/seid@latest"
    exit 1
  fi
}

check_besu() {
  if ! command -v "$besu" &> /dev/null; then
    echo "The '$besu' binary could not be found, you can build it from the StreamingFast Besu repository:"
    echo ""
    echo "Prerequisites:"
    echo "- Java 21 (required, Java 22+ is incompatible with Gradle 8.7)"
    echo "- Git (for cloning the repository)"
    echo ""
    echo "Java installation:"
    echo "- Ubuntu/Debian: sudo apt install openjdk-21-jdk"
    echo "- macOS: brew install openjdk@21 && export PATH=\"/opt/homebrew/opt/openjdk@21/bin:\$PATH\""
    echo "- Windows: Download from https://adoptium.net/ (Temurin JDK 21)"
    echo ""
    echo "Build from source:"
    echo "- git clone https://github.com/streamingfast/besu.git"
    echo "- cd besu && ./gradlew installDist -x test"
    echo "- Binary is at build/install/besu/bin/besu"
    exit 1
  fi
}

check_jq() {
  if ! command -v "jq" &> /dev/null; then
    echo "The 'jq' command is required for this script, please install it"
    echo "by following instructions at https://jqlang.github.io/jq/download"
    exit 1
  fi
}

check_sd() {
  if ! command -v "sd" &> /dev/null; then
    echo "The 'sd' command is required for this script, please install it"
    echo "by following instructions at https://github.com/chmln/sd?tab=readme-ov-file#installation"
    exit 1
  fi
}

check_monad() {
  if ! command -v "monad" &> /dev/null; then
    echo ""
    echo "The 'monad' binary could not be found."
    echo ""
    exit 1
  fi
}

# usage: check_builder_playground [opstack]
#
# With 'opstack', also checks that the Op Stack recipe can run op-reth as the sequencer and
# activate Karst, which only the StreamingFast fork does.
check_builder_playground() {
  local problem=""
  if ! command -v builder-playground &> /dev/null; then
    problem="The 'builder-playground' command is required for this script."
  elif [[ "$1" == "opstack" ]] && ! builder-playground cook opstack --help 2>&1 | grep -q -- "--enable-karst"; then
    problem="The 'builder-playground' on your PATH has no '--enable-karst' flag on its 'opstack' recipe."
  fi

  if [[ -n "$problem" ]]; then
    echo "$problem"
    echo ""
    echo "Install the StreamingFast fork: upstream's L1 ignores '--block-time' and runs 12s slots"
    echo "(https://github.com/flashbots/builder-playground/pull/417), and its Op Stack recipe cannot"
    echo "run op-reth as the sequencer nor activate Karst:"
    echo ""
    echo "  git clone -b v0.3.3-sf2 https://github.com/streamingfast/builder-playground.git"
    echo "  cd builder-playground && go install ."
    exit 1
  fi
}

check_cast() {
  # Check Cast (part of Foundry)
  if ! command_exists cast; then
      missing_deps+=("cast")
      echo "❌ Cast (Foundry) is not installed"
      echo "   Install with:"
      echo "   curl -L https://foundry.paradigm.xyz | bash"
      echo "   foundryup"
  fi
}

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

# usage: check_env <name> [<message_if_unset>]
check_env() {
  name="$1"
  message_if_unset="$2"

  if [[ -z "${!name}" ]]; then
    echo "Error: The environment variable '$name' is required"
    if [[ -n "$message_if_unset" ]]; then
      echo "$message_if_unset"
    fi
    exit 1
  fi
}

# usage <name> <pid> <parent_pid> [<process_log>]
monitor_child_process() {
  name=$1
  pid=$2
  parent_pid=$3
  process_log=

  if [[ $# -gt 3 ]]; then
    process_log=$4
  fi

  while true; do
    if ! kill -0 $pid &> /dev/null; then
      sleep 2

      # If parent is not running, exit, nothing else to do (since our monitored process is also dead)
      if ! ps -p $parent_pid > /dev/null; then
        exit
      fi

      echo "Process $name ($pid) died, exiting parent"
      if [[ "$process_log" != "" ]]; then
        echo "Last 50 lines of log"
        tail -n 50 $process_log

        echo
        echo "See full logs with 'less `relative_path "$process_log"`'"
      fi

      kill -s TERM $parent_pid &> /dev/null
      exit 0
    fi

    sleep 1

    # If parent is not running, terminate the child and exit
    if ! ps -p $parent_pid > /dev/null; then
      kill -s TERM $pid &> /dev/null
      exit
    fi
  done
}

relative_path() {
  if [[ $1 =~ /* ]]; then
    # Works only if path is already absolute and do not contain ,
    echo "$1" | sed s,$PWD,.,g
  else
    # Print as-is
    echo $1
  fi
}

ensure_parent_runs() {
  if ! ps -p $1 > /dev/null; then
    exit
  fi
}

usage_error() {
  if [[ $# -gt 0 ]]; then
    echo "Error: $1"
  fi

  usage
  exit 1
}

kill_pid() {
  pid=$1

  if [[ $pid != "" ]]; then
    kill -s TERM $pid &> /dev/null || true
    wait "$pid" &> /dev/null
  fi
}

lib_error() {
  if [[ $# -gt 0 ]]; then
    echo "Internal Error: $1"
  fi

  exit 1
}

check_world_chain() {
  if ! command -v "$world_chain" &> /dev/null; then
    echo "The '$world_chain' binary could not be found, install required binary from our fork:"
    echo ""
    echo "- git clone -b release/v2.x-fh https://github.com/streamingfast/world-chain.git"
    echo "- cd world-chain"
    echo "- cargo build --release -p world-chain   # needs rustc 1.95.0+"
    echo "- cp target/release/world-chain \"\`go env GOPATH\`/bin/\" # or anywhere on PATH"
    echo ""
    echo "You can also point the WORLD_CHAIN_BINARY environment variable to the binary."
    exit 1
  fi
}
