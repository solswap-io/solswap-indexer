import { q64ToNumber, readI64LE, readPubkey, readU128LE, readU16LE, readU64LE, readU8 } from './bytes'
import type { PrimitiveActivity, PrimitiveMarketItem, PrimitiveMarketOverview } from './models'

export const PRIMITIVE_MARKET_LEN = 326

const PRODUCT_KINDS = [
  'oracle_freshness',
  'liquidation_right',
  'lp_tranche',
  'jit_liquidity_note',
  'funding_basis_swap',
  'lst_basis',
  'structured_vault',
  'route_insurance',
  'inventory_skew',
  'intent_receipt',
]
const FORMULA_KINDS = [
  'binary_threshold',
  'capped_linear',
  'ratio_basis',
  'range_accrual',
  'freshness',
  'inventory_skew',
  'protected_route_slippage',
]

const label = (names: string[], kind: number) => names[kind] ?? `unknown_${kind}`

export type PrimitiveMarket = {
  productKind: number
  formulaKind: number
  status: number
  marketId: bigint
  oracleObservationKey: string
  underlyingMarket: string
  lotSizeXor: bigint
  lastObservationPriceQ64: bigint
  settlementTicksQ64: bigint
  settlementFinalizedTs: bigint
  longLots: bigint
  shortLots: bigint
  tickSizeQ64: bigint
}

export function decodePrimitiveMarket(data: Uint8Array): PrimitiveMarket {
  if (data.length < PRIMITIVE_MARKET_LEN) throw new Error('invalid_primitive_market')
  return {
    productKind: readU8(data, 2),
    formulaKind: readU8(data, 3),
    status: readU8(data, 4),
    marketId: readU64LE(data, 8),
    oracleObservationKey: readPubkey(data, 48).toBase58(),
    underlyingMarket: readPubkey(data, 80).toBase58(),
    lotSizeXor: readU64LE(data, 112),
    lastObservationPriceQ64: readU128LE(data, 158),
    settlementTicksQ64: readU128LE(data, 262),
    settlementFinalizedTs: readI64LE(data, 278),
    longLots: readU64LE(data, 286),
    shortLots: readU64LE(data, 294),
    tickSizeQ64: readU128LE(data, 310),
  }
}

export function primitiveMarketItem(account: string, market: PrimitiveMarket): PrimitiveMarketItem {
  return {
    id: account,
    account,
    marketId: market.marketId.toString(),
    productKindLabel: label(PRODUCT_KINDS, market.productKind),
    formulaKindLabel: label(FORMULA_KINDS, market.formulaKind),
    status: market.status,
    oracleObservationKey: market.oracleObservationKey,
    underlyingMarket: market.underlyingMarket,
    lotSizeQuote: market.lotSizeXor.toString(),
    lastObservationPriceQuote: q64ToNumber(market.lastObservationPriceQ64),
    // The settlement price is stored in ticks, unlike the observed price.
    settlementPriceQuote: q64ToNumber((market.settlementTicksQ64 * market.tickSizeQ64) >> 64n),
    aggregateLongLots: market.longLots.toString(),
    aggregateShortLots: market.shortLots.toString(),
  }
}

export function primitiveMarketOverview(account: string, market: PrimitiveMarket): PrimitiveMarketOverview {
  const item = primitiveMarketItem(account, market)
  const settlementFinalized = market.settlementFinalizedTs > 0n
  return {
    ...item,
    currentPriceQuote: settlementFinalized ? item.settlementPriceQuote : item.lastObservationPriceQuote,
    currentPriceUsd: null,
    settlementFinalized,
    openInterestLots: (market.longLots > market.shortLots ? market.longLots : market.shortLots).toString(),
    netLots: (market.longLots - market.shortLots).toString(),
  }
}

type InstructionFields = Partial<
  Pick<
    PrimitiveActivity,
    | 'side'
    | 'baseLots'
    | 'displayBaseLots'
    | 'priceTicks'
    | 'requestId'
    | 'quoteId'
    | 'orderSequenceId'
    | 'oldOrderSequenceId'
    | 'maxMatches'
    | 'maxJobs'
    | 'automationBudget'
    | 'productKind'
    | 'formulaKind'
  >
>

type InstructionLayout = {
  action: string
  role: string
  /** Where the instruction names its market. Null for an instruction without one. */
  marketAccount: number | null
  /** Where the data names the wallet that it is for, when that may not be the signer. */
  userOffset?: number
  /** Who takes over that wallet's lots: the signer, or the wallet named at this offset. */
  counterparty?: 'signer' | number
  fields?: (data: Uint8Array) => InstructionFields
}

const side = (data: Uint8Array, offset: number) => (readU8(data, offset) === 0 ? 'bid' : 'ask')
const u64 = (data: Uint8Array, offset: number) => readU64LE(data, offset).toString()
const i64 = (data: Uint8Array, offset: number) => readI64LE(data, offset).toString()

