import { PublicKey } from '@solana/web3.js'

const SEED_PREFIX = new TextEncoder().encode('solswap')
const SEED_BATCH = new TextEncoder().encode('batch_auction')
const SEED_INTENT = new TextEncoder().encode('intent')
const SEED_EPOCH = new TextEncoder().encode('epoch')

// The indexer only needs these account prefixes. Use the same lengths for
// RPC data slices and for checking that decoders received every field.
export const MARKET_CONFIG_BYTES = 348
export const EPOCH_STATE_BYTES = 98
export const INTENT_BYTES = 164

function readPubkey(data: Uint8Array, offset: number): PublicKey {
  return new PublicKey(data.subarray(offset, offset + 32))
}

function readU128LE(data: DataView, offset: number): bigint {
  return data.getBigUint64(offset, true) | (data.getBigUint64(offset + 8, true) << 64n)
}

function u64LeBytes(value: bigint): Uint8Array {
  // DataView silently wraps integers that exceed the seed width.
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new Error('invalid_batch_epoch')
  const out = new Uint8Array(8)
  new DataView(out.buffer).setBigUint64(0, value, true)
  return out
}

export type BatchMarketConfig = {
  mintToken: PublicKey
  mintXor: PublicKey
  vaultToken: PublicKey
  vaultXor: PublicKey
  auctionDurationSlots: bigint
  scheduleStartSlot: bigint
}

export function decodeMarketConfig(data: Uint8Array): BatchMarketConfig {
  if (data.length < MARKET_CONFIG_BYTES) throw new Error('invalid_market_config')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  return {
    mintToken: readPubkey(data, 2),
    mintXor: readPubkey(data, 34),
    vaultToken: readPubkey(data, 66),
    vaultXor: readPubkey(data, 98),
    auctionDurationSlots: view.getBigUint64(324, true),
    scheduleStartSlot: view.getBigUint64(332, true),
  }
}

export type BatchEpochState = {
  epoch: bigint
  cleared: boolean
  priceQ64_64: bigint
  totalTokenSupply: bigint
  totalTokenDemand: bigint
  totalTokenCleared: bigint
}

export function decodeEpochState(data: Uint8Array): BatchEpochState {
  if (data.length < EPOCH_STATE_BYTES) throw new Error('invalid_epoch_state')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  return {
    epoch: view.getBigUint64(34, true),
    cleared: (data[42] ?? 0) !== 0,
    priceQ64_64: readU128LE(view, 50),
    // 66 holds the observed price deviation.
    totalTokenSupply: view.getBigUint64(74, true),
    totalTokenDemand: view.getBigUint64(82, true),
    totalTokenCleared: view.getBigUint64(90, true),
  }
}

export type BatchIntent = {
  epoch: bigint
  side: number
  amountIn: bigint
  maxDeviationBps: number
  minOut: bigint
  cleared: boolean
  cancelled: boolean
  claimed: boolean
  priceQ64_64: bigint
  filledIn: bigint
  amountOut: bigint
  refundIn: bigint
  feeXor: bigint
}

export function decodeIntent(data: Uint8Array): BatchIntent {
  if (data.length < INTENT_BYTES) throw new Error('invalid_intent')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  return {
    epoch: view.getBigUint64(66, true),
    side: data[74] ?? 0,
    amountIn: view.getBigUint64(82, true),
    maxDeviationBps: view.getUint16(90, true),
    minOut: view.getBigUint64(92, true),
    cleared: (data[108] ?? 0) !== 0,
    cancelled: (data[109] ?? 0) !== 0,
    claimed: (data[110] ?? 0) !== 0,
    priceQ64_64: readU128LE(view, 116),
    filledIn: view.getBigUint64(132, true),
    amountOut: view.getBigUint64(140, true),
    refundIn: view.getBigUint64(148, true),
    feeXor: view.getBigUint64(156, true),
  }
}

export function batchIntentPda(
  programId: PublicKey,
  market: PublicKey,
  wallet: PublicKey,
  epoch: bigint,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_BATCH, SEED_INTENT, market.toBuffer(), wallet.toBuffer(), u64LeBytes(epoch)],
    programId,
  )[0]
}

export function batchEpochPda(
  programId: PublicKey,
  market: PublicKey,
  epoch: bigint,
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [SEED_PREFIX, SEED_BATCH, SEED_EPOCH, market.toBuffer(), u64LeBytes(epoch)],
    programId,
  )[0]
}

export function currentEpochForSlot(
  slot: bigint,
  scheduleStartSlot: bigint,
  auctionDurationSlots: bigint,
): bigint {
  if (auctionDurationSlots <= 0n) return 0n
  if (slot < scheduleStartSlot) return 0n
  return (slot - scheduleStartSlot) / auctionDurationSlots
}
