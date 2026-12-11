import { expect } from "chai"
import { Authorization, Wallet, concat, encodeRlp, getBytes, hexlify, keccak256, toBeArray, toUtf8Bytes } from "ethers"
import hre from "hardhat"
import { deployContract, koContractCall, sendEth } from "./lib/ethereum"
import { fetchFirehoseTransactionAndBlock } from "./lib/firehose"
import { isNetwork } from "./lib/network"
import { toBigInt } from "./lib/numbers"
import { isSameAddress, morphFeeVaultAddress } from "./lib/addresses"
import { eth } from "./lib/money"
import { owner, SuicidalFactory } from "./global"
import {
  BalanceChange_Reason,
  TransactionTrace,
  TransactionTrace_Type,
  TransactionTraceStatus,
} from "../pb/sf/ethereum/type/v2/type_pb"

function rlpUint(value: bigint | number): string {
  const v = BigInt(value)
  return v === 0n ? "0x" : hexlify(toBeArray(v))
}

function rlpAuth(auth: Authorization): string[] {
  return [
    rlpUint(auth.chainId),
    auth.address,
    rlpUint(auth.nonce),
    rlpUint(auth.signature.yParity),
    rlpUint(BigInt(auth.signature.r)),
    rlpUint(BigInt(auth.signature.s)),
  ]
}

interface MorphTxParams {
  version: 1 | 2
  chainId: bigint
  nonce: number
  maxPriorityFeePerGas: bigint
  maxFeePerGas: bigint
  gasLimit: bigint
  to: string
  value: bigint
  data?: string
  feeTokenId?: number
  feeLimit?: bigint
  reference?: string
  memo?: Uint8Array
  authorizationList?: Authorization[]
}

function signMorphTx(wallet: Wallet, params: MorphTxParams): string {
  const commonFields: any[] = [
    rlpUint(params.chainId),
    rlpUint(params.nonce),
    rlpUint(params.maxPriorityFeePerGas),
    rlpUint(params.maxFeePerGas),
    rlpUint(params.gasLimit),
    params.to,
    rlpUint(params.value),
    params.data ?? "0x",
    [], // accessList
    rlpUint(params.feeTokenId ?? 0),
    rlpUint(params.feeLimit ?? 0n),
  ]

  const reference = params.reference ?? "0x"
  const memo = params.memo ? hexlify(params.memo) : "0x"
  const auths = (params.authorizationList ?? []).map(rlpAuth)

  const sigHashFields: any[] = [...commonFields, rlpUint(params.version), reference, memo]
  if (params.version === 2) {
    sigHashFields.push(auths)
  }

  const sigHash = keccak256(concat(["0x7f", encodeRlp(sigHashFields)]))
  const sig = wallet.signingKey.sign(sigHash)

  const wireFields: any[] = [...commonFields, reference, memo]
  if (params.version === 2) {
    wireFields.push(auths)
  }
  wireFields.push(rlpUint(sig.yParity), rlpUint(BigInt(sig.r)), rlpUint(BigInt(sig.s)))

  const versionByte = params.version === 1 ? "0x01" : "0x02"
  return concat(["0x7f", versionByte, encodeRlp(wireFields)])
}

