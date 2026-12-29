import { finalizedPage } from './finalizedPool'
import releaseMints from '../deployment/mints.json'
import { indexedPoolTrades, type HistoryDB } from './poolHistory'
import { applyOpenRanges, liquidityEvents, liquidityState, positionArrays } from './liquidity'
import { isSpotInstruction, spotFills } from './spotTrades'
import initialPrograms from '../deployment/program-account-snapshot.json'
import { walletCoverage, splNative, token2022Native } from './coverage'
import { type SpotMarket, spotMarkets, ssMarket, poolSnapshot } from './dlmm'
import {
  type AccountInfo,
  type Connection,
  type ParsedTransactionWithMeta,
  PublicKey,
  type TokenBalance,
} from '@solana/web3.js'

import {
  BATCH_INTENT_CANCELLED_OFFSET,
  BATCH_INTENT_LEN,
  BATCH_INTENT_MARKET_OFFSET,
  BATCH_INTENT_USER_OFFSET,
  BATCH_MARKET_MIN_LEN,
  batchEpochPda,
  type BatchEpochState,
  type BatchMarketConfig,
  currentEpochForSlot,
  decodeEpochState,
  decodeIntent,
  decodeMarketConfig,
} from './batchAuction'
import { decodeBase58, q64ToNumber, readU8 } from './bytes'
import type { Config } from './config'
import type {
  CandleInterval,
  IndexerCapabilities,
  IndexerModule,
  MarketCandle,
  MarketCandlesResponse,
  MarketOverview,
  ModuleSummary,
  PendingIntentSummary,
  PendingIntentsResponse,
  PerpsPositionItem,
  PortfolioResponse,
  PrimitiveActivity,
  PrimitiveHistoryResponse,
  PrimitiveMarketOverviewResponse,
  PrimitiveMarketsResponse,
  PrimitivePositionsResponse,
  SpotPositionSummary,
  SpotRoute,
  WalletSwapRecord,
  WalletSwapsResponse,
  SpotPositionsResponse,
  SolanaTokenBalance,
  SolanaTokenProgram,
  TokenMetadataBatchResponse,
  TokenMetadataResponse,
  TokenTransferFee,
  TokenTransferFeeConfig,
  TokenTransferHook,
  WalletAssetsResponse,
  WalletBalancesResponse,
  WalletStateResponse,
  WalletTransactionRecord,
  WalletTransactionsResponse,
} from './models'
import {
  coverPositionLayout,
  farmPositionLayout,
  launchpadPositionLayout,
  optionsPositionLayout,
  perpsConfigAddress,
  perpsPositionLayout,
  type PositionLayout,
  primitivePositionItem,
  primitivePositionLayout,
  riskEngineFromPerpsConfig,
} from './modulePositions'
import {
  decodePrimitiveInstruction,
  decodePrimitiveMarket,
  PRIMITIVE_MARKET_LEN,
  primitiveActivity,
  type PrimitiveMarket,
  primitiveMarketItem,
  primitiveMarketOverview,
} from './primitives'
import { readTestnet, readPoolArchive, TESTNET_HISTORY_RPC } from './transport'
import { SolanaConnection } from './solanaConnection'
import { networks, TESTNET_HOST, TESTNET_PORT, TESTNET_RPC } from './solanaIdentity'
import {
  addressText,
  programInstructions,
  tokenAccountChange,
  tokenAccountOwner,
  tokenTransfer,
  transactionError,
} from './transactions'

type CacheEntry<T> = {
  expiresAt: number
  value: T
}

type RouteConfig = Record<SpotRoute, string | null>
type TokenLeg = { mint: string; amount: number }
type BatchClaim = { tx: ParsedTransactionWithMeta; accounts: string[] }
type BatchMarket = {
  program: PublicKey
  config: BatchMarketConfig
  marketKey: string
  /** Raw units in one token. */
  tokenUnit: number
  /** Turns raw XOR per raw token unit into XOR per token. */
  priceScale: number
}
type MarketTrade = {
  timestamp: number; epoch: bigint; price: number; volumeBase: number
  raw?: { base: bigint; quote: bigint }
}
type WalletActivity = {
  wallet: string
  swaps: WalletSwapRecord[]
  primitives: PrimitiveActivity[]
  truncated: boolean
  syncedAt: number
}

const SPOT_ROUTES: SpotRoute[] = ['batch', 'dlmm', 'rfq', 'stableswap']

// First data byte of the programs' instructions.
export const BATCH_CLEAR_EPOCH = 7
export const BATCH_CLAIM = 8
export const RFQ_CREATE_REQUEST = [1, 6]
export const RFQ_SETTLE_REQUEST = 4
/** Instructions that pay the trader in the transaction that takes the payment. */
export const SWAP_INSTRUCTIONS: Record<SpotRoute, number[]> = {
  batch: [],
  dlmm: [7],
  rfq: [],
  stableswap: [4, 5, 6],
}

const BATCH_SIDE_SELL = 0
/** Base58 of two zero bytes: the cancelled flag and the claimed flag after it. */
const NOT_CANCELLED_NOT_CLAIMED = '11'
export const RFQ_REQUEST_STATUS_OFFSET = 186
const RFQ_STATUS_SETTLED = 3
/** Each settled request costs a history lookup, so only the latest are read. */
const RFQ_MAX_LOOKUPS = 20
const RFQ_REQUEST_SCAN_LIMIT = 20
// PublicNode testnet limits getMultipleAccounts to ten addresses per call.
const RPC_MAX_ACCOUNTS = 10
const MINT_DECIMALS_OFFSET = 44

const INTERVAL_SECONDS: Record<CandleInterval, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14_400,
  '1d': 86_400,
}

const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const TOKEN_2022_PROGRAM_ID = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
const CLUSTER_HEALTH_CACHE_TTL_MS = 5_000

function tokenLeg(mint: string, amount: bigint, decimals: number): TokenLeg {
  return { mint, amount: Number(amount) / 10 ** decimals }
}

type SwapContext = {
  transaction:{signatures:string[]}
  slot:number
  blockTime?:number|null
  meta?:{err:unknown}|null
}

export class IndexerService {
  private readonly connection: Connection
  private readonly cache = new Map<string, CacheEntry<unknown>>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private readonly routePrograms: RouteConfig
  private readonly quoteMint: string | null

  constructor(private readonly config: Config, readonly network: keyof typeof networks = 'mainnet', private readonly db?: HistoryDB) {
    if (network === 'testnet' && (config.host !== TESTNET_HOST || config.port !== TESTNET_PORT || config.rpcEndpoint !== TESTNET_RPC)) {
      throw new Error('Testnet requires the Solswap testnet origin and pinned testnet RPC')
    }
    this.connection = new SolanaConnection(config.rpcEndpoint, { commitment:'confirmed', fetch:readTestnet, disableRetryOnRateLimit:true })
    this.routePrograms = {
      batch: config.batchAuctionProgramId?.toBase58() ?? null,
      dlmm: config.dlmmProgramId?.toBase58() ?? null,
      rfq: config.rfqProgramId?.toBase58() ?? null,
      stableswap: config.stableswapProgramId?.toBase58() ?? null,
    }
    this.quoteMint = config.xorMint?.toBase58() ?? null
  }

  async getClusterHealth(): Promise<{
    genesisHash: string
    latestSlot: number
    syncedAt: number
  }> {
    return this.memoize('cluster-health', async () => {
      const [genesisHash, latestSlot] = await Promise.all([
        this.withRpcRetry(() => this.connection.getGenesisHash(), 'getGenesisHash'),
        this.withRpcRetry(() => this.connection.getSlot('confirmed'), 'getSlot'),
      ])
      if (genesisHash !== networks[this.network].genesisHash) {
        throw new Error('unexpected_solana_genesis_hash')
      }
      if (!Number.isSafeInteger(latestSlot) || latestSlot <= 0) {
        throw new Error('invalid_solana_latest_slot')
      }
      return {
        genesisHash,
        latestSlot,
        syncedAt: Math.floor(Date.now() / 1000),
      }
    }, Math.min(this.config.cacheTtlMs, CLUSTER_HEALTH_CACHE_TTL_MS))
  }

  async getWalletBalances(walletAddress: string): Promise<WalletBalancesResponse> {
    const wallet = new PublicKey(walletAddress)
    const cacheKey = `wallet-balances:${wallet.toBase58()}`
    return this.memoize(cacheKey, async () => {
      // Verify the cluster before disclosing the wallet. A missing program or a
      // malformed row must never become a cached zero in the native clients.
      const { latestSlot } = await this.getClusterHealth()
      const [lamports, splTokens, token2022Tokens] = await Promise.all([
        this.withRpcRetry(async () => {
          // getBalance wraps the RPC error and discards its status and code.
          const { context, value } = await this.connection.getBalanceAndContext(wallet, {
            commitment: 'confirmed', minContextSlot: latestSlot,
          })
          const slot = context.slot
          if (!Number.isSafeInteger(slot) || slot < latestSlot || slot > latestSlot + 64) {
            throw new Error('index_refresh_required')
          }
          return value
        }, 'getBalance'),
        this.loadTokenAccounts(wallet, TOKEN_PROGRAM_ID, 'spl-token', latestSlot),
        this.loadTokenAccounts(wallet, TOKEN_2022_PROGRAM_ID, 'token-2022', latestSlot),
      ])
      if (!Number.isSafeInteger(lamports) || lamports < 0) throw new Error('invalid_solana_lamports')
      const tokens = [...splTokens, ...token2022Tokens]
      const seen = new Set<string>()
      const definitions = new Map<string, string>()
      for (const token of tokens) {
        if (seen.has(token.accountAddress)) throw new Error('invalid_solana_duplicate_account')
        seen.add(token.accountAddress)
        const identity = `${token.programId}:${token.decimals}:${token.isNative}`
        if (definitions.has(token.mint) && definitions.get(token.mint) !== identity) {
          throw new Error('invalid_solana_mint_definition')
        }
        definitions.set(token.mint, identity)
      }
      tokens.sort((a, b) => {
        const byMint = a.mint.localeCompare(b.mint)
        return byMint !== 0 ? byMint : a.accountAddress.localeCompare(b.accountAddress)
      })

      return {
        wallet: wallet.toBase58(),
        coverage: walletCoverage,
        native: {
          type: 'native',
          mint: 'SOL',
          lamports: this.numberToIntegerString(lamports),
          decimals: 9,
          uiAmountString: this.formatIntegerAmount(this.numberToIntegerString(lamports), 9),
        },
        tokens,
        total: tokens.length + 1,
        syncedAt: Math.floor(Date.now() / 1000),
      }
    })
  }

