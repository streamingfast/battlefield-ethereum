import { Authorization, Wallet, concat, encodeRlp, hexlify, keccak256 } from "ethers"
import { BalanceChange_Reason, TransactionTrace } from "../../pb/sf/ethereum/type/v2/type_pb"
import { sendRawTransactionAndWait } from "./ethereum"
import { fetchFirehoseTransactionAndBlock } from "./firehose"
import { toBigInt } from "./numbers"
import { rlpInt } from "./rlp"

/** MorphTx type byte, followed by the MorphTx version byte. */
const MORPH_TX_TYPE = "0x7f"

export interface MorphTxParams {
  version: 1 | 2
  chainId: bigint
  nonce: number
  maxPriorityFeePerGas: bigint
  maxFeePerGas: bigint
  gasLimit: bigint
  to: string
  value: bigint
  data?: string
  /** 0 pays the fee in ETH, any other id selects a token of Morph's fee token registry. */
  feeTokenId?: number
  feeLimit?: bigint
  reference?: string
  memo?: Uint8Array
  /** V2 only (EIP-7702). */
  authorizationList?: Authorization[]
}

/** Signs a MorphTx (0x7f) with the given wallet and returns its raw, ready to submit, encoding. */
export function signMorphTx(wallet: Wallet, params: MorphTxParams): string {
  const commonFields: any[] = [
    rlpInt(params.chainId),
    rlpInt(params.nonce),
    rlpInt(params.maxPriorityFeePerGas),
    rlpInt(params.maxFeePerGas),
    rlpInt(params.gasLimit),
    params.to,
    rlpInt(params.value),
    params.data ?? "0x",
    [], // accessList
    rlpInt(params.feeTokenId ?? 0),
    rlpInt(params.feeLimit ?? 0n),
  ]

  const reference = params.reference ?? "0x"
  const memo = params.memo ? hexlify(params.memo) : "0x"
  const auths = (params.authorizationList ?? []).map(rlpAuthorization)

  const sigHashFields: any[] = [...commonFields, rlpInt(params.version), reference, memo]
  if (params.version === 2) {
    sigHashFields.push(auths)
  }

  const sigHash = keccak256(concat([MORPH_TX_TYPE, encodeRlp(sigHashFields)]))
  const sig = wallet.signingKey.sign(sigHash)

  const wireFields: any[] = [...commonFields, reference, memo]
  if (params.version === 2) {
    wireFields.push(auths)
  }
  wireFields.push(rlpInt(sig.yParity), rlpInt(BigInt(sig.r)), rlpInt(BigInt(sig.s)))

  return concat([MORPH_TX_TYPE, params.version === 1 ? "0x01" : "0x02", encodeRlp(wireFields)])
}

/** Submits a signed MorphTx, waits for it to be mined and returns its Firehose trace and block. */
export async function sendRawAndFetchTrace(rawTx: string) {
  return fetchFirehoseTransactionAndBlock(await sendRawTransactionAndWait(rawTx))
}

/** Balance changes of the given reason found on any call of the transaction trace, flattened. */
export function balanceChangesByReason(trace: TransactionTrace, reason: BalanceChange_Reason) {
  return trace.calls
    .flatMap((call) => call.balanceChanges)
    .filter((change) => change.reason === reason)
    .map((change) => ({
      address: hexlify(change.address),
      oldValue: toBigInt(change.oldValue),
      newValue: toBigInt(change.newValue),
    }))
}

function rlpAuthorization(auth: Authorization): any[] {
  return [
    rlpInt(auth.chainId),
    auth.address,
    rlpInt(auth.nonce),
    rlpInt(auth.signature.yParity),
    rlpInt(BigInt(auth.signature.r)),
    rlpInt(BigInt(auth.signature.s)),
  ]
}