async function sendRawAndFetchTrace(rawTx: string) {
  const txHash: string = await hre.ethers.provider.send("eth_sendRawTransaction", [rawTx])
  const deadline = Date.now() + 30_000
  let receipt: { blockNumber: string; blockHash: string } | null = null
  while (Date.now() < deadline) {
    receipt = await hre.ethers.provider.send("eth_getTransactionReceipt", [txHash])
    if (receipt) {
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  expect(receipt, `missing receipt for ${txHash}`).to.not.be.null
  return fetchFirehoseTransactionAndBlock({
    hash: txHash,
    blockNumber: Number(BigInt(receipt!.blockNumber)),
    blockHash: receipt!.blockHash,
  })
}

function balanceDeltas(trace: TransactionTrace, reason: BalanceChange_Reason) {
  return trace.calls
    .flatMap((call) => call.balanceChanges)
    .filter((change) => change.reason === reason)
    .map((change) => ({
      address: hexlify(change.address),
      oldValue: toBigInt(change.oldValue),
      newValue: toBigInt(change.newValue),
    }))
}

// Morph-specific behaviors, checked with assertions instead of snapshots.
describe("Morph", function () {
  // Dedicated EOAs so MorphTx tests never interfere with the shared owner NonceManager.
  const morphSenderKey = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"
  const morphAuthKey = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a"

  before(function () {
    if (!isNetwork("morph-dev")) {
      this.skip()
    }
  })

  it("SELFDESTRUCT halts as an undefined opcode", async function () {
    const Suicidal = await deployContract(owner, SuicidalFactory, [])
    const gasLimit = 100_000

    const result = await koContractCall(owner, Suicidal.kill, [], { gasLimit })
    const { trace, block } = await fetchFirehoseTransactionAndBlock(result)

    expect(block.header?.morphNextL1MsgIndex).to.equal(0n)
    expect(trace.status).to.equal(TransactionTraceStatus.FAILED)
    // A halt consumes all the gas of the transaction.
    expect(trace.gasUsed).to.equal(BigInt(gasLimit))

    const root = trace.calls[0]
    expect(root.statusFailed).to.equal(true)
    expect(root.statusReverted).to.equal(false)
    // Morph maps disabled opcodes (SELFDESTRUCT/BLOBHASH/BLOBBASEFEE) to evm2's `NotActivated` stop.
    expect(root.failureReason).to.equal("not activated")
    expect(trace.calls.some((call) => call.suicide)).to.equal(false)

    const suicideChanges = trace.calls
      .flatMap((call) => call.balanceChanges)
      .filter(
        (change) =>
          change.reason === BalanceChange_Reason.SUICIDE_WITHDRAW ||
          change.reason === BalanceChange_Reason.SUICIDE_REFUND,
      )
    expect(suicideChanges).to.be.empty
  })

  it("MorphTx V1 paying ETH records MorphTrxInput and Morph fee accounting", async function () {
    const sender = new Wallet(morphSenderKey, hre.ethers.provider)
    const chainId = (await hre.ethers.provider.getNetwork()).chainId
    const nonce = await sender.getNonce()
    const recipient = "0x0000000000000000000000000000000000000042"
    const reference = "0x11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff"
    const memo = toUtf8Bytes("morph-battlefield-v1")
    const gasLimit = 60_000n

    const rawTx = signMorphTx(sender, {
      version: 1,
      chainId,
      nonce,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit,
      to: recipient,
      value: 250n,
      feeTokenId: 0,
      feeLimit: 0n,
      reference,
      memo,
    })

    const { trace, block } = await sendRawAndFetchTrace(rawTx)

    expect(block.header?.morphNextL1MsgIndex).to.equal(0n)
    expect(trace.type).to.equal(TransactionTrace_Type.TRX_TYPE_MORPH)
    expect(trace.status).to.equal(TransactionTraceStatus.SUCCEEDED)
    expect(trace.morphL1MessageTrxInput).to.be.undefined

    expect(trace.morphTrxInput).to.not.be.undefined
    expect(trace.morphTrxInput!.version).to.equal(1)
    expect(trace.morphTrxInput!.feeTokenId).to.equal(0)
    expect(trace.morphTrxInput!.feeLimit).to.be.undefined
    expect(hexlify(trace.morphTrxInput!.reference)).to.equal(reference)
    expect(hexlify(trace.morphTrxInput!.memo)).to.equal(hexlify(memo))

    const price = toBigInt(trace.gasPrice)
    const gasUsed = trace.gasUsed

    const gasBuy = balanceDeltas(trace, BalanceChange_Reason.GAS_BUY)
    expect(gasBuy).to.have.length(1)
    expect(isSameAddress(gasBuy[0].address, sender.address)).to.equal(true)
    expect(gasBuy[0].oldValue - gasBuy[0].newValue).to.equal(gasLimit * price)

    const gasRefund = balanceDeltas(trace, BalanceChange_Reason.GAS_REFUND)
    expect(gasRefund).to.have.length(1)
    expect(isSameAddress(gasRefund[0].address, sender.address)).to.equal(true)
    expect(gasRefund[0].newValue - gasRefund[0].oldValue).to.equal((gasLimit - gasUsed) * price)

    const reward = balanceDeltas(trace, BalanceChange_Reason.REWARD_TRANSACTION_FEE)
    expect(reward).to.have.length(1)
    expect(isSameAddress(reward[0].address, morphFeeVaultAddress)).to.equal(true)
    // Morph does not burn the base fee; fee vault receives full gasUsed * effectiveGasPrice.
    expect(reward[0].newValue - reward[0].oldValue).to.equal(gasUsed * price)
  })

  it("MorphTx V2 paying ETH records EIP-7702 authorizations and delegation", async function () {
    const sender = new Wallet(morphSenderKey, hre.ethers.provider)
    const authority = new Wallet(morphAuthKey, hre.ethers.provider)
    const SetCode7702SetterFactory = await hre.ethers.getContractFactory("SetCode7702Setter")
    const delegate = await deployContract(owner, SetCode7702SetterFactory, [])
    const chainId = (await hre.ethers.provider.getNetwork()).chainId
    const senderNonce = await sender.getNonce()
    const authNonce = await authority.getNonce()

    // Ensure sender has plenty of balance if tests run independently.
    if ((await hre.ethers.provider.getBalance(sender.address)) < eth(1)) {
      await sendEth(owner, sender.address, eth(1))
    }

    const validAuth = authority.authorizeSync({
      address: delegate.address,
      nonce: authNonce,
      chainId,
    })
    const invalidNonceAuth = authority.authorizeSync({
      address: delegate.address,
      nonce: authNonce + 99,
      chainId,
    })

    const reference = "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
    const memo = toUtf8Bytes("morph-battlefield-v2")

    const rawTx = signMorphTx(sender, {
      version: 2,
      chainId,
      nonce: senderNonce,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit: 120_000n,
      to: authority.address,
      value: 0n,
      feeTokenId: 0,
      feeLimit: 0n,
      reference,
      memo,
      authorizationList: [validAuth, invalidNonceAuth],
    })

    const { trace } = await sendRawAndFetchTrace(rawTx)

    expect(trace.type).to.equal(TransactionTrace_Type.TRX_TYPE_MORPH)
    expect(trace.status).to.equal(TransactionTraceStatus.SUCCEEDED)
    expect(trace.morphTrxInput?.version).to.equal(2)
    expect(trace.morphTrxInput?.feeTokenId).to.equal(0)
    expect(hexlify(trace.morphTrxInput!.reference)).to.equal(reference)
    expect(hexlify(trace.morphTrxInput!.memo)).to.equal(hexlify(memo))

    expect(trace.setCodeAuthorizations).to.have.length(2)
    const [first, second] = trace.setCodeAuthorizations
    expect(first.discarded).to.equal(false)
    expect(isSameAddress(hexlify(first.authority!), authority.address)).to.equal(true)
    expect(isSameAddress(hexlify(first.address), delegate.address)).to.equal(true)
    expect(first.nonce).to.equal(BigInt(authNonce))

    expect(second.discarded).to.equal(true)
    expect(isSameAddress(hexlify(second.authority!), authority.address)).to.equal(true)
    expect(second.nonce).to.equal(BigInt(authNonce + 99))

    const root = trace.calls[0]
    expect(isSameAddress(hexlify(root.address), authority.address)).to.equal(true)
    expect(root.addressDelegatesTo).to.not.be.undefined
    expect(isSameAddress(hexlify(root.addressDelegatesTo!), delegate.address)).to.equal(true)

    // Verify delegation code change and delegated SSTORE (slot 0x42 = 0x42) were recorded on authority.
    const delegationBytes = concat(["0xef0100", delegate.address])
    const authCodeChanges = trace.calls
      .flatMap((call) => call.codeChanges)
      .filter((c) => isSameAddress(hexlify(c.address), authority.address))
    expect(authCodeChanges).to.have.length(1)
    expect(getBytes(authCodeChanges[0].newCode)).to.deep.equal(getBytes(delegationBytes))

    const slot42 = "0x" + "00".repeat(31) + "42"
    const sstore = root.storageChanges.find(
      (c) => isSameAddress(hexlify(c.address), authority.address) && hexlify(c.key) === slot42,
    )
    expect(sstore, "delegated SetCode7702Setter must write slot 0x42 on authority").to.not.be.undefined
    expect(hexlify(sstore!.newValue)).to.equal(slot42)
  })

  it("MorphTx paying ERC-20 token fee wraps fee deduction, main call, and fee refund", async function () {
    const morphFeeTokenAddress = "0x5300000000000000000000000000000000000022"
    const sender = new Wallet(morphSenderKey, hre.ethers.provider)
    const chainId = (await hre.ethers.provider.getNetwork()).chainId
    const nonce = await sender.getNonce()
    const recipient = "0x0000000000000000000000000000000000000043"

    const rawTx = signMorphTx(sender, {
      version: 1,
      chainId,
      nonce,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit: 100_000n,
      to: recipient,
      value: 0n,
      feeTokenId: 1,
      feeLimit: eth(100),
    })

    const { trace } = await sendRawAndFetchTrace(rawTx)

    expect(trace.type).to.equal(TransactionTrace_Type.TRX_TYPE_MORPH)
    expect(trace.status).to.equal(TransactionTraceStatus.SUCCEEDED)
    expect(trace.morphTrxInput?.feeTokenId).to.equal(1)

    // Token-fee MorphTx moves no native ETH for gas.
    expect(balanceDeltas(trace, BalanceChange_Reason.GAS_BUY)).to.be.empty
    expect(balanceDeltas(trace, BalanceChange_Reason.GAS_REFUND)).to.be.empty
    expect(balanceDeltas(trace, BalanceChange_Reason.REWARD_TRANSACTION_FEE)).to.be.empty

    // Option B call layout: [synthetic root, fee_deduction, main_call, fee_refund]
    expect(trace.calls).to.have.length(4)
    const [root, deduct, main, refund] = trace.calls
    expect(root.index).to.equal(1)
    expect(root.depth).to.equal(0)
    expect(root.executedCode).to.equal(false)
    expect(root.statusFailed).to.equal(false)
    expect(root.stateReverted).to.equal(false)

    expect(deduct.parentIndex).to.equal(1)
    expect(deduct.depth).to.equal(1)
    expect(isSameAddress(hexlify(deduct.caller), sender.address)).to.equal(true)
    expect(isSameAddress(hexlify(deduct.address), morphFeeTokenAddress)).to.equal(true)
    expect(deduct.logs).to.have.length(1)

    expect(main.parentIndex).to.equal(1)
    expect(main.depth).to.equal(1)
    expect(isSameAddress(hexlify(main.address), recipient)).to.equal(true)

    expect(refund.parentIndex).to.equal(1)
    expect(refund.depth).to.equal(1)
    expect(isSameAddress(hexlify(refund.caller), morphFeeVaultAddress)).to.equal(true)
    expect(isSameAddress(hexlify(refund.address), morphFeeTokenAddress)).to.equal(true)
    expect(refund.logs).to.have.length(1)

    const morphOut = trace.receipt?.morphTrxOutput
    expect(morphOut).to.not.be.undefined
    expect(toBigInt(morphOut!.feeRate)).to.equal(eth(1))
    expect(toBigInt(morphOut!.tokenScale)).to.equal(eth(1))
    expect(morphOut!.feeDeductionCallIndex).to.equal(2)
    expect(morphOut!.mainCallIndex).to.equal(3)
    expect(morphOut!.feeRefundCallIndex).to.equal(4)
  })

  it("MorphTx paying ERC-20 token fee whose main call reverts keeps fee Transfer logs and state", async function () {
    const morphFeeTokenAddress = "0x5300000000000000000000000000000000000022"
    const sender = new Wallet(morphSenderKey, hre.ethers.provider)
    const chainId = (await hre.ethers.provider.getNetwork()).chainId
    const nonce = await sender.getNonce()

    // Calling the fee ERC-20 contract with an unknown selector reverts with non-empty/empty revert
    // while pre-exec fee deduction and post-exec fee refund still commit on-chain.
    const rawTx = signMorphTx(sender, {
      version: 1,
      chainId,
      nonce,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 20_000_000_000n,
      gasLimit: 120_000n,
      to: morphFeeTokenAddress,
      value: 0n,
      data: "0xdeadbeef",
      feeTokenId: 1,
      feeLimit: eth(100),
    })

    const { trace } = await sendRawAndFetchTrace(rawTx)

    expect(trace.type).to.equal(TransactionTrace_Type.TRX_TYPE_MORPH)
    expect(trace.status).to.equal(TransactionTraceStatus.REVERTED)
    expect(trace.calls).to.have.length(4)

    const [root, deduct, main, refund] = trace.calls
    expect(root.statusFailed).to.equal(false)
    expect(root.statusReverted).to.equal(false)
    expect(root.stateReverted).to.equal(false)

    expect(deduct.stateReverted).to.equal(false)
    expect(main.statusFailed).to.equal(true)
    expect(main.statusReverted).to.equal(true)
    expect(main.stateReverted).to.equal(true)
    expect(refund.stateReverted).to.equal(false)

    expect(trace.receipt?.logs).to.have.length(2)
    const morphOut = trace.receipt?.morphTrxOutput
    expect(morphOut?.feeDeductionCallIndex).to.equal(2)
    expect(morphOut?.mainCallIndex).to.equal(3)
    expect(morphOut?.feeRefundCallIndex).to.equal(4)
  })
})