  async getWalletAssets(walletAddress: string): Promise<WalletAssetsResponse> {
    const balances = await this.getWalletBalances(walletAddress)
    return {
      wallet: balances.wallet,
      coverage: balances.coverage,
      assets: [balances.native, ...balances.tokens],
      total: balances.total,
      syncedAt: balances.syncedAt,
    }
  }

  async getWalletState(walletAddress: string): Promise<WalletStateResponse> {
    const wallet = new PublicKey(walletAddress)
    const cacheKey = `wallet-state:${wallet.toBase58()}`
    return this.memoize(cacheKey, async () => {
      const account = await this.withRpcRetry(() => this.connection.getAccountInfo(wallet, 'confirmed'), 'getAccountInfo')
      if (!account) {
        return {
          wallet: wallet.toBase58(),
          exists: false,
          lamports: '0',
          owner: null,
          executable: false,
          rentEpoch: null,
          dataLength: 0,
          syncedAt: Math.floor(Date.now() / 1000),
        }
      }

      return {
        wallet: wallet.toBase58(),
        exists: true,
        lamports: this.numberToIntegerString(account.lamports),
        owner: account.owner.toBase58(),
        executable: account.executable,
        rentEpoch: account.rentEpoch == null ? null : account.rentEpoch.toString(),
        dataLength: account.data.length,
        syncedAt: Math.floor(Date.now() / 1000),
      }
    })
  }

  async getWalletTransactions(
    walletAddress: string,
    before: string | null,
    limit: number,
  ): Promise<WalletTransactionsResponse> {
    const wallet = new PublicKey(walletAddress)
    const boundedLimit = Math.max(1, Math.min(limit, this.config.accountScanLimit))
    const cacheKey = `wallet-txs:${wallet.toBase58()}:${before ?? ''}:${boundedLimit}`
    return this.memoize(cacheKey, async () => {
      const signatures = await this.withRpcRetry(
        () => this.connection.getSignaturesForAddress(wallet, {
          before: before ?? undefined,
          limit: boundedLimit,
        }),
        'getSignaturesForAddress',
      )
      const parsedTransactions = await this.loadParsedTransactions(signatures.map((entry) => entry.signature))
      const parsedBySignature = new Map(parsedTransactions.map((tx) => [tx.transaction.signatures[0], tx]))
      const transactions: WalletTransactionRecord[] = signatures.map((entry) => {
        const tx = parsedBySignature.get(entry.signature) ?? null
        return this.walletTransactionRecord(entry.signature, entry.slot, entry.blockTime ?? 0, entry.err != null, wallet.toBase58(), tx)
      })

      return {
        wallet: wallet.toBase58(),
        before,
        nextBefore: signatures.length === boundedLimit ? signatures[signatures.length - 1]?.signature ?? null : null,
        limit: boundedLimit,
        total: transactions.length,
        syncedAt: Math.floor(Date.now() / 1000),
        transactions,
      }
    })
  }

  async getTokenMetadata(mintAddress: string): Promise<TokenMetadataResponse> {
    const mint = new PublicKey(mintAddress)
    const cacheKey = `token-metadata:${mint.toBase58()}`
    return this.memoize(cacheKey, async () => {
      const syncedAt = Math.floor(Date.now() / 1000)
      const response = await this.withRpcRetry(
        () => this.connection.getParsedAccountInfo(mint, 'confirmed'),
        'getParsedAccountInfo',
      )
      const account = response.value
      if (!account) {
        return {
          mint: mint.toBase58(),
          exists: false,
          program: 'unknown',
          programId: null,
          extensions: [],
          transferFeeConfig: null,
          transferHook: null,
          decimals: null,
          supply: null,
          uiSupplyString: null,
          mintAuthority: null,
          freezeAuthority: null,
          isInitialized: null,
          name: null,
          symbol: null,
          uri: null,
          syncedAt,
        }
      }

      const parsed = (account.data as any)?.parsed?.info ?? null
      const decimals = typeof parsed?.decimals === 'number' ? parsed.decimals : null
      const supply = typeof parsed?.supply === 'string' ? parsed.supply : null
      const programId = account.owner.toBase58()
      const extensions = this.tokenExtensions(parsed)
      return {
        mint: mint.toBase58(),
        exists: true,
        program: this.tokenProgramName(programId),
        programId,
        extensions,
        transferFeeConfig: this.tokenTransferFeeConfig(parsed),
        transferHook: this.tokenTransferHook(parsed, mint),
        decimals,
        supply,
        uiSupplyString: supply != null && decimals != null ? this.formatIntegerAmount(supply, decimals) : null,
        mintAuthority: typeof parsed?.mintAuthority === 'string' ? parsed.mintAuthority : null,
        freezeAuthority: typeof parsed?.freezeAuthority === 'string' ? parsed.freezeAuthority : null,
        isInitialized: typeof parsed?.isInitialized === 'boolean' ? parsed.isInitialized : null,
        name: null,
        symbol: null,
        uri: null,
        syncedAt,
      }
    })
  }

  async getTokenMetadataBatch(mintAddresses: string[]): Promise<TokenMetadataBatchResponse> {
    const uniqueMints = [...new Set(mintAddresses)]
    const tokens = await Promise.all(uniqueMints.map((mint) => this.getTokenMetadata(mint)))
    return {
      total: tokens.length,
      syncedAt: Math.floor(Date.now() / 1000),
      tokens,
    }
  }

  private async loadTokenAccounts(
    owner: PublicKey,
    programId: PublicKey,
    program: SolanaTokenProgram,
    minSlot: number,
  ): Promise<SolanaTokenBalance[]> {
    // Public testnet exposes keyed reads. Derive every address we advertise
    // and validate its owner and mint, even if another ATA is missing.
    const nativeMint = program === 'spl-token' ? splNative : token2022Native
    const mints = program === 'spl-token' ? walletCoverage.splMints : walletCoverage.token2022Mints
    const associatedProgram = new PublicKey('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
    const keys = mints.map(mint => PublicKey.findProgramAddressSync(
      [owner.toBuffer(), programId.toBuffer(), new PublicKey(mint).toBuffer()], associatedProgram,
    )[0])
    const response = await this.withRpcRetry(
      () => this.connection.getMultipleParsedAccounts(keys, { commitment: 'confirmed', minContextSlot: minSlot }),
      'getMultipleParsedAccounts',
    )
    const slot = response.context?.slot
    if (!Number.isSafeInteger(slot) || slot < minSlot || slot > minSlot + 64 ||
        !Array.isArray(response.value) || response.value.length !== keys.length) {
      throw new Error('invalid_solana_token_context')
    }
    return response.value.flatMap((account, i) => {
      if (account === null) return []
      return [{ account, pubkey: keys[i], mint: mints[i] }]
    }).map((entry) => {
      const data = entry.account.data
      const parsed = 'parsed' in data ? data.parsed : null
      const info = parsed?.info
      const tokenAmount = info?.tokenAmount
      const amount = tokenAmount?.amount
      const decimals = tokenAmount?.decimals
      if (entry.account.executable !== false || !entry.account.owner?.equals(programId) ||
          parsed?.type !== 'account' || info?.owner !== owner.toBase58() ||
          info.mint !== entry.mint || !this.canonicalMint(info.mint) ||
          (info.state !== 'initialized' && info.state !== 'frozen') || typeof info.isNative !== 'boolean' ||
          typeof amount !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(amount) || BigInt(amount) > 0xffff_ffff_ffff_ffffn ||
          !Number.isInteger(decimals) || decimals < 0 || decimals > 255 ||
          (info.isNative && (info.mint !== nativeMint || decimals !== 9))) {
        throw new Error('invalid_solana_token_account')
      }
      return {
        type: 'token',
        accountAddress: entry.pubkey.toBase58(),
        mint: info.mint,
        owner: info.owner,
        program,
        programId: programId.toBase58(),
        amount,
        decimals,
        uiAmountString: this.formatIntegerAmount(amount, decimals),
        state: info.state,
        isNative: info.isNative,
        delegatedAmount: this.parsedTokenAmount(info.delegatedAmount),
        rentExemptReserve: this.parsedTokenAmount(info.rentExemptReserve),
      }
    })
  }

  private canonicalMint(value: string): boolean {
    if (value.length < 32 || value.length > 44) return false
    try {
      return new PublicKey(value).toBase58() === value
    } catch {
      return false
    }
  }

  private walletTransactionRecord(
    signature: string,
    slot: number,
    blockTime: number,
    signatureFailed: boolean,
    wallet: string,
    tx: ParsedTransactionWithMeta | null,
  ): WalletTransactionRecord {
    if (!tx) {
      return {
        signature,
        slot,
        timestamp: blockTime,
        status: signatureFailed ? 'failed' : 'success',
        feeLamports: null,
        nativeBalanceChangeLamports: null,
        tokenBalanceChanges: [],
        programIds: [],
        solswapRoute: null,
      }
    }

    return {
      signature,
      slot: tx.slot,
      timestamp: tx.blockTime ?? blockTime,
      status: tx.meta?.err || signatureFailed ? 'failed' : 'success',
      feeLamports: tx.meta?.fee == null ? null : this.numberToIntegerString(tx.meta.fee),
      nativeBalanceChangeLamports: this.nativeBalanceChangeLamports(tx, wallet),
      tokenBalanceChanges: this.walletTokenBalanceChanges(tx, wallet),
      programIds: [...this.collectProgramIds(tx)].sort(),
      solswapRoute: this.detectRoute(tx),
    }
  }

  private nativeBalanceChangeLamports(tx: ParsedTransactionWithMeta, wallet: string): string | null {
    let seen = false
    let delta = 0n
    for (let index = 0; index < tx.transaction.message.accountKeys.length; index += 1) {
      if (addressText(tx.transaction.message.accountKeys[index]) !== wallet) continue
      const pre = tx.meta?.preBalances?.[index]
      const post = tx.meta?.postBalances?.[index]
      if (pre == null || post == null) continue
      seen = true
      delta += BigInt(Math.trunc(post)) - BigInt(Math.trunc(pre))
    }
    return seen ? delta.toString() : null
  }

  private walletTokenBalanceChanges(tx: ParsedTransactionWithMeta, wallet: string) {
    const before = this.ownerMintRawAmounts(tx.meta?.preTokenBalances ?? [], wallet)
    const after = this.ownerMintRawAmounts(tx.meta?.postTokenBalances ?? [], wallet)
    const mints = new Set([...before.keys(), ...after.keys()])
    return [...mints]
      .map((mint) => {
        const pre = before.get(mint)
        const post = after.get(mint)
        const preAmount = pre?.amount ?? 0n
        const postAmount = post?.amount ?? 0n
        const decimals = post?.decimals ?? pre?.decimals ?? 0
        const amountDelta = postAmount - preAmount
        return {
          mint,
          preAmount: preAmount.toString(),
          postAmount: postAmount.toString(),
          amountDelta: amountDelta.toString(),
          decimals,
          uiAmountDeltaString: this.formatSignedIntegerAmount(amountDelta.toString(), decimals),
        }
      })
      .filter((entry) => entry.amountDelta !== '0')
      .sort((a, b) => a.mint.localeCompare(b.mint))
  }

  private ownerMintRawAmounts(balances: TokenBalance[], wallet: string): Map<string, { amount: bigint; decimals: number }> {
    const totals = new Map<string, { amount: bigint; decimals: number }>()
    for (const balance of balances) {
      if (balance.owner !== wallet) continue
      const amount = this.parseIntegerAmount(balance.uiTokenAmount.amount)
      const existing = totals.get(balance.mint) ?? { amount: 0n, decimals: balance.uiTokenAmount.decimals }
      existing.amount += amount
      existing.decimals = balance.uiTokenAmount.decimals
      totals.set(balance.mint, existing)
    }
    return totals
  }

  private parsedTokenAmount(value: unknown): string | null {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object' && typeof (value as { amount?: unknown }).amount === 'string') {
      return (value as { amount: string }).amount
    }
    return null
  }

