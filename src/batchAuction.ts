import { PublicKey } from '@solana/web3.js'

import { readI64LE, readPubkey, readU128LE, readU16LE, readU64LE, u64LeBytes } from './bytes'

const SEED_PREFIX = new TextEncoder().encode('solswap')
const SEED_BATCH = new TextEncoder().encode('batch_auction')
const SEED_EPOCH = new TextEncoder().encode('epoch')

export const BATCH_MARKET_MIN_LEN = 348
export const BATCH_INTENT_LEN = 164
export const BATCH_INTENT_MARKET_OFFSET = 2
export const BATCH_INTENT_USER_OFFSET = 34
export const BATCH_INTENT_CANCELLED_OFFSET = 109

export type BatchMarketConfig = {
  mintToken: PublicKey
  mintXor: PublicKey
  vaultToken: PublicKey
  vaultXor: PublicKey
  auctionDurationSlots: bigint
  /** Where epoch 0 would have begun if every epoch were as long as now. Often negative. */
  scheduleStartSlot: bigint
}

export function decodeMarketConfig(data: Uint8Array): BatchMarketConfig {
  if (data.length < BATCH_MARKET_MIN_LEN) throw new Error('invalid_market_config')
  return {
    mintToken: readPubkey(data, 2),
    mintXor: readPubkey(data, 34),
    vaultToken: readPubkey(data, 66),
    vaultXor: readPubkey(data, 98),
    auctionDurationSlots: readU64LE(data, 324),
    scheduleStartSlot: readI64LE(data, 332),
  }
}

export type BatchEpochState = {
  epoch: bigint
  cleared: boolean
  priceQ64_64: bigint
  /** Supply and demand of the orders that traded. Both are zero if none did. */
  totalTokenSupply: bigint
  totalTokenDemand: bigint
  totalTokenCleared: bigint
}

export function decodeEpochState(data: Uint8Array): BatchEpochState {
  if (data.length < 98) throw new Error('invalid_epoch_state')
  return {
    epoch: readU64LE(data, 34),
    cleared: (data[42] ?? 0) !== 0,
    priceQ64_64: readU128LE(data, 50),
    // 66 holds the observed price deviation.
    totalTokenSupply: readU64LE(data, 74),
    totalTokenDemand: readU64LE(data, 82),
    totalTokenCleared: readU64LE(data, 90),
  }
}

export type BatchIntent = {
  market: PublicKey
  user: PublicKey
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
  if (data.length < BATCH_INTENT_LEN) throw new Error('invalid_intent')
  return {
    market: readPubkey(data, BATCH_INTENT_MARKET_OFFSET),
    user: readPubkey(data, BATCH_INTENT_USER_OFFSET),
    epoch: readU64LE(data, 66),
    side: data[74] ?? 0,
    amountIn: readU64LE(data, 82),
    maxDeviationBps: readU16LE(data, 90),
    minOut: readU64LE(data, 92),
    cleared: (data[108] ?? 0) !== 0,
    cancelled: (data[BATCH_INTENT_CANCELLED_OFFSET] ?? 0) !== 0,
    claimed: (data[110] ?? 0) !== 0,
    priceQ64_64: readU128LE(data, 116),
    filledIn: readU64LE(data, 132),
    amountOut: readU64LE(data, 140),
    refundIn: readU64LE(data, 148),
    feeXor: readU64LE(data, 156),
  }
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

/** Null if the market has no schedule or it has not begun: such a market is in no epoch. */
export function currentEpochForSlot(
  slot: bigint,
  scheduleStartSlot: bigint,
  auctionDurationSlots: bigint,
): bigint | null {
  if (auctionDurationSlots <= 0n || slot < scheduleStartSlot) return null
  return (slot - scheduleStartSlot) / auctionDurationSlots
}
