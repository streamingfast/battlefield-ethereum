import { expect } from "chai"
import { getGlobalSnapshotsTag } from "./lib/snapshots"
import {
  Contract,
  contractCall,
  contractCreation,
  defaultDeployerBalance,
  defaultGasLimit,
  deployAll,
  deployContract,
  deployStableContractCreator,
  getCreate2AddressHex,
  getCreateAddressHex,
  koContractCall,
  mustGetRpcBlock,
  sendEth,
  stableDeployerFunded,
} from "./lib/ethereum"
import { Suicidal, Calls, ContractSuicideNoConstructor__factory } from "../typechain-types"
import {
  SuicidalFactory,
  CallsFactory,
  owner,
  SuicideOnConstructorFactory,
  SuicideContractAsBeneficiary,
  SuicideContractAsBeneficiarySameTrx,
  TripleSuicideFactory,
} from "./global"
import hre from "hardhat"
import { eth, oneWei } from "./lib/money"
import { EIP, isBlockOnAmsterdamOrLater } from "./lib/chain_eips"
import {
  isAmsterdamActive,
  isArbitrum,
  isNetwork,
  isNetworkOneOf,
  isNetworkStartsWith,
  networkValue,
  dynamicGasLimit,
} from "./lib/network"
import { hexlify } from "ethers"
import { CallType } from "../pb/sf/ethereum/type/v2/type_pb"
import { fetchFirehoseTransactionAndBlock } from "./lib/firehose"
import { isSameAddress } from "./lib/addresses"

// Arbitrum Geth Dev Suicide Note (comment ref id 5564fd945748)
//
// Arbitrum Geth uses Firehose 3.0-beta tracer but using backwards compatibility mode
// generating Firehose 2.3 block model. However the tracer had a bug not correctly aligning
// with Firehose 2.3 model when dealing with balance change happening due to a selfdestruct
// withdraw.
//
// When a contracts suicide, if the contract had **no** balance, Firehose 2.3 model is
// not generating any `BalanceChange` in this situation because there is actually no balance
// change since there is no balance on the destructed contract.
//
// The bogus Arbitrum Geth model generates one in those cases where the old and new
// amount are the same, e.g. 0.

