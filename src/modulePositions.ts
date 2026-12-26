import { PublicKey } from '@solana/web3.js'

import { q64ToNumber, readI128LE, readI64LE, readPubkey, readU128LE, readU64LE, readU8 } from './bytes'
import type {
  CoverPositionItem,
  FarmPositionItem,
  LaunchpadPositionItem,
  OptionsPositionItem,
  PerpsPositionItem,
  PositionSide,
  PrimitivePositionItem,
} from './models'
import type { PrimitiveMarket } from './primitives'

const PERPS_CONFIG_LEN = 208
const COVER_STATUS_OPEN = 1
const COVER_STATUS_CLAIM_SUBMITTED = 2
const Q64 = 2 ** 64

/**
 * How a program stores what one wallet holds. The size and the owner's place in
 * the account select the wallet's accounts, and `isOpen` tells a live holding
 * from one that only keeps its history.
 */
export type PositionLayout<T> = {
  size: number
  userOffset: number
  /** Base58 bytes at an offset that tell this account from others of its size. */
  match?: { offset: number; bytes: string }
  decode: (account: string, data: Uint8Array) => T
  isOpen: (item: T) => boolean
}

const address = (data: Uint8Array, offset: number) => readPubkey(data, offset).toBase58()
const amount = (data: Uint8Array, offset: number) => readU64LE(data, offset).toString()

export function positionSide(signedLots: bigint): PositionSide {
  return signedLots > 0n ? 'long' : signedLots < 0n ? 'short' : 'flat'
}

export const farmPositionLayout: PositionLayout<FarmPositionItem> = {
  size: 106,
  userOffset: 34,
  decode: (account, data) => ({
    id: account,
    account,
    pool: address(data, 2),
    user: address(data, 34),
    amount: amount(data, 66),
    pendingRewards: amount(data, 90),
    claimedRewards: amount(data, 98),
  }),
  isOpen: (item) => item.amount !== '0' || item.pendingRewards !== '0',
}

export const optionsPositionLayout: PositionLayout<OptionsPositionItem> = {
  size: 154,
  userOffset: 34,
  decode: (account, data) => ({
    id: account,
    account,
    series: address(data, 2),
    user: address(data, 34),
    longContracts: amount(data, 66),
    writerContracts: amount(data, 74),
    cumulativePremiumPaidQuote: amount(data, 82),
    cumulativePremiumReceivedQuote: amount(data, 90),
    writerCollateralLockedQuote: amount(data, 98),
    settledPayoutQuote: (readU64LE(data, 122) + readU64LE(data, 130)).toString(),
  }),
  isOpen: (item) => item.longContracts !== '0' || item.writerContracts !== '0',
}

export const coverPositionLayout: PositionLayout<CoverPositionItem> = {
  size: 138,
  userOffset: 34,
  decode: (account, data) => ({
    id: account,
    account,
    policy: address(data, 2),
    user: address(data, 34),
    coverId: amount(data, 66),
    notionalQuote: amount(data, 74),
    startTs: readI64LE(data, 82).toString(),
    endTs: readI64LE(data, 90).toString(),
    status: readU8(data, 98),
    premiumPaidQuote: amount(data, 114),
    lossQuote: amount(data, 122),
    payoutQuote: amount(data, 130),
  }),
  isOpen: (item) => item.status === COVER_STATUS_OPEN || item.status === COVER_STATUS_CLAIM_SUBMITTED,
}

export const launchpadPositionLayout: PositionLayout<LaunchpadPositionItem> = {
  size: 90,
  userOffset: 34,
  decode: (account, data) => ({
    id: account,
    account,
    sale: address(data, 2),
    user: address(data, 34),
    depositedQuote: amount(data, 66),
    allocationClaimed: readU8(data, 74) !== 0,
    refundClaimed: readU8(data, 75) !== 0,
    lastSeq: amount(data, 82),
  }),
  isOpen: (item) => item.depositedQuote !== '0' && !item.allocationClaimed && !item.refundClaimed,
}

/**
 * Perps positions live in the risk engine. The perps program defines a position
 * account of its own but never creates one.
 */
export const perpsPositionLayout: PositionLayout<PerpsPositionItem> = {
  size: 370,
  userOffset: 10,
  // The product kind, whose value for perps is a zero byte.
  match: { offset: 2, bytes: '1' },
  decode: (account, data) => {
    const signedLots = readI128LE(data, 106)
    const lotSize = readU64LE(data, 138)
    const costBasis = readI128LE(data, 202)
    // Prices are stored in ticks, and the cost basis is lots x ticks x lot size.
    const tickSize = Number(readU128LE(data, 338)) / Q64
    const markTicks = q64ToNumber(readU128LE(data, 146))
    return {
      id: account,
      account,
      market: address(data, 42),
      user: address(data, 10),
      signedBaseLots: signedLots.toString(),
      side: positionSide(signedLots),
      avgEntryPriceQuote:
        signedLots === 0n || lotSize === 0n
          ? null
          : (Number(costBasis) / Number(signedLots) / Number(lotSize)) * tickSize,
      realizedPnlQuote: readI64LE(data, 218).toString(),
      lastOraclePriceQuote: markTicks === null ? null : markTicks * tickSize,
      lastUpdateSlot: null,
    }
  },
  isOpen: (item) => item.side !== 'flat',
}

export type PrimitivePosition = Omit<PrimitivePositionItem, 'avgEntryPriceQuote'> & { avgEntryTicksQ64: bigint }

export const primitivePositionLayout: PositionLayout<PrimitivePosition> = {
  size: 136,
  userOffset: 40,
  decode: (account, data) => {
    const signedLots = readI128LE(data, 72)
    return {
      id: account,
      account,
      market: address(data, 8),
      user: address(data, 40),
      status: readU8(data, 2),
      signedBaseLots: signedLots.toString(),
      side: positionSide(signedLots),
      avgEntryTicksQ64: readU128LE(data, 88),
      realizedPnlQuote: readI64LE(data, 104).toString(),
      settledPayoutQuote: readI64LE(data, 112).toString(),
      lastUpdateSlot: amount(data, 120),
      seq: amount(data, 128),
    }
  },
  isOpen: (item) => item.side !== 'flat',
}

/** The entry price is stored in ticks, whose size only the market knows. */
export function primitivePositionItem(
  { avgEntryTicksQ64, ...position }: PrimitivePosition,
  market: PrimitiveMarket | undefined,
): PrimitivePositionItem {
  return { ...position, avgEntryPriceQuote: market ? q64ToNumber((avgEntryTicksQ64 * market.tickSizeQ64) >> 64n) : null }
}

export function perpsConfigAddress(perpsProgramId: PublicKey): PublicKey {
  const seeds = ['solswap', 'perps', 'v1', 'config'].map((seed) => Buffer.from(seed))
  return PublicKey.findProgramAddressSync(seeds, perpsProgramId)[0]
}

export function riskEngineFromPerpsConfig(data: Uint8Array): PublicKey {
  if (data.length < PERPS_CONFIG_LEN) throw new Error('invalid_perps_config')
  return readPubkey(data, 72)
}
