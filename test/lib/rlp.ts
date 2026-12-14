import { BytesLike, hexlify, toBeArray } from "ethers"

/**
 * Encodes an unsigned integer as an RLP scalar field: big-endian bytes without leading zeros, so zero
 * is the empty byte string (`0x`). Meant for the fields array handed to ethers' `encodeRlp`.
 */
export function rlpInt(value: bigint | number): BytesLike {
  const v = BigInt(value)
  return v === 0n ? "0x" : hexlify(toBeArray(v))
}