describe("Suicide", function () {
  let Suicidal1: Contract<Suicidal>
  let Suicidal2: Contract<Suicidal>
  let Calls: Contract<Calls>

  let callsGasLimit: number

  before(async function () {
    // Morph disables SELFDESTRUCT, so none of these Ethereum scenarios apply; test/morph.test.ts
    // checks how the rejected opcode is traced instead.
    if (isNetwork("morph-dev")) {
      this.skip()
    }

    // Computed here rather than at describe scope: dynamicGasLimit's Amsterdam-awareness reads
    // chainStaticInfo, which is only populated once the global before() hook (in global.ts) has
    // run, and describe-body code executes during mocha's collection phase, before any hook does.
    callsGasLimit = dynamicGasLimit(isNetwork("monad-dev") ? 30_000_000 : 3_500_000)

    await deployAll(
      async () => (Suicidal1 = await deployContract(owner, SuicidalFactory, [])),
      async () => (Suicidal2 = await deployContract(owner, SuicidalFactory, [])),
      async () => (Calls = await deployContract(owner, CallsFactory, [], { gasLimit: callsGasLimit })),
    )
  })

  it("Contract does not hold any Ether", async function () {
    let eipSnapshotOverrides: Record<string, EIP[]> = {}
    if (isNetwork("arbitrum-geth-dev")) {
      // Arbitrum when running under Cancun doesn't have have the actual bug referred
      // in comment 5564fd945748 as the code path is different and the bug doesn't
      // exist there.
      eipSnapshotOverrides = {
        cancun: ["eip6780"],
      }
    }

    await expect(contractCall(owner, Suicidal1.kill, [])).to.trxTraceEqualSnapshot(
      "suicide/contract_does_not_hold_any_ether.expected.json",
      {
        $suicidal1Contract: Suicidal1.addressHex,
      },
      {
        eipSnapshotOverrides,
      },
    )

    await expect(contractCall(owner, Suicidal1.kill, [])).to.trxTraceEqualSnapshot(
      "suicide/contract_does_not_hold_any_ether_already_killed.expected.json",
      {
        $suicidal1Contract: Suicidal1.addressHex,
      },
      {
        eipSnapshotOverrides: {
          cancun: ["eip6780"],
        },
      },
    )
  })

  it("Contract hold Ether", async function () {
    // Deliberate EVM gas-boundary test: it sets a fixed gas limit tuned to canonical EVM
    // intrinsic-gas accounting. ArbOS redefines intrinsic gas (L1-data component), so the tx is
    // rejected pre-inclusion rather than mined-then-reverted. Skip on Arbitrum until block v5.
    if (isArbitrum()) {
      this.skip()
    }
    await sendEth(owner, Suicidal2.address, oneWei, { gasLimit: 42000 })

    await expect(contractCall(owner, Suicidal2.kill, [])).to.trxTraceEqualSnapshot(
      "suicide/contract_does_hold_ether.expected.json",
      {
        $suicidal2Contract: Suicidal2.addressHex,
      },
    )
  })

  it("Create contract, kill it and try to call within same call", async function () {
    let Calls = await deployStableContractCreator(owner, CallsFactory, [], 2, 2, { gasLimit: callsGasLimit })
    let firstCreatedContract = getCreateAddressHex(Calls.address, 1)

    await expect(
      contractCall(owner, Calls.contractSuicideThenCall, [], { gasLimit: callsGasLimit }),
    ).to.trxTraceEqualSnapshot("suicide/create_contract_kill_it_and_try_to_call_within_same_call.expected.json", {
      $callsContract: Calls.addressHex,
      $firstCreatedContract: firstCreatedContract,
      $secondCreatedContract: getCreateAddressHex("0x" + firstCreatedContract, 1),
      $thirdCreatedContract: getCreateAddressHex("0x" + firstCreatedContract, 2),
    })
  })

  it("Create contract to fixed address (create2), kill it and try instantiate it again at same address", async function () {
    const salt = "0x736f6d652073616c740000000000000000000000000000000000000000000000"
    let createdContract = getCreate2AddressHex(Calls.addressHex, salt, ContractSuicideNoConstructor__factory)

    await expect(
      contractCall(owner, Calls.contractFixedAddressSuicideThenTryToCreateOnSameAddress, []),
    ).to.trxTraceEqualSnapshot("suicide/create_contract_to_fixed_address_kill_it.expected.json", {
      $callsContract: Calls.addressHex,
      $createdContract: createdContract,
    })

    await expect(
      contractCall(owner, Calls.contractFixedAddressSuicideThenTryToCreateOnSameAddress, []),
    ).to.trxTraceEqualSnapshot("suicide/create_contract_to_fixed_address_kill_it_while_already_killed.expected.json", {
      $callsContract: Calls.addressHex,
      $createdContract: createdContract,
    })
  })

  it("Contract created in trx and suicides in constructor", async function () {
    // On Amsterdam, gas estimation searches up to what the deployer can afford at the going
    // gas price; 0.01 ETH isn't enough headroom once EIP-8037 state gas inflates deployment
    // cost, so fund more generously there.
    const deployer = await stableDeployerFunded(owner, 1, isAmsterdamActive() ? eth(1) : defaultDeployerBalance)

    await expect(
      contractCreation(
        deployer,
        SuicideOnConstructorFactory,
        [],
        isNetwork("monad-dev") ? { gasLimit: defaultGasLimit } : {},
      ),
    ).to.trxTraceEqualSnapshot("suicide/create_contract_suicide_in_constructor.json", {
      $sender: deployer.address.toLowerCase().slice(2),
      $createdContract: getCreateAddressHex(deployer.address, 0),
    })
  })

  it("Contract and suicide beneficiary are the same", async function () {
    // Deliberate EVM gas-boundary test: it sets a fixed gas limit tuned to canonical EVM
    // intrinsic-gas accounting. ArbOS redefines intrinsic gas (L1-data component), so the tx is
    // rejected pre-inclusion rather than mined-then-reverted. Skip on Arbitrum until block v5.
    if (isArbitrum()) {
      this.skip()
    }
    // On Amsterdam, gas estimation searches up to what the deployer can afford at the going
    // gas price; 0.01 ETH isn't enough headroom once EIP-8037 state gas inflates deployment
    // cost, so fund more generously there.
    const deployer = await stableDeployerFunded(owner, 1, isAmsterdamActive() ? eth(1) : defaultDeployerBalance)
    const Contract = await deployContract(deployer, SuicideContractAsBeneficiary, [])

    await sendEth(owner, Contract.address, oneWei, { gasLimit: 45000 })

    // Arc rejects SELFDESTRUCT when the beneficiary is the contract itself
    // (`check_selfdestruct_accounts` in arc-node `crates/evm/src/opcode.rs` halts with Revert
    // on `source == target`), so the transaction is mined with status 0. The trace is still
    // produced and asserted, it just records a reverted call.
    const call = isNetwork("arc-dev")
      ? koContractCall(owner, Contract.killSelf, [])
      : contractCall(owner, Contract.killSelf, [])

    await expect(call).to.trxTraceEqualSnapshot("suicide/contract_and_suicide_beneficiary_are_the_same.json", {
      $sender: deployer.address.toLowerCase().slice(2),
      $createdContract: Contract.addressHex,
    })
  })

  it("Contract and suicide beneficiary are the same, in same trx", async function () {
    const Contract = await deployStableContractCreator(owner, SuicideContractAsBeneficiarySameTrx, [], 1, 1, {
      gasLimit: callsGasLimit,
    })
    const createdContract = getCreateAddressHex(Contract.address, 1)

    // See the note in the previous test: on Arc the SELFDESTRUCT reverts the transaction, so
    // the trace is a reverted one rather than the canonical suicide trace.
    const call = isNetwork("arc-dev")
      ? koContractCall(owner, Contract.execute, [], { value: oneWei })
      : contractCall(owner, Contract.execute, [], { value: oneWei })

    await expect(call).to.trxTraceEqualSnapshot(
      "suicide/contract_and_suicide_beneficiary_are_the_same_in_same_trx.json",
      {
        $contract: Contract.addressHex,
        $createdContract: createdContract,
      },
    )
  })

  it("Contract created in subcall suicides in its constructor", async function () {
    // Bor 2.8.0-beta and latest Optimism Geth has not yet rebased onto geth 1.17, so the
    // end-of-tx finalization hooks (code removals and nonce resets written to the root call
    // in sorted address order) that this test asserts on are not produced by the tracer yet.
    //
    // op-reth-devnet is intentionally NOT skipped here: Reth emits block v5 which differs a bit
    // and is expected to produce the end-of-tx finalization correctly, so this test is likely to
    // pass on op-reth-devnet. To be revisited once validated against a live op-reth devnet.
    if (isNetworkOneOf("polygon-dev", "op-geth-devnet")) {
      this.skip()
    }

    // Reproduces the pattern observed in Optimism trx 1be5b6c3...:
    //   root tx → wrapper.execute() (depth 0)
    //                → CREATE child (depth 1) — child constructor selfdestructs
    //
    // Because the create and the suicide happen in the same transaction, the child
    // is fully removed at end-of-tx (true on every fork: pre-Cancun by default,
    // post-Cancun via the EIP-6780 same-tx exception). Finalization writes the
    // nonce 1→0 reset to the root call.
    const CreateSuicideInSubcallFactory = await hre.ethers.getContractFactory("CreateSuicideInSubcall")
    const Wrapper = await deployStableContractCreator(owner, CreateSuicideInSubcallFactory, [], 1, 1, {
      gasLimit: callsGasLimit,
    })
    const childAddress = getCreateAddressHex(Wrapper.address, 1)

    const response = await contractCall(owner, Wrapper.execute, [], { gasLimit: callsGasLimit })
    const { trace } = await fetchFirehoseTransactionAndBlock(response)

    if (isNetwork("monad-dev")) {
      expect(trace.calls).to.have.length(3, "must have 3 calls: root + CREATE child + SELFDESTRUCT frame")
      const create = trace.calls[1]
      expect(create.callType).to.equal(CallType.CREATE)
      expect(isSameAddress(hexlify(create.address), childAddress)).to.be.true
      const destruct = trace.calls.filter((c) => c.suicide)
      expect(destruct).to.have.length(1, "must have exactly 1 SELFDESTRUCT frame")
      expect(isSameAddress(hexlify(destruct[0].caller), childAddress)).to.be.true
      return
    }

    // Root + wrapper.execute() + CREATE child
    expect(trace.calls).to.have.length(2, "must have 2 calls: root wrapper call + CREATE child")

    const rootCall = trace.calls[0]
    expect(rootCall.depth).to.equal(0, "first call must be the root call")

    const createCall = trace.calls[1]
    expect(createCall.callType).to.equal(CallType.CREATE, "second call must be a CREATE")
    expect(isSameAddress(hexlify(createCall.address), childAddress)).to.be.true
    expect(createCall.suicide).to.be.true

    // CREATE subcall: nonce 0→1 for the freshly created child
    const childNonceCreate = createCall.nonceChanges.find((nc) => isSameAddress(hexlify(nc.address), childAddress))
    expect(childNonceCreate, "CREATE subcall must record a nonce change for the child contract").to.not.be.undefined
    expect(childNonceCreate!.oldValue).to.equal(0n, "child nonce in CREATE subcall must start at 0")
    expect(childNonceCreate!.newValue).to.equal(1n, "child nonce in CREATE subcall must end at 1")

    // Root call: nonce 1→0 cleanup written during end-of-tx finalization
    const childNonceCleanup = rootCall.nonceChanges.find(
      (nc) => isSameAddress(hexlify(nc.address), childAddress) && nc.newValue === 0n,
    )

    if (isArbitrumBlockV3()) {
      // ArbOS (Firehose block v3) does not emit geth-1.17 end-of-tx finalization, so there is
      // no nonce 1→0 cleanup written to the root call. The self-destruct is instead represented
      // by the `suicide` flag on the CREATE subcall (asserted above). Validate that observed
      // shape: no child cleanup at the root, and the root only carries the sender's nonce bump.
      expect(childNonceCleanup, "ArbOS must not write a child nonce cleanup to the root call").to.be.undefined
      expect(
        rootCall.nonceChanges.every((nc) => !isSameAddress(hexlify(nc.address), childAddress)),
        "ArbOS root call must not record any nonce change for the suicided child",
      ).to.equal(true)
      return
    }

    expect(childNonceCleanup, "root call must record nonce 1→0 cleanup for the suicided child").to.not.be.undefined
    expect(childNonceCleanup!.oldValue).to.equal(1n)
    expect(childNonceCleanup!.newValue).to.equal(0n)
  })

  it("Create 3 contracts and suicide all in same transaction", async function () {
    // Bor 2.8.0-beta and latest Optimism Geth has not yet rebased onto geth 1.17, so the
    // end-of-tx finalization hooks (code removals and nonce resets written to the root call
    // in sorted address order) that this test asserts on are not produced by the tracer yet.
    //
    // op-reth-devnet is intentionally NOT skipped here: Reth emits block v5 which differs a bit
    // and is expected to produce the end-of-tx finalization correctly, so this test is likely to
    // pass on op-reth-devnet. To be revisited once validated against a live op-reth devnet.
    if (isNetworkOneOf("polygon-dev", "op-geth-devnet")) {
      this.skip()
    }

    const Factory = await deployStableContractCreator(owner, TripleSuicideFactory, [], 3, 1, {
      gasLimit: callsGasLimit,
    })
    const childAddrs = [
      getCreateAddressHex(Factory.address, 1),
      getCreateAddressHex(Factory.address, 2),
      getCreateAddressHex(Factory.address, 3),
    ]

    const response = await contractCall(owner, Factory.createAndDestroyThree, [], { gasLimit: callsGasLimit })
    const { trace } = await fetchFirehoseTransactionAndBlock(response)

    if (isNetwork("monad-dev")) {
      expect(trace.calls).to.have.length(10, "must have 10 calls: root + 3 CREATE + 3 kill + 3 SELFDESTRUCT frames")
      expect(trace.calls.filter((c) => c.callType === CallType.CREATE)).to.have.length(3)
      const destructs = trace.calls.filter((c) => c.suicide)
      expect(destructs).to.have.length(3, "must have exactly 3 SELFDESTRUCT frames")
      for (const call of destructs) {
        expect(childAddrs.some((a) => isSameAddress(a, hexlify(call.caller)))).to.be.true
      }
      return
    }

    // root + 3 CREATEs + 3 kill() calls
    expect(trace.calls).to.have.length(7, "must have 7 calls: root + 3 CREATE + 3 kill")

    const createCalls = trace.calls.filter((c) => c.callType === CallType.CREATE)
    expect(createCalls).to.have.length(3, "must have exactly 3 CREATE calls")

    const suicideCalls = trace.calls.filter((c) => c.suicide)
    expect(suicideCalls).to.have.length(3, "must have exactly 3 suicide calls")

    for (const call of suicideCalls) {
      const addr = hexlify(call.address)
      expect(childAddrs.some((a) => isSameAddress(a, addr))).to.be.true
    }

    // selfdestruct finalization writes code removals and nonce resets to the root call; verify
    // they are sorted by address (exercises statedb_hooked finalization sorting).
    const rootCall = trace.calls[0]

    const codeRemovals = rootCall.codeChanges.filter(
      (cc) => cc.newCode.length === 0 && childAddrs.some((a) => isSameAddress(a, hexlify(cc.address))),
    )
    const nonceResets = rootCall.nonceChanges.filter(
      (nc) => nc.newValue === 0n && childAddrs.some((a) => isSameAddress(a, hexlify(nc.address))),
    )

    if (isArbitrumBlockV3()) {
      // ArbOS (Firehose block v3) does not emit geth-1.17 end-of-tx finalization, so the root
      // call carries no code removals or nonce resets for the suicided children. The three
      // self-destructs are represented by the `suicide` flag on the kill subcalls (asserted
      // above). Validate that observed shape rather than the geth finalization.
      expect(codeRemovals).to.have.length(0, "ArbOS does not write end-of-tx code removals to the root call")
      expect(nonceResets).to.have.length(0, "ArbOS does not write end-of-tx nonce resets to the root call")
      return
    }

    expect(codeRemovals).to.have.length(3, "root call must have 3 code removals for child contracts")

    const codeRemovalAddrs = codeRemovals.map((cc) => hexlify(cc.address))
    expect(codeRemovalAddrs).to.deep.equal(
      [...codeRemovalAddrs].sort(),
      "code removals must be in sorted address order",
    )

    expect(nonceResets).to.have.length(3, "root call must have 3 nonce resets for child contracts")

    const nonceResetAddrs = nonceResets.map((nc) => hexlify(nc.address))
    expect(nonceResetAddrs).to.deep.equal([...nonceResetAddrs].sort(), "nonce resets must be in sorted address order")
  })
})

