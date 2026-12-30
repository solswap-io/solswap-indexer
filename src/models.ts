export type SpotRoute = 'batch' | 'dlmm' | 'rfq' | 'stableswap'
export type SwapRecordStatus = 'success' | 'failed'
export type SpotSide = 'buy' | 'sell' | 'swap'
export type CandleInterval = '1m' | '5m' | '15m' | '1h' | '4h' | '1d'
export type SolanaTokenProgram = 'spl-token' | 'token-2022'
export type SolanaTransactionStatus = 'success' | 'failed'

export type TokenTransferFee = {
  epoch: string | null
  maximumFee: string | null
  transferFeeBasisPoints: number | null
}

export type TokenTransferFeeConfig = {
  transferFeeConfigAuthority: string | null
  withdrawWithheldAuthority: string | null
  withheldAmount: string | null
  olderTransferFee: TokenTransferFee | null
  newerTransferFee: TokenTransferFee | null
}

export type TokenTransferHook = {
  authority: string | null
  programId: string | null
  extraAccountMetasAddress: string | null
}

export type WalletSwapRecord = {
  id: string
  signature: string
  slot: number
  timestamp: number
  status: SwapRecordStatus
  route: SpotRoute
  marketKey: string
  assetMint: string | null
  quoteMint: string | null
  payMint: string | null
  receiveMint: string | null
  payAmount: number | null
  receiveAmount: number | null
  side: SpotSide
  qty: number | null
  priceQuote: number | null
  notionalQuote: number | null
  priceUsd: number | null
  notionalUsd: number | null
}

export type SpotPositionSummary = {
  marketKey: string
  assetMint: string
  quoteMint: string
  qty: number
  avgEntryQuote: number | null
  avgEntryUsd: number | null
  lastPriceQuote: number | null
  lastPriceUsd: number | null
  realizedPnlQuote: number
  realizedPnlUsd: number | null
  unrealizedPnlQuote: number
  unrealizedPnlUsd: number | null
  buyQty: number
  sellQty: number
  routeCounts: Record<SpotRoute, number>
  lastTimestamp: number
}

export type PendingIntentSummary = {
  id: string
  marketAddress: string
  wallet: string
  epoch: string
  side: 'buy' | 'sell'
  amountIn: string
  minOut: string
  filledIn: string
  amountOut: string
  refundIn: string
  priceQuote: number | null
  cleared: boolean
  cancelled: boolean
  claimed: boolean
}

export type MarketCandle = {
  ts: number
  open: number
  high: number
  low: number
  close: number
  volumeBase: number
  volumeQuote: number
  volumeUsd: number | null
  tradeCount: number
}

export type MarketOverview = {
  marketAddress: string
  marketKey: string
  assetMint: string
  quoteMint: string
  currentPriceQuote: number | null
  currentPriceUsd: number | null
  sessionHighQuote: number | null
  sessionLowQuote: number | null
  sessionChangePct: number | null
  demandSkewPct: number | null
  /** Null while the market has no schedule, or one that has not begun. */
  currentEpoch: string | null
  /** This and the totals are null until the epoch is cleared, which its last slot allows at the earliest. */
  epochCleared: boolean | null
  /** Supply and demand of the orders that traded, not of all orders. Both are zero if none did. */
  totalTokenSupply: string | null
  totalTokenDemand: string | null
  totalTokenCleared: string | null
  syncedAt: number
}

export type WalletSwapsResponse = {
  wallet: string
  total: number
  syncedAt: number
  swaps: WalletSwapRecord[]
}

export type FinalizedSpotPage = {
  marketAddress: string
  marketKey: string
  baseMint: string
  quoteMint: string
  baseDecimals: number
  quoteDecimals: number
  wallet: string | null
  slot: number
  syncedAt: number
  commitment: 'finalized'
  scanned: number
  total: number
  before: string | null
  nextBefore: string | null
  hasMore: boolean
}

export type FinalizedSwaps = FinalizedSpotPage & {
  swaps: (WalletSwapRecord & {
    wallet: string
    marketAddress: string
    instruction: string
    payRaw: string
    receiveRaw: string
  })[]
}

export type LiquidityEvent = {
  id: string
  signature: string
  slot: number
  timestamp: number
  wallet: string
  position: string | null
  action: 'open' | 'add' | 'remove' | 'close' | 'claimFees' | 'claimRewards' | 'fundRewards'
  baseRaw: string
  quoteRaw: string
  sharesRaw: string | null
  lowerBinId: number | null
  upperBinId: number | null
}

export type FinalizedLiquidity = FinalizedSpotPage & {
  events: LiquidityEvent[]
  positions: {
    wallet: string
    position: string
    lowerBinId: number
    upperBinId: number
    sharesRaw: string
    depositedBaseRaw: string
    depositedQuoteRaw: string
    feeBaseRaw: string
    feeQuoteRaw: string
    rewardSsRaw: string
  }[]
  pool: {
    reserveBaseRaw: string
    reserveQuoteRaw: string
    binValueQuoteRaw: string
    activeBinId: number
  }
}