  private tokenProgramName(programId: string): SolanaTokenProgram | 'unknown' {
    if (programId === TOKEN_PROGRAM_ID.toBase58()) return 'spl-token'
    if (programId === TOKEN_2022_PROGRAM_ID.toBase58()) return 'token-2022'
    return 'unknown'
  }

  private tokenExtensions(parsed: unknown): string[] {
    return [...new Set(this.tokenExtensionEntries(parsed).map((entry) => entry.extension))].sort()
  }

  private tokenTransferFeeConfig(parsed: unknown): TokenTransferFeeConfig | null {
    const state = this.tokenExtensionState(parsed, 'transferFeeConfig')
    if (!state) return null

    return {
      transferFeeConfigAuthority: this.stringOrNull(state.transferFeeConfigAuthority),
      withdrawWithheldAuthority: this.stringOrNull(state.withdrawWithheldAuthority),
      withheldAmount: this.integerStringOrNull(state.withheldAmount),
      olderTransferFee: this.tokenTransferFee(state.olderTransferFee),
      newerTransferFee: this.tokenTransferFee(state.newerTransferFee),
    }
  }

  private tokenTransferHook(parsed: unknown, mint: PublicKey): TokenTransferHook | null {
    const state = this.tokenExtensionState(parsed, 'transferHook')
    if (!state) return null
    const programId = this.stringOrNull(state.programId)

    return {
      authority: this.stringOrNull(state.authority),
      programId,
      extraAccountMetasAddress: programId == null ? null : this.transferHookExtraAccountMetasAddress(mint, programId),
    }
  }

  private transferHookExtraAccountMetasAddress(mint: PublicKey, programId: string): string | null {
    try {
      const [address] = PublicKey.findProgramAddressSync(
        [Buffer.from('extra-account-metas'), mint.toBuffer()],
        new PublicKey(programId),
      )
      return address.toBase58()
    } catch {
      return null
    }
  }

  private tokenTransferFee(value: unknown): TokenTransferFee | null {
    if (!this.isRecord(value)) return null

    return {
      epoch: this.integerStringOrNull(value.epoch),
      maximumFee: this.integerStringOrNull(value.maximumFee),
      transferFeeBasisPoints: this.integerNumberOrNull(value.transferFeeBasisPoints),
    }
  }

  private tokenExtensionState(parsed: unknown, extensionName: string): Record<string, unknown> | null {
    const entry = this.tokenExtensionEntries(parsed).find((candidate) => candidate.extension === extensionName)
    return this.isRecord(entry?.state) ? entry.state : null
  }

  private tokenExtensionEntries(parsed: unknown): Array<{ extension: string; state: unknown }> {
    if (!this.isRecord(parsed) || !Array.isArray(parsed.extensions)) return []

    return parsed.extensions.flatMap((entry: unknown) => {
      if (!this.isRecord(entry) || typeof entry.extension !== 'string') return []
      return [{ extension: entry.extension, state: entry.state }]
    })
  }

  private stringOrNull(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null
  }

  private integerStringOrNull(value: unknown): string | null {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value.toString()
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null
    return value
  }