// Deliberately its own top-level describe (not nested in "Suicide" above): the EIP-8037 state
// gas cost applied to contract deployment on Amsterdam makes the "Suicide" suite's shared
// Calls.sol fixture (deployed with a fixed 3.5M gas limit in its before-hook) prohibitively
// expensive there, and this test doesn't need that fixture anyway.
describe("Suicide - EIP-8246", function () {
  it("self-beneficiary SELFDESTRUCT no longer burns the balance on Amsterdam", async function () {
    // Deliberate EVM gas-boundary test: it sets a fixed gas limit tuned to canonical EVM
    // intrinsic-gas accounting. ArbOS redefines intrinsic gas (L1-data component), so the tx is
    // rejected pre-inclusion rather than mined-then-reverted. Skip on Arbitrum until block v5.
    if (isArbitrum()) {
      this.skip()
    }

    // Arc rejects a SELFDESTRUCT whose beneficiary is the contract itself while it holds a balance,
    // reverting the transaction, so there is no balance burn or keep to observe there. Morph
    // disables SELFDESTRUCT altogether (covered by test/morph.test.ts).
    if (isNetworkOneOf("arc-dev", "morph-dev")) {
      this.skip()
    }

    // EIP-8246's delayed clearing (nonce/code/storage cleared at finalization, balance kept)
    // only applies when the account was created in the *same* transaction as the SELFDESTRUCT
    // (see EIP-6780: post-Cancun, a SELFDESTRUCT against an account created in an earlier
    // transaction is a balance-only no-op for code/storage/nonce, Amsterdam or not). Use the
    // wrapper that creates and kills the beneficiary in one transaction, same as the existing
    // "Contract and suicide beneficiary are the same, in same trx" test above.
    const Contract = await deployStableContractCreator(owner, SuicideContractAsBeneficiarySameTrx, [], 1, 1, {
      gasLimit: dynamicGasLimit(3_500_000),
    })
    const createdContract = "0x" + getCreateAddressHex(Contract.address, 1)

    // EIP-8037 state gas for the freshly created child's code deposit and new-account charge
    // pushes this well past the default 900,000 gasLimit, so raise it explicitly.
    await contractCall(owner, Contract.execute, [], { value: oneWei, gasLimit: 5_000_000 })

    const balanceAfter = await hre.ethers.provider.getBalance(createdContract)
    const codeAfter = await hre.ethers.provider.getCode(createdContract)

    const rpcBlock = await mustGetRpcBlock("latest")
    if (isBlockOnAmsterdamOrLater(rpcBlock)) {
      // EIP-8246: balance kept, only nonce/code/storage clear at finalization. The storage
      // wipe itself is not observable in the Firehose trace by design (no protocol event
      // carries it), so only balance and code are checked here.
      expect(codeAfter).to.equal("0x", "code must still be cleared at finalization")
      expect(balanceAfter).to.equal(1n, "EIP-8246: self-beneficiary SELFDESTRUCT must not burn the balance")
    } else {
      expect(codeAfter).to.equal("0x", "code must still be cleared at finalization")
      expect(balanceAfter).to.equal(0n, "pre-Amsterdam: self-beneficiary SELFDESTRUCT must burn the balance")
    }
  })
})

// Nitro emits Firehose block v3 (the `fh2.3` tag) before v3.12.1-fh3.0 and block v5 (`fh3.0`) from
// then on, where it writes the end-of-tx selfdestruct finalization like geth does.
function isArbitrumBlockV3(): boolean {
  return isArbitrum() && getGlobalSnapshotsTag().startsWith("fh2.3/")
}