export type SpotPositionsResponse = {
  wallet: string
  total: number
  syncedAt: number
  positions: SpotPositionSummary[]
}

export type PendingIntentsResponse = {
  wallet: string
  marketAddress: string | null
  syncedAt: number
  intents: PendingIntentSummary[]
}

export type MarketCandlesResponse = {
  marketAddress: string
  marketKey: string
  interval: CandleInterval
  syncedAt: number
  candles: MarketCandle[]
}

export type SolanaNativeBalance = {
  type: 'native'
  mint: 'SOL'
  lamports: string
  decimals: 9
  uiAmountString: string
}

export type SolanaTokenBalance = {
  type: 'token'
  accountAddress: string
  mint: string
  owner: string
  program: SolanaTokenProgram
  programId: string
  amount: string
  decimals: number
  uiAmountString: string
  state: string | null
  isNative: boolean
  delegatedAmount: string | null
  rentExemptReserve: string | null
}

export type WalletBalancesResponse = {
  wallet: string
  native: SolanaNativeBalance
  tokens: SolanaTokenBalance[]
  total: number
  syncedAt: number
}

export type WalletAsset = SolanaNativeBalance | SolanaTokenBalance

export type WalletAssetsResponse = {
  wallet: string
  assets: WalletAsset[]
  total: number
  syncedAt: number
}

export type WalletStateResponse = {
  wallet: string
  exists: boolean
  lamports: string
  owner: string | null
  executable: boolean
  rentEpoch: string | null
  dataLength: number
  syncedAt: number
}

export type TokenBalanceChange = {
  mint: string
  preAmount: string
  postAmount: string
  amountDelta: string
  decimals: number
  uiAmountDeltaString: string
}

export type WalletTransactionRecord = {
  signature: string
  slot: number
  timestamp: number
  status: SolanaTransactionStatus
  feeLamports: string | null
  nativeBalanceChangeLamports: string | null
  tokenBalanceChanges: TokenBalanceChange[]
  programIds: string[]
  solswapRoute: SpotRoute | null
}

export type WalletTransactionsResponse = {
  wallet: string
  before: string | null
  nextBefore: string | null
  limit: number
  total: number
  syncedAt: number
  transactions: WalletTransactionRecord[]
}

export type TokenMetadata = {
  mint: string
  exists: boolean
  program: SolanaTokenProgram | 'unknown'
  programId: string | null
  extensions: string[]
  transferFeeConfig: TokenTransferFeeConfig | null
  transferHook: TokenTransferHook | null
  decimals: number | null
  supply: string | null
  uiSupplyString: string | null
  mintAuthority: string | null
  freezeAuthority: string | null
  isInitialized: boolean | null
  name: string | null
  symbol: string | null
  uri: string | null
  syncedAt: number
}

export type TokenMetadataResponse = TokenMetadata

export type TokenMetadataBatchResponse = {
  total: number
  syncedAt: number
  tokens: TokenMetadata[]
}

export type IndexerModule = 'farms' | 'perps' | 'options' | 'primitives' | 'cover' | 'launchpad'

export type IndexerCapabilities = {
  enabledRoutes: SpotRoute[]
  routePrograms: Record<SpotRoute, string | null>
  modulePrograms: Record<IndexerModule, string | null>
  features: { primitiveHistory: boolean }
  spotMarket?: { pool: string; baseMint: string; quoteMint: string; commitment: 'finalized' }
  quoteMint: string | null
  limits: {
    accountScanLimit: number
    marketScanLimit: number
    rpcBatchSize: number
    rpcBatchConcurrency: number
    cacheTtlMs: number
    cacheMaxEntries: number
  }
  runtime: { cacheEntries: number; inFlightRequests: number }
}

export type ModuleStatus = 'configured' | 'unconfigured'
export type PositionSide = 'long' | 'short' | 'flat'

/** Amounts in module items are raw integer strings; `*Quote` amounts are raw XOR units. */
export type FarmPositionItem = {
  id: string
  account: string
  pool: string
  user: string
  amount: string
  pendingRewards: string
  claimedRewards: string
}

export type PerpsPositionItem = {
  id: string
  account: string
  market: string
  user: string
  signedBaseLots: string
  side: PositionSide
  avgEntryPriceQuote: number | null
  realizedPnlQuote: string
  lastOraclePriceQuote: number | null
  /** Not recorded on chain for perps positions. */
  lastUpdateSlot: null
}

export type OptionsPositionItem = {
  id: string
  account: string
  series: string
  user: string
  longContracts: string
  writerContracts: string
  cumulativePremiumPaidQuote: string
  cumulativePremiumReceivedQuote: string
  writerCollateralLockedQuote: string
  settledPayoutQuote: string
}