/** In the order of the program's `PrimitivesInstruction`, whose index is the first data byte. */
const INSTRUCTIONS: InstructionLayout[] = [
  { action: 'initialize', role: 'authority', marketAccount: null },
  {
    action: 'create_market',
    role: 'creator',
    marketAccount: 2,
    fields: (data) => ({ productKind: readU8(data, 9), formulaKind: readU8(data, 10) }),
  },
  { action: 'initialize_market_automation', role: 'creator', marketAccount: 2 },
  { action: 'initialize_market_book_side', role: 'creator', marketAccount: 2, fields: (data) => ({ side: side(data, 9) }) },
  { action: 'init_user_position', role: 'trader', marketAccount: 1, userOffset: 9 },
  { action: 'commit_order', role: 'trader', marketAccount: 2 },
  {
    action: 'reveal_order',
    role: 'trader',
    marketAccount: 2,
    fields: (data) => ({
      side: side(data, 9),
      priceTicks: i64(data, 10),
      baseLots: u64(data, 18),
      displayBaseLots: u64(data, 26),
    }),
  },
  { action: 'cancel_order', role: 'trader', marketAccount: 2, fields: (data) => ({ orderSequenceId: u64(data, 9) }) },
  {
    action: 'replace_order',
    role: 'trader',
    marketAccount: 2,
    fields: (data) => ({
      oldOrderSequenceId: u64(data, 9),
      side: side(data, 17),
      priceTicks: i64(data, 18),
      baseLots: u64(data, 26),
      displayBaseLots: u64(data, 34),
    }),
  },
  {
    action: 'match_orders',
    role: 'keeper',
    marketAccount: 2,
    fields: (data) => ({ maxMatches: readU16LE(data, 9), automationBudget: readU16LE(data, 11) }),
  },
  { action: 'advance_automation', role: 'keeper', marketAccount: 2, fields: (data) => ({ maxJobs: readU16LE(data, 9) }) },
  { action: 'expire_stale_orders', role: 'keeper', marketAccount: 2, fields: (data) => ({ maxJobs: readU16LE(data, 9) }) },
  {
    action: 'create_rfq_request',
    role: 'requester',
    marketAccount: 1,
    fields: (data) => ({
      requestId: u64(data, 9),
      side: side(data, 17),
      baseLots: u64(data, 18),
      priceTicks: i64(data, 26),
    }),
  },
  {
    action: 'submit_rfq_quote',
    role: 'maker',
    marketAccount: 1,
    fields: (data) => ({
      requestId: u64(data, 9),
      quoteId: u64(data, 17),
      priceTicks: i64(data, 25),
      baseLots: u64(data, 33),
    }),
  },
  {
    action: 'accept_rfq_quote',
    role: 'requester',
    marketAccount: 2,
    fields: (data) => ({ requestId: u64(data, 9), quoteId: u64(data, 17) }),
  },
  { action: 'expire_rfq_request', role: 'keeper', marketAccount: 1, fields: (data) => ({ requestId: u64(data, 9) }) },
  { action: 'refresh_market', role: 'keeper', marketAccount: 2 },
  { action: 'finalize_settlement', role: 'keeper', marketAccount: 2 },
  { action: 'settle_position', role: 'trader', marketAccount: 2, userOffset: 9 },
  { action: 'liquidate_position', role: 'trader', marketAccount: 2, userOffset: 9, counterparty: 'signer' },
  { action: 'deleverage_position', role: 'trader', marketAccount: 2, userOffset: 9, counterparty: 41 },
]

export type DecodedPrimitiveInstruction = InstructionFields & {
  action: string
  role: string
  wallet: string | null
  counterparty: string | null
  market: string | null
}

/** Null for data that this version of the program does not define. */
export function decodePrimitiveInstruction(
  data: Uint8Array,
  accounts: string[],
): DecodedPrimitiveInstruction | null {
  const layout = INSTRUCTIONS[data[0] ?? -1]
  if (!layout) return null
  const signer = accounts[0] ?? null
  const named = (offset: number) => readPubkey(data, offset).toBase58()
  const { userOffset, counterparty } = layout
  try {
    return {
      action: layout.action,
      role: layout.role,
      wallet: userOffset === undefined ? signer : named(userOffset),
      counterparty: counterparty === undefined ? null : counterparty === 'signer' ? signer : named(counterparty),
      market: layout.marketAccount === null ? null : accounts[layout.marketAccount] ?? null,
      ...layout.fields?.(data),
    }
  } catch (error) {
    if (error instanceof RangeError) return null
    throw error
  }
}

/** One history row. The market supplies the product when the instruction does not name it. */
export function primitiveActivity(
  transaction: Pick<PrimitiveActivity, 'id' | 'signature' | 'slot' | 'timestamp' | 'status' | 'error'>,
  instruction: DecodedPrimitiveInstruction,
  market: PrimitiveMarket | undefined,
): PrimitiveActivity {
  const productKind = instruction.productKind ?? market?.productKind ?? null
  const formulaKind = instruction.formulaKind ?? market?.formulaKind ?? null
  return {
    side: null,
    baseLots: null,
    displayBaseLots: null,
    priceTicks: null,
    requestId: null,
    quoteId: null,
    orderSequenceId: null,
    oldOrderSequenceId: null,
    maxMatches: null,
    maxJobs: null,
    automationBudget: null,
    positionDeltaLots: null,
    settlementPriceQuote: null,
    payoutQuote: null,
    ...transaction,
    ...instruction,
    productKind,
    productKindLabel: productKind === null ? null : label(PRODUCT_KINDS, productKind),
    formulaKind,
    formulaKindLabel: formulaKind === null ? null : label(FORMULA_KINDS, formulaKind),
  }
}
