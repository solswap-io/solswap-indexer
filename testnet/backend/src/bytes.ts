import { PublicKey } from '@solana/web3.js'

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const Q64 = 2 ** 64

// DataView throws a RangeError past the end of the data, so a short account or
// instruction can never be read as zeros.
function view(data: Uint8Array, offset: number, length: number): DataView {
  return new DataView(data.buffer, data.byteOffset + offset, length)
}

export function readU8(data: Uint8Array, offset: number): number {
  return view(data, offset, 1).getUint8(0)
}

export function readU16LE(data: Uint8Array, offset: number): number {
  return view(data, offset, 2).getUint16(0, true)
}

export function readU64LE(data: Uint8Array, offset: number): bigint {
  return view(data, offset, 8).getBigUint64(0, true)
}

export function readI64LE(data: Uint8Array, offset: number): bigint {
  return view(data, offset, 8).getBigInt64(0, true)
}

export function readU128LE(data: Uint8Array, offset: number): bigint {
  return (readU64LE(data, offset + 8) << 64n) | readU64LE(data, offset)
}

export function readI128LE(data: Uint8Array, offset: number): bigint {
  return (readI64LE(data, offset + 8) << 64n) | readU64LE(data, offset)
}

export function readPubkey(data: Uint8Array, offset: number): PublicKey {
  if (offset + 32 > data.length) throw new RangeError('Offset is outside the bounds of the data')
  return new PublicKey(data.slice(offset, offset + 32))
}

export function u64LeBytes(value: bigint): Uint8Array {
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, value, true)
  return out
}

/** Instruction data of programs the RPC node cannot parse arrives as base58. */
export function decodeBase58(text: string): Uint8Array {
  const littleEndian: number[] = []
  for (const char of text) {
    let carry = BASE58_ALPHABET.indexOf(char)
    if (carry < 0) throw new Error('invalid_base58')
    for (let index = 0; index < littleEndian.length; index += 1) {
      carry += littleEndian[index] * 58
      littleEndian[index] = carry & 0xff
      carry >>= 8
    }
    while (carry > 0) {
      littleEndian.push(carry & 0xff)
      carry >>= 8
    }
  }
  const leadingZeros = /^1*/.exec(text)![0].length
  return Uint8Array.from([...new Array<number>(leadingZeros).fill(0), ...littleEndian.reverse()])
}

/** A Q64.64 price as a number. Zero means that the program has no price yet. */
export function q64ToNumber(value: bigint): number | null {
  return value > 0n ? Number(value) / Q64 : null
}