export type PrimitivePositionItem = {
  id: string
  account: string
  market: string
  user: string
  status: number
  signedBaseLots: string
  side: PositionSide
  avgEntryPriceQuote: number | null
  realizedPnlQuote: string
  settledPayoutQuote: string
  lastUpdateSlot: string
  seq: string
}

export type CoverPositionItem = {
  id: string
  account: string
  policy: string
  user: string
  coverId: string
  notionalQuote: string
  startTs: string
  endTs: string
  status: number
  premiumPaidQuote: string
  lossQuote: string
  payoutQuote: string
}

export type LaunchpadPositionItem = {
  id: string
  account: string
  sale: string
  user: string
  /** What a refund returns. Sales from before the fee moved to the proceeds hold it net of the fee. */
  depositedQuote: string
  allocationClaimed: boolean
  refundClaimed: boolean
  lastSeq: string
}

export type ModuleSummary<T> = {
  status: ModuleStatus
  total: number
  items: T[]
  notices: string[]
}

export type PrimitiveMarketItem = {
  id: string
  account: string
  marketId: string
  productKindLabel: string
  formulaKindLabel: string
  status: number
  oracleObservationKey: string
  underlyingMarket: string
  lotSizeQuote: string
  lastObservationPriceQuote: number | null
  settlementPriceQuote: number | null
  aggregateLongLots: string
  aggregateShortLots: string
}

export type PrimitiveMarketOverview = PrimitiveMarketItem & {
  currentPriceQuote: number | null
  /** Always null: a primitive price is a raw on-chain ratio, not an XOR amount. */
  currentPriceUsd: null
  settlementFinalized: boolean
  openInterestLots: string
  netLots: string
}

export type PrimitiveActivity = {
  id: string
  action: string
  signature: string
  slot: number
  timestamp: number
  status: SolanaTransactionStatus
  /** Whom the instruction is for. In a liquidation or deleverage, the user whose position is closed. */
  wallet: string | null
  /** In a liquidation or deleverage, the wallet that takes over the lots. */
  counterparty: string | null
  market: string | null
  role: string
  productKind: number | null
  productKindLabel: string | null
  formulaKind: number | null
  formulaKindLabel: string | null
  side: 'bid' | 'ask' | null
  baseLots: string | null
  displayBaseLots: string | null
  priceTicks: string | null
  requestId: string | null
  quoteId: string | null
  orderSequenceId: string | null
  oldOrderSequenceId: string | null
  maxMatches: number | null
  maxJobs: number | null
  automationBudget: number | null
  /** Fills and settlements change accounts, not instructions, so these three stay null. */
  positionDeltaLots: null
  settlementPriceQuote: null
  payoutQuote: null
  error: string | null
}

export type PrimitivePositionsResponse = {
  status: ModuleStatus
  wallet: string
  total: number
  syncedAt: number
  positions: PrimitivePositionItem[]
  notices: string[]
}

export type PrimitiveMarketsResponse = {
  status: ModuleStatus
  total: number
  syncedAt: number
  markets: PrimitiveMarketItem[]
}

export type PrimitiveMarketOverviewResponse = {
  status: ModuleStatus
  marketAddress: string
  syncedAt: number
  overview: PrimitiveMarketOverview | null
}

export type PrimitiveHistoryResponse = {
  status: ModuleStatus
  wallet: string | null
  marketAddress: string | null
  syncedAt: number
  scanLimit: number
  before: string | null
  nextBefore: string | null
  hasMore: boolean
  total: number
  activities: PrimitiveActivity[]
  notices: string[]
}

export type PortfolioResponse = {
  wallet: string
  syncedAt: number
  totals: {
    spotPositions: number
    pendingIntents: number
    recentSwaps: number
    farmPositions: number
    perpsPositions: number
    optionsPositions: number
    primitivePositions: number
    coverPositions: number
    launchpadPositions: number
  }
  spot: {
    positions: SpotPositionSummary[]
    pendingIntents: PendingIntentSummary[]
    /** Completed trades only; `/swaps` also lists failed ones. */
    recentSwaps: WalletSwapRecord[]
  }
  farms: ModuleSummary<FarmPositionItem>
  perps: ModuleSummary<PerpsPositionItem>
  options: ModuleSummary<OptionsPositionItem>
  primitives: ModuleSummary<PrimitivePositionItem> & { recentActivity: PrimitiveActivity[] }
  cover: ModuleSummary<CoverPositionItem>
  launchpad: ModuleSummary<LaunchpadPositionItem>
  risk: {
    notices: string[]
    spotNotionalQuote: number
    spotUnrealizedPnlQuote: number
    spotRealizedPnlQuote: number
    farmStakeAmount: string
    perpsSignedBaseLots: string
    perpsRealizedPnlQuote: string
    optionsLongContracts: string
    optionsWriterContracts: string
    primitiveSignedBaseLots: string
    primitiveRealizedPnlQuote: string
    primitiveSettledPayoutQuote: string
    coverNotionalQuote: string
    launchpadDepositedQuote: string
  }
}