  private integerNumberOrNull(value: unknown): number | null {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) return null
    const parsed = Number.parseInt(value, 10)
    return Number.isSafeInteger(parsed) ? parsed : null
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return value != null && typeof value === 'object' && !Array.isArray(value)
  }

  private parseIntegerAmount(value: string): bigint {
    try {
      return BigInt(value)
    } catch {
      return 0n
    }
  }

  private numberToIntegerString(value: number): string {
    if (!Number.isFinite(value)) return '0'
    return BigInt(Math.trunc(value)).toString()
  }

  private formatSignedIntegerAmount(value: string, decimals: number): string {
    const negative = value.startsWith('-')
    const formatted = this.formatIntegerAmount(negative ? value.slice(1) : value, decimals)
    if (!negative || formatted === '0') return formatted
    return `-${formatted}`
  }

  private formatIntegerAmount(value: string, decimals: number): string {
    const normalizedDecimals = Math.max(0, decimals)
    const digits = value.replace(/^\+/, '').replace(/^0+(?=\d)/, '') || '0'
    if (normalizedDecimals === 0) return digits
    const padded = digits.padStart(normalizedDecimals + 1, '0')
    const integerPart = padded.slice(0, -normalizedDecimals) || '0'
    const fractionPart = padded.slice(-normalizedDecimals).replace(/0+$/, '')
    return fractionPart.length === 0 ? integerPart : `${integerPart}.${fractionPart}`
  }

  getCapabilities(): IndexerCapabilities {
    return {
      enabledRoutes: SPOT_ROUTES.filter((route) => this.routePrograms[route] !== null),
      routePrograms: { ...this.routePrograms },
      modulePrograms: {
        farms: this.config.farmsProgramId?.toBase58() ?? null,
        perps: this.config.perpsProgramId?.toBase58() ?? null,
        options: this.config.optionsProgramId?.toBase58() ?? null,
        primitives: this.config.primitivesProgramId?.toBase58() ?? null,
        cover: this.config.coverProgramId?.toBase58() ?? null,
        launchpad: this.config.launchpadProgramId?.toBase58() ?? null,
      },
      features: { primitiveHistory: this.config.primitivesProgramId !== null },
      quoteMint: this.quoteMint,
      limits: {
        accountScanLimit: this.config.accountScanLimit,
        marketScanLimit: this.config.marketScanLimit,
        rpcBatchSize: this.config.rpcBatchSize,
        rpcBatchConcurrency: this.config.rpcBatchConcurrency,
        cacheTtlMs: this.config.cacheTtlMs,
        cacheMaxEntries: this.config.cacheMaxEntries,
      },
      runtime: { cacheEntries: this.cache.size, inFlightRequests: this.inFlight.size },
    }
  }

  async getWalletSwaps(walletAddress: string, marketKey?: string | null): Promise<WalletSwapsResponse> {
    const { wallet, swaps, syncedAt } = await this.walletActivity(walletAddress)
    const selected = marketKey ? swaps.filter((entry) => entry.marketKey === marketKey) : swaps
    return { wallet, total: selected.length, syncedAt, swaps: selected }
  }

  async getSpotPositions(walletAddress: string): Promise<SpotPositionsResponse> {
    const { wallet, swaps, syncedAt } = await this.walletActivity(walletAddress)
    const positions = this.summarizePositions(swaps)
    return { wallet, total: positions.length, syncedAt, positions }
  }

  async getPendingIntents(walletAddress: string, marketAddress?: string | null): Promise<PendingIntentsResponse> {
    const wallet = new PublicKey(walletAddress)
    return this.memoize(`pending-intents:${wallet.toBase58()}:${marketAddress ?? ''}`, async () => {
      const program = this.config.batchAuctionProgramId
      // An order stays pending until its owner claims or cancels it, however old its epoch is.
      const accounts = program
        ? await this.programAccounts(program, BATCH_INTENT_LEN, [
            { offset: BATCH_INTENT_USER_OFFSET, bytes: wallet.toBase58() },
            { offset: BATCH_INTENT_CANCELLED_OFFSET, bytes: NOT_CANCELLED_NOT_CLAIMED },
            ...(marketAddress ? [{ offset: BATCH_INTENT_MARKET_OFFSET, bytes: marketAddress }] : []),
          ])
        : []
      const intents = await Promise.all(accounts.map(async ({ data }): Promise<PendingIntentSummary> => {
        const intent = decodeIntent(data)
        const intentMarket = intent.market.toBase58()
        const market = await this.batchMarket(intentMarket)
        const price = q64ToNumber(intent.priceQ64_64)
        return {
          id: `${wallet.toBase58()}:${intentMarket}:${intent.epoch}`,
          marketAddress: intentMarket,
          wallet: wallet.toBase58(),
          epoch: intent.epoch.toString(),
          side: intent.side === BATCH_SIDE_SELL ? 'sell' : 'buy',
          amountIn: intent.amountIn.toString(),
          minOut: intent.minOut.toString(),
          filledIn: intent.filledIn.toString(),
          amountOut: intent.amountOut.toString(),
          refundIn: intent.refundIn.toString(),
          priceQuote: price === null || !market ? null : price * market.priceScale,
          cleared: intent.cleared,
          cancelled: intent.cancelled,
          claimed: intent.claimed,
        }
      }))
      return {
        wallet: wallet.toBase58(),
        marketAddress: marketAddress ?? null,
        syncedAt: this.now(),
        intents: intents.sort((a, b) => Number(BigInt(b.epoch) - BigInt(a.epoch)) || a.id.localeCompare(b.id)),
      }
    })
  }

  private spotTrades(tx: ParsedTransactionWithMeta, selected?: SpotMarket) {
    return this.formatFills(tx,spotFills(tx,selected))
  }

  private formatFills(tx: SwapContext, fills: ReturnType<typeof spotFills>) {
    return fills.map(({market,wallet,position,payMint,receiveMint,paid,received}) => {
      const row = this.swapRecord(tx, 'dlmm', tokenLeg(payMint, paid, 9), tokenLeg(receiveMint, received, 9))
      return {
        ...row, id: fills.length > 1 ? row.id + ':' + position : row.id,
        marketAddress: market.address, wallet, instruction: position,
        payRaw: paid.toString(), receiveRaw: received.toString(),
      }
    })
  }

  private async marketReader(market: SpotMarket): Promise<Connection> {
    if (this.network !== 'testnet' || market.address === ssMarket.address) return this.connection
    return this.memoize('secondary-testnet-pool-archive', async () => {
      const rpc = new SolanaConnection(TESTNET_HISTORY_RPC, {
        commitment:'finalized', fetch:readPoolArchive, disableRetryOnRateLimit:true,
      })
      const genesis = await this.withRpcRetry(() => rpc.getGenesisHash(), 'getGenesisHash')
      if (genesis !== networks.testnet.genesisHash) throw new Error('unexpected_solana_genesis_hash')
      return rpc
    }, CLUSTER_HEALTH_CACHE_TTL_MS)
  }

  private async poolHistory(market:SpotMarket, before:string|null, limit:number) {
    // A known finalized cursor has an immutable suffix. Newer pages and
    // other markets keep using the live signature and transaction readers.
    const stored=this.network==='testnet'?finalizedPage(market.address,before,limit):null
    if (stored) {
      const signatures=stored.rows.map(({signature,slot})=>({signature,slot}))
      return {stored,txs:[],signatures,page:signatures.slice(0,limit)}
    }
    const rpc = await this.marketReader(market)
    const signatures = await this.withRpcRetry(
      () => rpc.getSignaturesForAddress(market.pool,
        {limit:limit + 1, before:before ?? undefined}, 'finalized'),
      'getSignaturesForAddress',
    )
    const page = signatures.slice(0,limit)
    const confirmed = page.filter(item => !item.err)
    const txs = await this.loadParsedTransactions(confirmed.map(item => item.signature), 'finalized', rpc)
    if (txs.length !== confirmed.length ||
        txs.some((tx,i) => !tx.meta || tx.meta.err || tx.slot !== confirmed[i].slot ||
          tx.transaction.signatures[0] !== confirmed[i].signature)) {
      throw new Error('incomplete_trade_history')
    }
    return {stored:null,txs,page,signatures}
  }

  async getLiquidity(before:string|null, wallet:string|null=null, market:SpotMarket=ssMarket) {
    const {stored,txs,page,signatures}=await this.poolHistory(market,before,16)
    // Page boundaries belong to pool signatures. Filter by wallet only after
    // choosing the page, so callers see the same cursor even on empty pages.
    const bySignature=new Map(txs.map(tx=>[tx.transaction.signatures[0],liquidityEvents(tx,market)]))
    for (const event of stored?.events??[]) {
      const group=bySignature.get(event.signature)??[]
      group.push(event)
      bySignature.set(event.signature,group)
    }
    const pageEvents=()=>page.flatMap(row=>bySignature.get(row.signature)??[])
    const pageKeys=()=>[...new Set(pageEvents().flatMap(e=>e.position?[e.position]:[]))]
    const shorten=()=>{
      // Never skip or split the last transaction to manufacture a partial result.
      if (page.length<=1) throw new Error('incomplete_liquidity_history')
      page.pop()
    }
    let keys=pageKeys()
    while (1+keys.length>RPC_MAX_ACCOUNTS) {
      shorten()
      keys=pageKeys()
    }
    const fetch=(addresses:PublicKey[],slot?:number)=>this.withRpcRetry(
      ()=>this.connection.getMultipleAccountsInfoAndContext(addresses,{commitment:'finalized',minContextSlot:slot}),
      'getMultipleAccountsInfoAndContext',
    )
    const addresses=[market.address,...keys].map(k=>new PublicKey(k))
    const first=await fetch(addresses,page[0]?.slot)
    if (first.value.length!==addresses.length) throw new Error('incomplete_liquidity_history')
    // A position's range can require several bin arrays. Removing a suffix
    // preserves first-seen key order, so the discovery read stays valid.
    const required=()=>positionArrays(keys,first.value.slice(1,1+keys.length),market.pool)
    let spec=required()
    while (1+keys.length+spec.length>RPC_MAX_ACCOUNTS) {
      shorten()
      keys=pageKeys()
      spec=required()
    }
    const snapshot=spec.length
      ? await fetch([...addresses.slice(0,1+keys.length),...spec.map(v=>v.key)],first.context.slot)
      : {context:first.context,value:first.value.slice(0,1+keys.length)}
    const allEvents=pageEvents()
    const state=liquidityState(allEvents,keys,snapshot.value,spec,market)
    const events=wallet?allEvents.filter(e=>e.wallet===wallet):allEvents
    if (wallet) state.positions=state.positions.filter(p=>p.wallet===wallet)
    const limit=page.length
    const nextBefore=signatures.length>limit?page[limit-1].signature:null
    if (nextBefore && events.some(e=>e.position && e.lowerBinId===null)) {
      // One extra signature query and at most three transaction reads, shared
      // across all missing positions. With two attempts per call this caps
      // health + both scans + both account reads at 2*(2+17+4+2) requests.
      const older=await this.poolHistory(market,nextBefore,3)
      const seen=new Set(page.map(entry=>entry.signature))
      if (older.page[0]?.signature!==signatures[limit].signature ||
          older.page[0]?.slot!==signatures[limit].slot) throw new Error('incomplete_liquidity_history')
      let slot=page[limit-1].slot
      for (const entry of older.page) {
        if (entry.slot>slot || seen.has(entry.signature)) throw new Error('incomplete_liquidity_history')
        seen.add(entry.signature)
        slot=entry.slot
      }
      // Do not emit lookup events or advance the page cursor. A range whose
      // open is outside this budget stays null on the otherwise valid event.
      applyOpenRanges(events,older.stored?.events??older.txs.flatMap(tx=>liquidityEvents(tx,market)))
    }
    return {marketAddress:market.address,marketKey:market.key,wallet,events,...state,total:events.length,
      slot:snapshot.context.slot,commitment:'finalized',syncedAt:this.now(),scanned:page.length,
      before,nextBefore,hasMore:!!nextBefore}
  }

  async getIndexedTrades(db: HistoryDB, market: SpotMarket) {
    let reader: Promise<Connection> | undefined
    const getReader = () => reader ??= this.marketReader(market)
    return indexedPoolTrades(db,market,
      (before,limit) => this.withRpcRetry(
        async () => (await getReader()).getSignaturesForAddress(market.pool, {before,limit}, 'finalized'),
        'getSignaturesForAddress',
      ),
      async signatures => this.loadParsedTransactions(signatures, 'finalized', await getReader()),
    )
  }

  async getSpotTrades(market: SpotMarket, before: string | null = null) {
    return this.memoize('spot-trades:' + market.address + ':' + (before ?? ''), async () => {
      const limit = this.config.marketScanLimit
      const {stored,txs,page,signatures}=await this.poolHistory(market,before,limit)
      // The RPC is newest first. The last executed fill in each tx also comes first.
      const swaps = stored ? stored.rows.slice(0,limit).flatMap(({signature,slot,timestamp,fills}) =>
        this.formatFills({transaction:{signatures:[signature]},slot,blockTime:timestamp},
          fills.map(({instruction,wallet,side,payRaw,receiveRaw})=>({
            market,wallet,position:instruction,paid:BigInt(payRaw),received:BigInt(receiveRaw),
            payMint:side==='sell'?market.baseMint:releaseMints.xor,
            receiveMint:side==='sell'?releaseMints.xor:market.baseMint,
          })))) : txs.flatMap(tx => this.spotTrades(tx,market).reverse())
      const nextBefore = signatures.length > limit ? page[limit - 1].signature : null
      return { marketAddress:market.address, marketKey:market.key, swaps, total:swaps.length, before, nextBefore,
        hasMore:!!nextBefore, scanned:page.length, commitment:'finalized', syncedAt:this.now() }
    })
  }

  async getMarketCandles(
    marketAddress: string,
    interval: CandleInterval,
    limit: number,
  ): Promise<MarketCandlesResponse> {
    return this.memoize(`market-candles:${marketAddress}:${interval}:${limit}`, async () => {
      const spot = spotMarkets.get(marketAddress)
      if (spot) {
        const recent = await this.getSpotTrades(spot)
        const trades = [...recent.swaps].reverse().map(swap => ({
          timestamp:swap.timestamp, epoch:BigInt(swap.slot), price:swap.priceQuote!, volumeBase:swap.qty!,
          raw: {
            base:BigInt(swap.side === 'sell' ? swap.payRaw : swap.receiveRaw),
            quote:BigInt(swap.side === 'sell' ? swap.receiveRaw : swap.payRaw),
          },
        }))
        return {marketAddress, marketKey:recent.marketKey, interval, syncedAt:recent.syncedAt,
          candles:this.aggregateCandles(trades,interval).slice(-limit), truncated:recent.hasMore}
      }
      const market = await this.batchMarket(marketAddress)
      return {
        marketAddress,
        marketKey: market?.marketKey ?? 'unknown',
        interval,
        syncedAt: this.now(),
        candles: market
          ? this.aggregateCandles(await this.marketAuctions(marketAddress, market), interval).slice(-limit)
          : [],
      }
    })
  }

  async getMarketOverview(marketAddress: string): Promise<MarketOverview> {
    return this.memoize(`market-overview:${marketAddress}`, async () => {
      const spot = spotMarkets.get(marketAddress)
      if (spot) {
        const [account] = await this.loadAccounts([marketAddress])
        return poolSnapshot(account,spot)
      }
      const market = await this.batchMarket(marketAddress)
      const { candles } = await this.getMarketCandles(marketAddress, '1h', 48)
      const first = candles[0]
      const last = candles[candles.length - 1]
      const currentPriceQuote = last?.close ?? null

      let currentEpoch: bigint | null = null
      let epochState: BatchEpochState | null = null
      if (market) {
        const slot = BigInt(await this.withRpcRetry(() => this.connection.getSlot('confirmed'), 'getSlot'))
        currentEpoch = currentEpochForSlot(slot, market.config.scheduleStartSlot, market.config.auctionDurationSlots)
        if (currentEpoch !== null) {
          const [epochAccount] = await this.loadAccounts([
            batchEpochPda(market.program, new PublicKey(marketAddress), currentEpoch).toBase58(),
          ])
          if (epochAccount?.owner.equals(market.program)) epochState = decodeEpochState(epochAccount.data)
        }
      }

      return {
        marketAddress,
        marketKey: market?.marketKey ?? 'unknown',
        assetMint: market?.config.mintToken.toBase58() ?? 'unknown',
        quoteMint: market?.config.mintXor.toBase58() ?? 'unknown',
        currentPriceQuote,
        currentPriceUsd: this.usd(currentPriceQuote),
        sessionHighQuote: last ? Math.max(...candles.map((entry) => entry.high)) : null,
        sessionLowQuote: last ? Math.min(...candles.map((entry) => entry.low)) : null,
        sessionChangePct: first && last && first.open > 0 ? ((last.close - first.open) / first.open) * 100 : null,
        demandSkewPct: epochState ? this.computeDemandSkew(epochState.totalTokenSupply, epochState.totalTokenDemand) : null,
        currentEpoch: currentEpoch?.toString() ?? null,
        epochCleared: epochState?.cleared ?? null,
        totalTokenSupply: epochState?.totalTokenSupply.toString() ?? null,
        totalTokenDemand: epochState?.totalTokenDemand.toString() ?? null,
        totalTokenCleared: epochState?.totalTokenCleared.toString() ?? null,
        syncedAt: this.now(),
      }
    })
  }

  async getPortfolio(walletAddress: string): Promise<PortfolioResponse> {
    const wallet = new PublicKey(walletAddress)
    return this.memoize(`portfolio:${wallet.toBase58()}`, async () => {
      const { config } = this
      const [activity, pending, farms, perps, options, primitives, cover, launchpad] = await Promise.all([
        this.walletActivity(walletAddress),
        this.getPendingIntents(walletAddress),
        this.moduleSummary('farms', config.farmsProgramId, farmPositionLayout, wallet),
        this.perpsSummary(wallet),
        this.moduleSummary('options', config.optionsProgramId, optionsPositionLayout, wallet),
        this.getPrimitivePositions(walletAddress),
        this.moduleSummary('cover', config.coverProgramId, coverPositionLayout, wallet),
        this.moduleSummary('launchpad', config.launchpadProgramId, launchpadPositionLayout, wallet),
      ])
      const positions = this.summarizePositions(activity.swaps)
      const recentSwaps = activity.swaps.filter((entry) => entry.status === 'success')
      const sum = (amounts: string[]) => amounts.reduce((total, amount) => total + BigInt(amount), 0n).toString()
      const sumNumbers = (amounts: number[]) => amounts.reduce((total, amount) => total + amount, 0)

      return {
        wallet: wallet.toBase58(),
        syncedAt: this.now(),
        totals: {
          spotPositions: positions.length,
          pendingIntents: pending.intents.length,
          recentSwaps: recentSwaps.length,
          farmPositions: farms.total,
          perpsPositions: perps.total,
          optionsPositions: options.total,
          primitivePositions: primitives.total,
          coverPositions: cover.total,
          launchpadPositions: launchpad.total,
        },
        spot: { positions, pendingIntents: pending.intents, recentSwaps },
        farms,
        perps,
        options,
        primitives: {
          status: primitives.status,
          total: primitives.total,
          items: primitives.positions,
          notices: primitives.notices,
          recentActivity: activity.primitives,
        },
        cover,
        launchpad,
        risk: {
          notices: [
            ...(this.quoteMint ? [] : ['xor_mint_not_configured']),
            ...(activity.truncated ? [`spot_history_limited_to_last_${config.accountScanLimit}_transactions`] : []),
          ],
          spotNotionalQuote: sumNumbers(positions.map((entry) => entry.qty * (entry.lastPriceQuote ?? 0))),
          spotUnrealizedPnlQuote: sumNumbers(positions.map((entry) => entry.unrealizedPnlQuote)),
          spotRealizedPnlQuote: sumNumbers(positions.map((entry) => entry.realizedPnlQuote)),
          farmStakeAmount: sum(farms.items.map((entry) => entry.amount)),
          perpsSignedBaseLots: sum(perps.items.map((entry) => entry.signedBaseLots)),
          perpsRealizedPnlQuote: sum(perps.items.map((entry) => entry.realizedPnlQuote)),
          optionsLongContracts: sum(options.items.map((entry) => entry.longContracts)),
          optionsWriterContracts: sum(options.items.map((entry) => entry.writerContracts)),
          primitiveSignedBaseLots: sum(primitives.positions.map((entry) => entry.signedBaseLots)),
          primitiveRealizedPnlQuote: sum(primitives.positions.map((entry) => entry.realizedPnlQuote)),
          primitiveSettledPayoutQuote: sum(primitives.positions.map((entry) => entry.settledPayoutQuote)),
          coverNotionalQuote: sum(cover.items.filter(coverPositionLayout.isOpen).map((entry) => entry.notionalQuote)),
          launchpadDepositedQuote: sum(
            launchpad.items.filter((entry) => !entry.refundClaimed).map((entry) => entry.depositedQuote),
          ),
        },
      }
    })
  }

  async getPrimitivePositions(walletAddress: string): Promise<PrimitivePositionsResponse> {
    const wallet = new PublicKey(walletAddress)
    return this.memoize(`primitive-positions:${wallet.toBase58()}`, async () => {
      const { status, total, items, notices } = await this.moduleSummary(
        'primitives',
        this.config.primitivesProgramId,
        primitivePositionLayout,
        wallet,
      )
      const markets = await this.loadPrimitiveMarkets(items.map((entry) => entry.market))
      return {
        status,
        wallet: wallet.toBase58(),
        total,
        syncedAt: this.now(),
        positions: items.map((entry) => primitivePositionItem(entry, markets.get(entry.market))),
        notices,
      }
    })
  }

  async getPrimitiveMarkets(): Promise<PrimitiveMarketsResponse> {
    return this.memoize('primitive-markets', async () => {
      const program = this.config.primitivesProgramId
      const accounts = program ? await this.programAccounts(program, PRIMITIVE_MARKET_LEN) : []
      const markets = accounts
        .map(({ address, data }) => ({ address, market: decodePrimitiveMarket(data) }))
        .sort((a, b) => (a.market.marketId < b.market.marketId ? -1 : 1))
        .map(({ address, market }) => primitiveMarketItem(address, market))
      return {
        status: program ? 'configured' : 'unconfigured',
        total: markets.length,
        syncedAt: this.now(),
        markets,
      }
    })
  }

  async getPrimitiveMarketOverview(marketAddress: string): Promise<PrimitiveMarketOverviewResponse> {
    return this.memoize(`primitive-market:${marketAddress}`, async () => {
      const market = (await this.loadPrimitiveMarkets([marketAddress])).get(marketAddress)
      return {
        status: this.config.primitivesProgramId ? 'configured' : 'unconfigured',
        marketAddress,
        syncedAt: this.now(),
        overview: market ? primitiveMarketOverview(marketAddress, market) : null,
      }
    })
  }

  async getPrimitiveWalletHistory(
    walletAddress: string,
    before: string | null,
    limit: number,
    marketAddress: string | null,
  ): Promise<PrimitiveHistoryResponse> {
    return this.primitiveHistory(
      { wallet: walletAddress, marketAddress },
      walletAddress,
      before,
      Math.min(limit, this.config.accountScanLimit),
    )
  }

  async getPrimitiveMarketHistory(
    marketAddress: string,
    before: string | null,
    limit: number,
  ): Promise<PrimitiveHistoryResponse> {
    return this.primitiveHistory(
      { wallet: null, marketAddress },
      marketAddress,
      before,
      Math.min(limit, this.config.marketScanLimit),
    )
  }

  private async primitiveHistory(
    filter: { wallet: string | null; marketAddress: string | null },
    scannedAddress: string,
    before: string | null,
    scanLimit: number,
  ): Promise<PrimitiveHistoryResponse> {
    const cacheKey = `primitive-history:${filter.wallet ?? ''}:${filter.marketAddress ?? ''}:${before ?? ''}:${scanLimit}`
    return this.memoize(cacheKey, async () => {
      const configured = this.config.primitivesProgramId !== null
      const { transactions, nextBefore } = configured
        ? await this.scanTransactions(scannedAddress, scanLimit, before)
        : { transactions: [], nextBefore: null }
      const activities = await this.primitiveActivities(transactions, filter)
      return {
        status: configured ? 'configured' : 'unconfigured',
        ...filter,
        syncedAt: this.now(),
        scanLimit,
        before,
        nextBefore,
        hasMore: nextBefore !== null,
        total: activities.length,
        activities,
        notices: configured ? [] : ['primitives_program_not_configured'],
      }
    })
  }

  private async primitiveActivities(
    transactions: ParsedTransactionWithMeta[],
    filter: { wallet: string | null; marketAddress: string | null },
  ): Promise<PrimitiveActivity[]> {
    if (!this.config.primitivesProgramId) return []
    const program = new Set([this.config.primitivesProgramId.toBase58()])
    const rows = transactions.flatMap((tx) =>
      programInstructions(tx, program).flatMap(({ position, accounts, data }) => {
        const instruction = decodePrimitiveInstruction(data, accounts)
        if (!instruction) return []
        if (filter.marketAddress && instruction.market !== filter.marketAddress) return []
        if (filter.wallet && ![instruction.wallet, instruction.counterparty, ...accounts].includes(filter.wallet)) return []
        return [{ tx, position, instruction }]
      }),
    )
    const markets = await this.loadPrimitiveMarkets(rows.flatMap(({ instruction }) => instruction.market ?? []))
    return rows.map(({ tx, position, instruction }) => {
      const signature = tx.transaction.signatures[0] ?? 'unknown'
      const error = transactionError(tx)
      return primitiveActivity(
        {
          id: `${signature}:${position}`,
          signature,
          slot: tx.slot,
          timestamp: tx.blockTime ?? 0,
          status: error ? 'failed' : 'success',
          error,
        },
        instruction,
        markets.get(instruction.market ?? ''),
      )
    })
  }

  private async loadPrimitiveMarkets(addresses: string[]): Promise<Map<string, PrimitiveMarket>> {
    const program = this.config.primitivesProgramId
    const unique = program ? [...new Set(addresses)] : []
    const accounts = await this.loadAccounts(unique)
    return new Map(accounts.flatMap((account, index): Array<[string, PrimitiveMarket]> =>
      account && account.owner.equals(program as PublicKey) && account.data.length === PRIMITIVE_MARKET_LEN
        ? [[unique[index], decodePrimitiveMarket(account.data)]]
        : []))
  }

  private async moduleSummary<T extends { id: string }>(
    module: IndexerModule,
    program: PublicKey | null,
    layout: PositionLayout<T>,
    wallet: PublicKey,
  ): Promise<ModuleSummary<T>> {
    if (!program) return { status: 'unconfigured', total: 0, items: [], notices: [`${module}_program_not_configured`] }
    const accounts = await this.programAccounts(program, layout.size, [
      { offset: layout.userOffset, bytes: wallet.toBase58() },
      ...(layout.match ? [layout.match] : []),
    ])
    const all = accounts
      .map(({ address, data }) => layout.decode(address, data))
      .sort((a, b) => a.id.localeCompare(b.id))
    const items = [...all.filter(layout.isOpen), ...all.filter((entry) => !layout.isOpen(entry))]
    return { status: 'configured', total: items.length, items, notices: [] }
  }

  private async perpsSummary(wallet: PublicKey): Promise<ModuleSummary<PerpsPositionItem>> {
    const program = this.config.perpsProgramId
    if (!program) return this.moduleSummary('perps', null, perpsPositionLayout, wallet)
    const riskEngine = await this.memoize('risk-engine', async () => {
      const [account] = await this.loadAccounts([perpsConfigAddress(program).toBase58()])
      return account?.owner.equals(program) ? riskEngineFromPerpsConfig(account.data) : null
    })
    if (!riskEngine) return { status: 'configured', total: 0, items: [], notices: ['perps_not_initialized'] }
    return this.moduleSummary('perps', riskEngine, perpsPositionLayout, wallet)
  }

  /** Everything read from a wallet's recent transactions, so that they are fetched once. */
  private walletActivity(walletAddress: string): Promise<WalletActivity> {
    const wallet = new PublicKey(walletAddress).toBase58()
    return this.memoize(`wallet-activity:${wallet}`, async () => {
      const configured = this.config.primitivesProgramId || SPOT_ROUTES.some((route) => this.routePrograms[route])
      const { transactions, nextBefore } = configured
        ? await this.scanTransactions(wallet, this.config.accountScanLimit)
        : { transactions: [], nextBefore: null }
      const [swaps, primitives] = await Promise.all([
        this.walletSwaps(transactions, wallet),
        this.primitiveActivities(transactions, { wallet, marketAddress: null }),
      ])
      return { wallet, swaps, primitives, truncated: nextBefore !== null, syncedAt: this.now() }
    })
  }

  private async walletSwaps(transactions: ParsedTransactionWithMeta[], wallet: string): Promise<WalletSwapRecord[]> {
    const { batch, rfq } = this.routePrograms
    const programs = new Set(Object.values(this.routePrograms).filter((id): id is string => id !== null))
    const claims: BatchClaim[] = []
    const requests = new Set<string>()
    const swaps = new Map<string, WalletSwapRecord>()

    for (const tx of transactions) {
      for (const fill of this.spotTrades(tx).reverse()) {
        if (fill.wallet === wallet) swaps.set(fill.id, fill)
      }
      for (const instruction of programInstructions(tx, programs)) {
        if (isSpotInstruction(instruction) && !tx.meta?.err) continue
        const { programId, data, accounts } = instruction
        const route = SPOT_ROUTES.find((name) => this.routePrograms[name] === programId) as SpotRoute
        if (SWAP_INSTRUCTIONS[route].includes(data[0])) {
          const swap = this.balanceSwap(tx, route, wallet, accounts[0] === wallet)
          if (swap && !swaps.has(swap.id)) swaps.set(swap.id, swap)
        }
        if (programId === rfq && data[0] === RFQ_SETTLE_REQUEST) {
          const swap = this.rfqSettlement(tx, accounts, wallet)
          if (swap) swaps.set(swap.id, swap)
        }
        if (tx.meta?.err || accounts[0] !== wallet) continue
        if (programId === batch && data[0] === BATCH_CLAIM) claims.push({ tx, accounts })
        if (programId === rfq && RFQ_CREATE_REQUEST.includes(data[0]) && accounts[3]) requests.add(accounts[3])
      }
    }

    const [batchFills, rfqFills] = await Promise.all([this.batchFills(claims), this.rfqFills([...requests], wallet)])
    for (const swap of [...batchFills, ...rfqFills]) swaps.set(swap.id, swap)
    return [...swaps.values()].sort((a, b) => b.timestamp - a.timestamp || b.slot - a.slot)
  }

  /** A swap that pays and receives in one transaction, read from the wallet's balances. */
  private balanceSwap(
    tx: ParsedTransactionWithMeta,
    route: SpotRoute,
    wallet: string,
    isTrader: boolean,
  ): WalletSwapRecord | null {
    if (tx.meta?.err) return isTrader ? this.swapRecord(tx, route, null, null) : null
    const legs = this.walletTokenBalanceChanges(tx, wallet)
      .map((change) => tokenLeg(change.mint, BigInt(change.amountDelta), change.decimals))
      .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))
    const pay = legs.find((leg) => leg.amount < 0)
    const receive = legs.find((leg) => leg.amount > 0)
    // A wallet that only paid or only received was not the trader.
    return pay && receive ? this.swapRecord(tx, route, { ...pay, amount: -pay.amount }, receive) : null
  }

  /**
   * A batch order pays when it is submitted and receives when it is claimed. The
   * order account keeps both amounts after the claim.
   */
  private async batchFills(claims: BatchClaim[]): Promise<WalletSwapRecord[]> {
    const orders = await this.loadAccounts(claims.map(({ accounts }) => accounts[4]))
    return claims.flatMap(({ tx, accounts }, index) => {
      const order = orders[index]
      const token = tokenAccountChange(tx, accounts[8])
      const xor = tokenAccountChange(tx, accounts[9])
      if (!order || !token || !xor) return []
      const intent = decodeIntent(order.data)
      // An order without a fill was refunded in full.
      if (intent.amountOut === 0n) return []
      const [paid, received] = intent.side === BATCH_SIDE_SELL ? [token, xor] : [xor, token]
      return this.swapRecord(
        tx,
        'batch',
        tokenLeg(paid.mint, intent.amountIn - intent.refundIn, paid.decimals),
        tokenLeg(received.mint, intent.amountOut, received.decimals),
        accounts[4],
      )
    })
  }

  /**
   * An RFQ trade from the transaction that settled it. Both sides paid before: the requester
   * with the request and the maker with the quote, so their balances do not show a swap here.
   * A maker that quoted before quotes were paid in advance pays now, from its own account.
   */
  private rfqSettlement(tx: ParsedTransactionWithMeta, accounts: string[], wallet: string): WalletSwapRecord | null {
    // Anyone may settle. The maker is named only when somebody else does.
    const [caller, , , request, vault, makerReceives, makerPays, requesterReceives, , maker = caller] = accounts
    const isRequester = tokenAccountOwner(tx, requesterReceives) === wallet
    if (!isRequester && wallet !== maker) return null
    if (tx.meta?.err) return wallet === caller ? this.swapRecord(tx, 'rfq', null, null, request) : null
    const offered = tokenTransfer(tx, vault, makerReceives)
    const quoted = tokenTransfer(tx, makerPays, requesterReceives)
    if (!offered || !quoted) return null
    const [paid, received] = isRequester ? [offered, quoted] : [quoted, offered]
    return this.swapRecord(
      tx,
      'rfq',
      tokenLeg(paid.mint, paid.amount, paid.decimals),
      tokenLeg(received.mint, received.amount, received.decimals),
      request,
    )
  }

  /**
   * The transaction that settles a request need not name the requester. It is
   * found through the request account.
   */
  private async rfqFills(requests: string[], wallet: string): Promise<WalletSwapRecord[]> {
    const program = new Set([this.routePrograms.rfq ?? ''])
    const accounts = await this.loadAccounts(requests)
    // A closed request leaves no account, but its transactions remain.
    const settled = requests
      .filter((_, index) => {
        const status = accounts[index]?.data[RFQ_REQUEST_STATUS_OFFSET]
        return status === undefined || status === RFQ_STATUS_SETTLED
      })
      .slice(0, RFQ_MAX_LOOKUPS)
    const fills = await this.mapBounded(settled, async (request) => {
      const { transactions } = await this.scanTransactions(request, RFQ_REQUEST_SCAN_LIMIT)
      return transactions.flatMap((tx) =>
        programInstructions(tx, program).flatMap(({ data, accounts: named }) => {
          if (tx.meta?.err || data[0] !== RFQ_SETTLE_REQUEST || named[3] !== request) return []
          return this.rfqSettlement(tx, named, wallet) ?? []
        }),
      )
    })
    return fills.flat()
  }

  private swapRecord(
    tx: SwapContext,
    route: SpotRoute,
    pay: TokenLeg | null,
    receive: TokenLeg | null,
    order?: string,
  ): WalletSwapRecord {
    const signature = tx.transaction.signatures[0] ?? 'unknown'
    const side = pay && pay.mint === this.quoteMint ? 'buy' : receive && receive.mint === this.quoteMint ? 'sell' : 'swap'
    const [asset, quote] = side === 'buy' ? [receive, pay] : side === 'sell' ? [pay, receive] : [null, null]
    const priceQuote = asset && quote && asset.amount > 0 ? quote.amount / asset.amount : null
    const notionalQuote = quote?.amount ?? null
    return {
      id: [signature, route, order].filter(Boolean).join(':'),
      signature,
      slot: tx.slot,
      timestamp: tx.blockTime ?? 0,
      status: tx.meta?.err ? 'failed' : 'success',
      route,
      marketKey: asset && quote ? this.marketKeyFor(asset.mint, quote.mint) : this.marketKeyFor(pay?.mint, receive?.mint),
      assetMint: asset?.mint ?? null,
      quoteMint: quote?.mint ?? null,
      payMint: pay?.mint ?? null,
      receiveMint: receive?.mint ?? null,
      payAmount: pay?.amount ?? null,
      receiveAmount: receive?.amount ?? null,
      side,
      qty: asset?.amount ?? null,
      priceQuote,
      notionalQuote,
      priceUsd: this.usd(priceQuote),
      notionalUsd: this.usd(notionalQuote),
    }
  }

  private summarizePositions(swaps: WalletSwapRecord[]): SpotPositionSummary[] {
    const grouped = new Map<string, SpotPositionSummary>()

    // RPC history is newest first; cost basis must consume trades in ledger order.
    for (const swap of [...swaps].sort((a, b) => a.timestamp - b.timestamp || a.slot - b.slot)) {
      if (swap.status !== 'success' || !swap.assetMint || !swap.quoteMint || swap.side === 'swap') continue
      let summary = grouped.get(swap.marketKey)
      if (!summary) {
        summary = {
          marketKey: swap.marketKey,
          assetMint: swap.assetMint,
          quoteMint: swap.quoteMint,
          qty: 0,
          avgEntryQuote: null,
          avgEntryUsd: null,
          lastPriceQuote: null,
          lastPriceUsd: null,
          realizedPnlQuote: 0,
          realizedPnlUsd: null,
          unrealizedPnlQuote: 0,
          unrealizedPnlUsd: null,
          buyQty: 0,
          sellQty: 0,
          routeCounts: { batch: 0, dlmm: 0, rfq: 0, stableswap: 0 },
          lastTimestamp: 0,
        }
        grouped.set(swap.marketKey, summary)
      }

      summary.routeCounts[swap.route] += 1
      summary.lastTimestamp = Math.max(summary.lastTimestamp, swap.timestamp)
      if (swap.priceQuote != null) summary.lastPriceQuote = swap.priceQuote

      if (swap.side === 'buy' && swap.qty != null && swap.notionalQuote != null) {
        const existingCost = (summary.avgEntryQuote ?? 0) * summary.qty
        summary.qty += swap.qty
        summary.buyQty += swap.qty
        summary.avgEntryQuote = summary.qty > 0 ? (existingCost + swap.notionalQuote) / summary.qty : null
        continue
      }

      if (swap.side === 'sell' && swap.qty != null && swap.notionalQuote != null) {
        // Tokens that arrived by transfer, or before the scanned history, have no
        // known cost. Their proceeds are not a profit.
        const qtySold = Math.min(summary.qty, swap.qty)
        summary.sellQty += swap.qty
        if (qtySold > 0) {
          summary.realizedPnlQuote += qtySold * (swap.notionalQuote / swap.qty - (summary.avgEntryQuote ?? 0))
        }
        summary.qty -= qtySold
        if (summary.qty === 0) {
          summary.avgEntryQuote = null
        }
      }
    }

    const positions = [...grouped.values()].map((entry) => {
      const unrealizedQuote =
        entry.qty > 0 && entry.avgEntryQuote != null && entry.lastPriceQuote != null
          ? entry.qty * (entry.lastPriceQuote - entry.avgEntryQuote)
          : 0
      entry.unrealizedPnlQuote = unrealizedQuote
      entry.lastPriceUsd = this.usd(entry.lastPriceQuote)
      entry.avgEntryUsd = this.usd(entry.avgEntryQuote)
      entry.realizedPnlUsd = this.usd(entry.realizedPnlQuote)
      entry.unrealizedPnlUsd = this.usd(unrealizedQuote)
      return entry
    })

    return positions.sort((a, b) => b.lastTimestamp - a.lastTimestamp)
  }

  /** Null for an address that is not a market of the configured batch program. */
  private batchMarket(marketAddress: string): Promise<BatchMarket | null> {
    return this.memoize(`batch-market:${marketAddress}`, async () => {
      const program = this.config.batchAuctionProgramId
      if (!program) return null
      const [account] = await this.loadAccounts([marketAddress])
      if (!account || !account.owner.equals(program) || account.data.length < BATCH_MARKET_MIN_LEN) return null
      const config = decodeMarketConfig(account.data)
      const mints = [config.mintToken.toBase58(), config.mintXor.toBase58()]
      const [tokenDecimals, xorDecimals] = (await this.loadAccounts(mints)).map((mint) => {
        if (!mint) throw new Error('invalid_solana_mint')
        return readU8(mint.data, MINT_DECIMALS_OFFSET)
      })
      return {
        program,
        config,
        marketKey: this.marketKeyFor(mints[0], mints[1]),
        tokenUnit: 10 ** tokenDecimals,
        priceScale: 10 ** (tokenDecimals - xorDecimals),
      }
    })
  }

  /**
   * One trade per cleared auction. The vaults cannot price a market: orders pay
   * into them and claims pay out of them in separate transactions.
   */
  private async marketAuctions(marketAddress: string, market: BatchMarket): Promise<MarketTrade[]> {
    const program = new Set([market.program.toBase58()])
    const { transactions } = await this.scanTransactions(marketAddress, this.config.marketScanLimit)
    const clearedAt = new Map<string, number>()
    for (const tx of transactions) {
      if (tx.meta?.err || !tx.blockTime) continue
      for (const { data, accounts } of programInstructions(tx, program)) {
        // A call for an epoch that is already cleared succeeds and changes nothing, so the earliest one counts.
        if (data[0] === BATCH_CLEAR_EPOCH && accounts[2] === marketAddress) {
          clearedAt.set(accounts[4], Math.min(tx.blockTime, clearedAt.get(accounts[4]) ?? Infinity))
        }
      }
    }
    const epochs = await this.loadAccounts([...clearedAt.keys()])
    return [...clearedAt.values()]
      .flatMap((timestamp, index): MarketTrade[] => {
        const account = epochs[index]
        const epoch = account ? decodeEpochState(account.data) : null
        const price = epoch ? q64ToNumber(epoch.priceQ64_64) : null
        if (!epoch?.cleared || epoch.totalTokenCleared === 0n || price === null) return []
        const volumeBase = Number(epoch.totalTokenCleared) / market.tokenUnit
        return [{ timestamp, epoch: epoch.epoch, price: price * market.priceScale, volumeBase }]
      })
      .sort((a, b) => a.timestamp - b.timestamp || Number(a.epoch - b.epoch))
  }

  private aggregateCandles(trades: MarketTrade[], interval: CandleInterval): MarketCandle[] {
    const candles = new Map<number, MarketCandle>()
    const bucketSize = INTERVAL_SECONDS[interval]
    const volumes = new Map<number, { base: bigint; quote: bigint }>()
    for (const { timestamp, price, volumeBase, raw } of trades) {
      const ts = Math.floor(timestamp / bucketSize) * bucketSize
      const candle = candles.get(ts) ?? {
        ts,
        open: price,
        high: price,
        low: price,
        close: price,
        volumeBase: 0,
        volumeQuote: 0,
        volumeUsd: null,
        tradeCount: 0,
      }
      candle.high = Math.max(candle.high, price)
      candle.low = Math.min(candle.low, price)
      candle.close = price
      if (raw) {
        // All listed mints have 9 decimals. Sum in atomic units so that
        // candle totals match fills without a price/float round trip.
        const sum = volumes.get(ts) ?? { base:0n, quote:0n }
        sum.base += raw.base
        sum.quote += raw.quote
        volumes.set(ts, sum)
        candle.volumeBase = Number(sum.base) / 1e9
        candle.volumeQuote = Number(sum.quote) / 1e9
      } else {
        candle.volumeBase += volumeBase
        candle.volumeQuote += volumeBase * price
      }
      candle.volumeUsd = this.usd(candle.volumeQuote)
      candle.tradeCount += 1
      candles.set(ts, candle)
    }
    return [...candles.values()].sort((a, b) => a.ts - b.ts)
  }

  private async memoize<T>(key: string, resolver: () => Promise<T>, ttlMs = this.config.cacheTtlMs): Promise<T> {
    const cached = this.cache.get(key) as CacheEntry<T> | undefined
    if (cached && cached.expiresAt > Date.now()) return cached.value
    const pending = this.inFlight.get(key) as Promise<T> | undefined
    if (pending) return pending
    const operation = resolver()
      .then((value) => {
        this.remember(key, value, ttlMs)
        return value
      })
      .finally(() => {
        if (this.inFlight.get(key) === operation) this.inFlight.delete(key)
      })
    this.inFlight.set(key, operation)
    return operation
  }

  private remember(key: string, value: unknown, ttlMs: number) {
    const now = Date.now()
    this.cache.delete(key)
    if (this.cache.size >= this.config.cacheMaxEntries) {
      for (const [other, entry] of this.cache) if (entry.expiresAt <= now) this.cache.delete(other)
    }
    // A Map keeps insertion order, so the first key is the oldest.
    while (this.cache.size >= this.config.cacheMaxEntries) this.cache.delete(this.cache.keys().next().value as string)
    this.cache.set(key, { value, expiresAt: now + ttlMs })
  }

  private async withRpcRetry<T>(operation: () => Promise<T>, label: string): Promise<T> {
    const maxAttempts = Math.max(1, this.config.rpcRetryAttempts)
    let lastError: unknown = null

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await operation()
      } catch (error) {
        lastError = error
        if (attempt >= maxAttempts || !this.isRetryableRpcError(error)) break
        await this.delay(this.retryDelayMs(attempt))
      }
    }

    if (label === 'getGenesisHash' || label === 'getSlot') {
      const err = lastError as Error
      // These two fixed RPCs carry no user addresses or credentials.
      console.error('testnet_identity_check', {label, error: String(err?.message).split('\n')[0].slice(0,160)})
    }
    throw new Error(`${label}_failed_after_${maxAttempts}_attempts`, { cause: lastError })
  }

  private isRetryableRpcError(error: unknown): boolean {
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : null
    if (status != null) return status === 408 || status === 425 || status === 429 || status >= 500

    // A rate limit on one call of a batch arrives inside a successful HTTP response.
    const code = (error as { code?: unknown })?.code
    // A lagging RPC replica can be behind the requested minimum context slot.
    if (code === 429 || code === -32016) return true
    if (typeof code === 'string' && ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(code)) return true

    const message = error instanceof Error ? error.message.toLowerCase() : ''
    return message.includes('429') || message.includes('timeout') || message.includes('temporarily unavailable')
  }

  private retryDelayMs(attempt: number): number {
    const baseDelay = Math.max(0, this.config.rpcRetryBaseDelayMs)
    const cappedExponent = Math.min(attempt - 1, 6)
    return Math.min(baseDelay * 2 ** cappedExponent, 5_000)
  }

  private delay(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private async loadParsedTransactions(signatures: string[], commitment: 'confirmed' | 'finalized' = 'confirmed', reader: Connection = this.connection): Promise<ParsedTransactionWithMeta[]> {
    const batches = Array.from({ length: Math.ceil(signatures.length / this.config.rpcBatchSize) }, (_, index) =>
      signatures.slice(index * this.config.rpcBatchSize, (index + 1) * this.config.rpcBatchSize))
    const parsed = await this.mapBounded(batches, (batch) => this.withRpcRetry(
      () => reader.getParsedTransactions(batch, { commitment, maxSupportedTransactionVersion: 0 }),
      'getParsedTransactions',
    ))
    return parsed.flat().filter((entry): entry is ParsedTransactionWithMeta => !!entry)
  }

  /** The latest transactions of an address, newest first. */
  private async scanTransactions(address: string, limit: number, before: string | null = null) {
    const signatures = await this.withRpcRetry(
      () => this.connection.getSignaturesForAddress(new PublicKey(address), { before: before ?? undefined, limit }),
      'getSignaturesForAddress',
    )
    return {
      transactions: await this.loadParsedTransactions(signatures.map((entry) => entry.signature)),
      nextBefore: signatures.length === limit ? signatures[limit - 1].signature : null,
    }
  }

  private async loadAccounts(addresses: string[], minContextSlot?: number): Promise<Array<AccountInfo<Buffer> | null>> {
    const keys = addresses.map((address) => new PublicKey(address))
    const batches = Array.from({ length: Math.ceil(keys.length / RPC_MAX_ACCOUNTS) }, (_, index) =>
      keys.slice(index * RPC_MAX_ACCOUNTS, (index + 1) * RPC_MAX_ACCOUNTS))
    return (await this.mapBounded(batches, (batch) => this.withRpcRetry(
      () => this.connection.getMultipleAccountsInfo(batch, { commitment: 'confirmed', minContextSlot }),
      'getMultipleAccountsInfo',
    ))).flat()
  }

  // An idle program can outlive the provider's signature history. Store only
  // proven intervals without successful writes, bound to the bundled seed.
  private async programCoverage(id: string, seedSlot: number) {
    if (!this.db) return { through: seedSlot, anchor: seedSlot }
    const db = this.db
    const [coverage, anchor] = await Promise.all([
      this.memoize('program-coverage', async () => {
        const { results } = await db.prepare(
          'SELECT program, seed_slot, verified_slot FROM program_coverage',
        ).all<{ program: string; seed_slot: number; verified_slot: number }>()
        return new Map(results.map(row => [row.program, row]))
      }),
      // Capture a finalized lower bound BEFORE the scan and require that
      // context in the signature query. Never promote a confirmed-only tip.
      this.memoize('coverage-anchor', () => this.withRpcRetry(
        () => this.connection.getSlot('finalized'), 'getSlot',
      )),
    ])
    const row = coverage.get(id)
    const through = row?.seed_slot === seedSlot ? row.verified_slot : seedSlot
    if (!Number.isSafeInteger(through) || through < seedSlot ||
        !Number.isSafeInteger(anchor) || anchor < through) throw new Error('index_refresh_required')
    return { through, anchor }
  }

  private async programAccounts(
    program: PublicKey,
    dataSize: number,
    matches: Array<{ offset: number; bytes: string }> = [],
  ): Promise<Array<{ address: string; data: Uint8Array }>> {
    // Discover accounts touched since the finalized address checkpoint, then
    // re-read their current data. Never serve a partial scan as an empty list.
    const id = program.toBase58()
    const rows = await this.memoize('owned:' + id, async () => {
      const seed = (initialPrograms as Record<string, { slot: number; keys: string[] }>)[id]
      if (!seed) throw new Error('index_refresh_required')
      const { through, anchor } = await this.programCoverage(id, seed.slot)
      const limit = 128
      const history = await this.withRpcRetry(
        () => this.connection.getSignaturesForAddress(program, {
          limit, minContextSlot: anchor,
        }, 'confirmed'),
        'getSignaturesForAddress',
      )
      const changes = history.filter(s => s.slot > through && !s.err)
      if (history.length > limit || changes.length > 24 ||
          new Set(history.map(s => s.signature)).size !== history.length ||
          history.some((s, i) => !Number.isSafeInteger(s.slot) || s.slot < 0 ||
            (i > 0 && s.slot > history[i - 1].slot))) throw new Error('index_refresh_required')
      if (!history.some(s => s.slot <= through)) {
        // A short page alone cannot distinguish inactivity from a retention gap.
        if (history.length === limit) throw new Error('index_refresh_required')
        const floor = await this.withRpcRetry(
          () => this.connection.getMinimumLedgerSlot(), 'minimumLedgerSlot',
        )
        if (!Number.isSafeInteger(floor) || floor < 0 || floor > through) {
          throw new Error('index_refresh_required')
        }
      }
      const transactions = await this.loadParsedTransactions(changes.map(s => s.signature))
      const addresses = new Set(seed.keys)
      if (transactions.length !== changes.length) throw new Error('index_refresh_required')
      for (const [i, tx] of transactions.entries()) {
        if (tx.slot !== changes[i].slot || tx.transaction.signatures[0] !== changes[i].signature ||
            tx.meta?.err !== null) throw new Error('index_refresh_required')
        for (const {pubkey, writable} of tx.transaction.message.accountKeys) {
          if (!writable) continue
          const address = addressText(pubkey)
          if (!address) throw new Error('index_refresh_required')
          try {
            addresses.add(new PublicKey(address).toBase58())
          } catch {
            throw new Error('index_refresh_required')
          }
        }
      }
      const keys = [...addresses]
      const accounts = await this.loadAccounts(keys, Math.max(anchor, changes[0]?.slot ?? 0))
      if (accounts.length !== keys.length) throw new Error('index_refresh_required')
      if (this.db && changes.length === 0 && anchor - through >= 50_000) {
        // Bound writes and preserve the newest proof across concurrent requests.
        await this.db.prepare(`INSERT INTO program_coverage(program, seed_slot, verified_slot)
          VALUES (?, ?, ?) ON CONFLICT(program) DO UPDATE SET
          seed_slot = excluded.seed_slot, verified_slot = excluded.verified_slot
          WHERE excluded.seed_slot > program_coverage.seed_slot OR
            (excluded.seed_slot = program_coverage.seed_slot AND
             excluded.verified_slot > program_coverage.verified_slot)`).bind(id, seed.slot, anchor).run()
      }
      return accounts.flatMap((account, i) => account && !account.executable && account.owner.equals(program)
        ? [{ address: keys[i], data: account.data }] : [])
    })
    const filters = matches.map(m => ({offset: m.offset, value: decodeBase58(m.bytes)}))
    return rows.filter(({data}) => data.length === dataSize &&
      filters.every(({offset,value}) => value.every((v,i) => data[offset+i] === v)))
  }

  private async mapBounded<T, R>(items: T[], task: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length)
    let next = 0
    const worker = async () => {
      while (next < items.length) {
        const index = next
        next += 1
        results[index] = await task(items[index])
      }
    }
    await Promise.all(Array.from({ length: Math.min(this.config.rpcBatchConcurrency, items.length) }, worker))
    return results
  }

  private detectRoute(tx: ParsedTransactionWithMeta): SpotRoute | null {
    const programs = this.collectProgramIds(tx)
    return SPOT_ROUTES.find((route) => programs.has(this.routePrograms[route] ?? '')) ?? null
  }

  private collectProgramIds(tx: ParsedTransactionWithMeta): Set<string> {
    const instructions = [
      ...(tx.transaction.message.instructions ?? []),
      ...(tx.meta?.innerInstructions ?? []).flatMap((inner) => inner.instructions ?? []),
    ]
    return new Set(instructions.flatMap((instruction) => addressText(instruction?.programId) ?? []))
  }

  private computeDemandSkew(totalSupply: bigint, totalDemand: bigint): number | null {
    const supply = Number(totalSupply)
    const demand = Number(totalDemand)
    const total = supply + demand
    if (!Number.isFinite(total) || total <= 0) return null
    return (demand / total) * 100
  }

  private marketKeyFor(assetMint: string | null | undefined, quoteMint: string | null | undefined): string {
    return `${assetMint ?? 'unknown'}::${quoteMint ?? 'unknown'}`
  }

  private usd(quote: number | null): number | null {
    return quote === null || this.config.quoteUsdRate === null ? null : quote * this.config.quoteUsdRate
  }

  private now(): number {
    return Math.floor(Date.now() / 1000)
  }
}
