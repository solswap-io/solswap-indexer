import {
  Connection,
  type AccountInfo,
  type ConfirmedSignatureInfo,
  type ParsedAccountData,
  type ParsedTransactionWithMeta,
  PublicKey,
  SolanaJSONRPCErrorCode,
  type TokenBalance,
} from '@solana/web3.js'

import {
  type BatchMarketConfig, EPOCH_STATE_BYTES, INTENT_BYTES, MARKET_CONFIG_BYTES,
  decodeEpochState, decodeIntent, decodeMarketConfig, batchEpochPda, batchIntentPda, currentEpochForSlot,
} from './batchAuction'
import type {
  CandleInterval,
  MarketCandle,
  MarketCandlesResponse,
  MarketOverview,
  PendingIntentSummary,
  PendingIntentsResponse,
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
import type { Config } from './config'
import { isSolanaAddress, SOLANA_MAINNET_GENESIS_HASH } from './solanaIdentity'
import { AccountReads, MAX_ACCOUNTS_PER_READ } from './accountReads'
import { parseTokenUnits, tokenDigits, tokenUnitDelta } from './solanaAmount'

type CacheEntry<T> = {
  expiresAt: number
  value: T
}

type RouteProgram = { route: SpotRoute; key: PublicKey; address: string }

type MintAccount = AccountInfo<Buffer | ParsedAccountData> | null
type Inventory = {
  owner: PublicKey
  ownerAddress: string
  minSlot: number
  accounts: Set<string>
  mints: Map<string, SolanaTokenBalance>
  tokens: SolanaTokenBalance[]
}
type MintBalances = { preAmount: bigint; postAmount: bigint; decimals: number }
type WalletRead = {
  address: string
  checkedMints: Set<string>
  seenAccounts: Uint8Array
  sharedLimit: number
  balances: Map<string, MintBalances>[]
}
type WalletPage = {
  signatures: ConfirmedSignatureInfo[]
  parsed: (ParsedTransactionWithMeta | null)[]
  read: WalletRead
}
type WalletHistory = { response: WalletSwapsResponse; positions?: SpotPositionSummary[] }
type TransactionBatch = Promise<Map<string, ParsedTransactionWithMeta | null>>
type AccountAddress = { key: PublicKey; encoded?: string }
type Vault = AccountAddress & { decimals?: number }
type VaultTrade = { timestamp: number; slot: number; volumeBase: number; volumeQuote: number }
type IndexedMarket = BatchMarketConfig & {
  market: PublicKey; slot: number; assetMint: string; quoteMint: string; marketKey: string
}
type AuctionRead = { account: AccountInfo<Buffer>; slot: number } | null
type CandleSeries = { end: number; newestFirst: MarketCandle[] }
type MarketHistory = {
  marketAddress: string
  config: IndexedMarket | null
  trades: VaultTrade[]
  candles: Map<CandleInterval, CandleSeries>
  syncedAt: number
  overview?: Promise<MarketOverview>
}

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
const MAX_CACHE_ENTRIES = 512
const SPL_PROGRAM_ADDRESS = TOKEN_PROGRAM_ID.toBase58()
const TOKEN_2022_PROGRAM_ADDRESS = TOKEN_2022_PROGRAM_ID.toBase58()
const MAX_RETRY_DELAY_MS = 5_000
const TOKEN_SCALES = Array.from({ length: 256 }, (_, decimals) => 10 ** decimals)

function checkTokenDecimals(decimals: number): void {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error('invalid_solana_token_amount')
}

function markBalanceIndex(
  index: number, keyCount: number, seen: Uint8Array, marker: number, duplicate = 'invalid_solana_token_balance_index',
): void {
  if (!Number.isInteger(index) || index < 0 || index >= seen.length || index >= keyCount) {
    throw new Error('invalid_solana_token_balance_index')
  }
  if (seen[index] === marker) throw new Error(duplicate)
  seen[index] = marker
}

function retryAfterMs(header: string | null): number {
  if (!header) return 0
  if (/^\d+$/.test(header)) return Number(header) * 1000
  const date = Date.parse(header)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0
}

function checkedAccountValue<T>(
  response: { context: { slot: number }; value: T }, minSlot: number, invalid = 'invalid_solana_account_context',
): T {
  const slot = response.context?.slot
  if (!Number.isSafeInteger(slot) || slot <= 0 || slot < minSlot || response.value === undefined) {
    throw new Error(invalid)
  }
  return response.value
}

export class IndexerService {
  private readonly connection: Connection
  private readonly cache = new Map<string, CacheEntry<unknown>>()
  private readonly inFlight = new Map<string, Promise<unknown>>()
  private readonly walletScans = new Map<string, { read: WalletRead; page: Promise<WalletPage> }>()
  private readonly walletStates = new Map<string, { minSlot: number; state: Promise<WalletStateResponse> }>()
  private readonly pendingTransactions = new Map<string, TransactionBatch>()
  private readonly mintReads = new AccountReads<MintAccount>(
    mints => this.readMintAccounts(mints), 'incomplete_mint_accounts',
  )
  private readonly marketReads = this.auctionReads(MARKET_CONFIG_BYTES, 'incomplete_batch_markets', 'invalid_solana_market_slot')
  private readonly epochReads = this.auctionReads(EPOCH_STATE_BYTES, 'incomplete_batch_epochs')
  private readonly intentReads = this.auctionReads(INTENT_BYTES, 'incomplete_batch_intents')
  private readonly routePrograms: RouteProgram[]
  private readonly quoteMint: string | null

  constructor(private readonly config: Config) {
    this.connection = new Connection(config.rpcEndpoint, {
      commitment: 'confirmed',
      // The SDK otherwise makes five HTTP attempts per 429 before handing
      // control back to withRpcRetry, multiplying the configured budget.
      disableRetryOnRateLimit: true,
      fetch: async (url, options) => {
        const timeout = AbortSignal.timeout(config.rpcTimeoutMs)
        const response = await fetch(url, {
          ...options, redirect: 'error',
          signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        })
        if (response.ok) return response
        // Preserve the status for retry decisions without buffering provider
        // error pages or copying their contents into exception messages.
        void response.body?.cancel().catch(() => {})
        throw Object.assign(new Error('solana_rpc_http_error'), {
          status: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after')),
        })
      },
    })
    // Priority is independent of the order of outer and inner instructions.
    const routes: [SpotRoute, PublicKey | null][] = [
      ['batch', config.batchAuctionProgramId],
      ['dlmm', config.dlmmProgramId],
      ['rfq', config.rfqProgramId],
    ]
    this.routePrograms = routes.flatMap(([route, key]) => key ? [{ route, key, address: key.toBase58() }] : [])
    this.quoteMint = config.ssMint?.toBase58() ?? null
  }

  private liveSlot() {
    // A cached health sample can be several epochs behind a new market scan.
    return this.memoize('live-slot', () => this.withRpcRetry(() => this.connection.getSlot('confirmed'), 'getSlot'), 0)
  }

  async getClusterHealth(): Promise<{
    readonly genesisHash: string
    readonly latestSlot: number
    readonly syncedAt: number
  }> {
    return this.memoize('cluster-health', async () => {
      const [genesisHash, latestSlot] = await Promise.all([
        this.withRpcRetry(() => this.connection.getGenesisHash(), 'getGenesisHash'),
        this.liveSlot(),
      ])
      if (genesisHash !== SOLANA_MAINNET_GENESIS_HASH) {
        throw new Error('unexpected_solana_genesis_hash')
      }
      if (!Number.isSafeInteger(latestSlot) || latestSlot <= 0) {
        throw new Error('invalid_solana_latest_slot')
      }
      return Object.freeze({
        genesisHash,
        latestSlot,
        syncedAt: Math.floor(Date.now() / 1000),
      })
    }, Math.min(this.config.cacheTtlMs, CLUSTER_HEALTH_CACHE_TTL_MS))
  }

  async getWalletBalances(address: string): Promise<WalletBalancesResponse> {
    return this.memoize(`wallet-balances:${address}`, async () => {
      const wallet = new PublicKey(address)
      // Verify the cluster before disclosing the wallet. A missing program or a
      // malformed row must never become a cached zero in the native clients.
      const { latestSlot } = await this.getClusterHealth()
      const inventory: Inventory = {
        owner: wallet, ownerAddress: address, minSlot: latestSlot, accounts: new Set(), mints: new Map(), tokens: [],
      }
      const [nativeAmount] = await Promise.all([
        this.nativeBalance(inventory),
        this.loadTokenAccounts(inventory, 'spl-token'),
        this.loadTokenAccounts(inventory, 'token-2022'),
      ])
      const { tokens } = inventory
      tokens.sort((a, b) => {
        const byMint = a.mint.localeCompare(b.mint)
        return byMint !== 0 ? byMint : a.accountAddress.localeCompare(b.accountAddress)
      })

      // Balances and assets share the records, including for simultaneous callers.
      Object.freeze(tokens)
      return Object.freeze({
        wallet: address,
        native: Object.freeze({
          type: 'native',
          mint: 'SOL',
          lamports: nativeAmount,
          decimals: 9,
          uiAmountString: this.formatIntegerAmount(nativeAmount, 9),
        }),
        tokens,
        total: tokens.length + 1,
        syncedAt: Math.floor(Date.now() / 1000),
      })
    })
  }

  private async nativeBalance({ owner, ownerAddress, minSlot }: Inventory): Promise<string> {
    // Give a state request released by the same health check a chance to
    // register. Never use a completed state or request full data just for SOL.
    await Promise.resolve()
    const pending = this.walletStates.get(ownerAddress)
    if (pending?.minSlot === minSlot) return (await pending.state).lamports
    const balance = await this.withRpcRetry(() => this.connection.getBalanceAndContext(owner, {
      commitment: 'confirmed', minContextSlot: minSlot,
    }), 'getBalance')
    return this.lamportsString(checkedAccountValue(balance, minSlot))
  }

  async getWalletAssets(walletAddress: string): Promise<WalletAssetsResponse> {
    const balances = await this.getWalletBalances(walletAddress)
    return {
      wallet: balances.wallet,
      assets: [balances.native, ...balances.tokens],
      total: balances.total,
      syncedAt: balances.syncedAt,
    }
  }

  async getWalletState(address: string): Promise<WalletStateResponse> {
    return this.memoize(`wallet-state:${address}`, async () => {
      const wallet = new PublicKey(address)
      const { latestSlot } = await this.getClusterHealth()
      const state = this.readWalletState(wallet, address, latestSlot)
      this.walletStates.set(address, { minSlot: latestSlot, state })
      try {
        return await state
      } finally {
        this.walletStates.delete(address)
      }
    })
  }

  private async readWalletState(wallet: PublicKey, address: string, minContextSlot: number): Promise<WalletStateResponse> {
    const result = await this.withRpcRetry(() => this.connection.getAccountInfoAndContext(wallet, {
      commitment: 'confirmed', minContextSlot,
    }), 'getAccountInfo')
    const account = checkedAccountValue(result, minContextSlot)
    if (account !== null && (!(account.owner instanceof PublicKey) || typeof account.executable !== 'boolean' ||
        !Buffer.isBuffer(account.data))) {
      throw new Error('invalid_solana_wallet_account')
    }
    return Object.freeze({
      wallet: address,
      exists: account !== null,
      lamports: account === null ? '0' : this.lamportsString(account.lamports),
      owner: account?.owner.toBase58() ?? null,
      executable: account?.executable ?? false,
      rentEpoch: this.integerStringOrNull(account?.rentEpoch),
      dataLength: account?.data.length ?? 0,
      syncedAt: Math.floor(Date.now() / 1000),
    })
  }

  private async readWalletPage(wallet: PublicKey, address: string, before: string | null, limit: number) {
    const { latestSlot } = await this.getClusterHealth()
    // Share only the overlapping prefix of a pending first page at this
    // exact slot floor. Standalone requests keep their own requested limit.
    const full = before === null && limit === this.config.accountScanLimit
    const key = `${address}:${latestSlot}`
    if (before === null) {
      // Let a full scan released by the same cluster check register first.
      if (!full) await Promise.resolve()
      const pending = this.walletScans.get(key)
      if (pending) {
        pending.read.sharedLimit = Math.max(pending.read.sharedLimit, limit)
        return pending.page
      }
    }
    const read: WalletRead = {
      address, checkedMints: new Set(), seenAccounts: new Uint8Array(256), sharedLimit: 0, balances: [],
    }
    const fetchPage = async (): Promise<WalletPage> => {
      const signatures = await this.withRpcRetry(
        () => this.connection.getSignaturesForAddress(wallet, {
          minContextSlot: latestSlot, before: before ?? undefined, limit,
        }),
        'getSignaturesForAddress',
      )
      const parsed = await this.loadParsedTransactions(signatures, limit, { before })
      return { signatures, parsed, read }
    }
    if (!full) return fetchPage()
    const page = fetchPage().finally(() => this.walletScans.delete(key))
    this.walletScans.set(key, { read, page })
    return page
  }

  async getWalletTransactions(
    walletAddress: string,
    before: string | null,
    limit: number,
  ): Promise<WalletTransactionsResponse> {
    const boundedLimit = Math.max(1, Math.min(limit, this.config.accountScanLimit))
    const cacheKey = `wallet-txs:${walletAddress}:${before ?? ''}:${boundedLimit}`
    return this.memoize(cacheKey, async () => {
      const wallet = { key: new PublicKey(walletAddress), encoded: walletAddress }
      const page = await this.readWalletPage(wallet.key, walletAddress, before, boundedLimit)
      const signatures = page.signatures.length > boundedLimit ? page.signatures.slice(0, boundedLimit) : page.signatures
      // Parsed instructions contain distinct PublicKey instances even when
      // they invoke the same program. Keep the lookup local to this page.
      const programAddresses = new Map<string, string>()
      const transactions = signatures.map((entry, i) =>
        this.walletTransactionRecord(entry, wallet, page, i, programAddresses))

      return {
        wallet: walletAddress,
        before,
        nextBefore: signatures.length === boundedLimit ? signatures[signatures.length - 1]?.signature ?? null : null,
        limit: boundedLimit,
        total: transactions.length,
        syncedAt: Math.floor(Date.now() / 1000),
        transactions,
      }
    })
  }

  getTokenMetadata(mintAddress: string): Promise<TokenMetadataResponse> {
    return this.loadMint(mintAddress)
  }

  private loadMint(address: string, key?: PublicKey) {
    return this.memoize(`token-metadata:${address}`, async () => {
      const mint = key ?? new PublicKey(address)
      const [account] = await this.mintReads.read([mint])
      const token = this.tokenMetadataFromAccount(mint, address, account)
      // Singles and batches share this record. Its extension data must stay
      // consistent with the original mint until the entry expires.
      Object.freeze(token.extensions)
      if (token.transferHook) Object.freeze(token.transferHook)
      const fees = token.transferFeeConfig
      if (fees) {
        if (fees.olderTransferFee) Object.freeze(fees.olderTransferFee)
        if (fees.newerTransferFee) Object.freeze(fees.newerTransferFee)
        Object.freeze(fees)
      }
      return Object.freeze(token)
    })
  }

  private async readMintAccounts(mints: PublicKey[]): Promise<MintAccount[]> {
    if (mints.length === 1) {
      const response = await this.withRpcRetry(
        () => this.connection.getParsedAccountInfo(mints[0], 'confirmed'),
        'getParsedAccountInfo',
      )
      return [checkedAccountValue(response, 0, 'incomplete_mint_accounts')]
    }
    const response = await this.withRpcRetry(
      () => this.connection.getMultipleParsedAccounts(mints, { commitment: 'confirmed' }),
      'getMultipleParsedAccounts',
    )
    return checkedAccountValue(response, 0, 'incomplete_mint_accounts')
  }

  private tokenMetadataFromAccount(mint: PublicKey, address: string, account: MintAccount): TokenMetadataResponse {
    const syncedAt = Math.floor(Date.now() / 1000)
    if (!account) {
      return {
        mint: address,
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

    if (account.executable || !(account.owner instanceof PublicKey) || !account.data) {
      throw new Error('invalid_solana_mint_account')
    }
    const parsed = 'parsed' in account.data ? account.data.parsed?.info : null
    const decimals = parsed?.decimals ?? null
    if (decimals !== null) checkTokenDecimals(decimals)
    const supply = parsed?.supply == null ? null : tokenDigits(parsed.supply)
    const programId = account.owner.equals(TOKEN_PROGRAM_ID) ? SPL_PROGRAM_ADDRESS
      : account.owner.equals(TOKEN_2022_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ADDRESS : account.owner.toBase58()
    const extensions = this.tokenExtensions(parsed)
    return {
      mint: address,
      exists: true,
      program: this.tokenProgramName(programId),
      programId,
      extensions: [...extensions.keys()].sort(),
      transferFeeConfig: this.tokenTransferFeeConfig(extensions.get('transferFeeConfig')),
      transferHook: this.tokenTransferHook(extensions.get('transferHook'), mint),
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
  }

  async getTokenMetadataBatch(mintAddresses: string[]): Promise<TokenMetadataBatchResponse> {
    const unique = new Set(mintAddresses)
    const tokens = new Array<TokenMetadataResponse>(unique.size)
    const misses: { index: number; address: string; mint: PublicKey }[] = []
    // Validate all missing keys before scheduling any reads. Hits need
    // neither PublicKey conversion nor a separate promise for each mint.
    let index = 0
    for (const address of unique) {
      const cached = this.cacheEntry<TokenMetadataResponse>(`token-metadata:${address}`)
      if (cached) tokens[index] = cached.value
      else misses.push({ index, address, mint: new PublicKey(address) })
      index++
    }
    for (let i = 0; i < misses.length; i += MAX_ACCOUNTS_PER_READ) {
      const page = misses.slice(i, i + MAX_ACCOUNTS_PER_READ)
      const rows = await Promise.all(page.map(({ address, mint }) => this.loadMint(address, mint)))
      for (let j = 0; j < page.length; j++) tokens[page[j].index] = rows[j]
    }
    return {
      total: tokens.length,
      syncedAt: Math.floor(Date.now() / 1000),
      tokens,
    }
  }

  private async loadTokenAccounts(inventory: Inventory, program: SolanaTokenProgram): Promise<void> {
    const { owner, ownerAddress, minSlot, accounts, mints, tokens } = inventory
    const programId = program === 'spl-token' ? TOKEN_PROGRAM_ID : TOKEN_2022_PROGRAM_ID
    const programAddress = program === 'spl-token' ? SPL_PROGRAM_ADDRESS : TOKEN_2022_PROGRAM_ADDRESS
    const response = await this.withRpcRetry(
      () => this.connection.getParsedTokenAccountsByOwner(owner, { programId }, 'confirmed'),
      'getParsedTokenAccountsByOwner',
    )
    // The SDK's parsed listing takes only a commitment, so check its context
    // even for an empty value, before this inventory can be authoritative.
    const slot = response.context?.slot
    if (!Number.isSafeInteger(slot) || slot < minSlot || slot > minSlot + 64 || !Array.isArray(response.value)) {
      throw new Error('invalid_solana_token_context')
    }
    const nativeMint = program === 'spl-token'
      ? 'So11111111111111111111111111111111111111112'
      : '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP'
    for (const entry of response.value) {
      if (!entry?.account?.data) throw new Error('invalid_solana_token_account')
      const data = entry.account.data
      const parsed = 'parsed' in data ? data.parsed : null
      const info = parsed?.info
      const tokenAmount = info?.tokenAmount
      const amount = tokenAmount?.amount
      const decimals = tokenAmount?.decimals
      if (entry.account.executable !== false || !entry.account.owner?.equals(programId) ||
          parsed?.type !== 'account' || info?.owner !== ownerAddress ||
          typeof info.mint !== 'string' ||
          (info.state !== 'initialized' && info.state !== 'frozen') || typeof info.isNative !== 'boolean' ||
          (info.isNative && (info.mint !== nativeMint || decimals !== 9))) {
        throw new Error('invalid_solana_token_account')
      }
      const accountAddress = entry.pubkey.toBase58()
      if (accounts.has(accountAddress)) throw new Error('invalid_solana_duplicate_account')
      accounts.add(accountAddress)
      const first = mints.get(info.mint)
      if (!first && !isSolanaAddress(info.mint)) throw new Error('invalid_solana_token_account')
      if (first && (first.program !== program || first.decimals !== decimals || first.isNative !== info.isNative)) {
        throw new Error('invalid_solana_mint_definition')
      }
      checkTokenDecimals(decimals)
      tokenDigits(amount)
      const token: SolanaTokenBalance = {
        type: 'token',
        accountAddress,
        mint: info.mint,
        owner: info.owner,
        program,
        programId: programAddress,
        amount,
        decimals,
        uiAmountString: this.formatIntegerAmount(amount, decimals),
        state: info.state,
        isNative: info.isNative,
        delegatedAmount: this.parsedTokenAmount(info.delegatedAmount),
        rentExemptReserve: this.parsedTokenAmount(info.rentExemptReserve),
      }
      if (!first) mints.set(info.mint, token)
      tokens.push(Object.freeze(token))
    }
  }

  private programAddress(id: PublicKey | string, addresses: Map<string, string>): string {
    if (typeof id === 'string') return id
    const key = id.toBuffer().toString('hex')
    let encoded = addresses.get(key)
    if (!encoded) {
      encoded = id.toBase58()
      addresses.set(key, encoded)
    }
    return encoded
  }

  private walletTransactionRecord(
    entry: ConfirmedSignatureInfo,
    wallet: AccountAddress,
    page: WalletPage,
    index: number,
    programAddresses: Map<string, string>,
  ): WalletTransactionRecord {
    const tx = page.parsed[index]
    const { signature, slot } = entry
    const signatureFailed = entry.err != null
    const blockTime = entry.blockTime ?? 0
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

    const instructions = tx.transaction.message.instructions
    const onlyProgram = instructions?.length === 1 && !tx.meta?.innerInstructions?.length
      ? instructions[0].programId : null
    let programIds: string[]
    let route: SpotRoute | null
    if (onlyProgram) {
      const match = this.routePrograms.find(program =>
        typeof onlyProgram === 'string' ? program.address === onlyProgram : program.key.equals(onlyProgram))
      programIds = [match?.address ?? this.programAddress(onlyProgram, programAddresses)]
      route = match?.route ?? null
    } else {
      const programs = new Set<string>()
      route = this.transactionRoute(tx, id => programs.add(this.programAddress(id, programAddresses)))
      programIds = [...programs].sort()
    }
    return {
      signature,
      slot: tx.slot,
      timestamp: tx.blockTime ?? blockTime,
      status: tx.meta?.err || signatureFailed ? 'failed' : 'success',
      feeLamports: tx.meta?.fee == null ? null : this.lamportsString(tx.meta.fee),
      nativeBalanceChangeLamports: this.nativeBalanceChangeLamports(tx, wallet),
      tokenBalanceChanges: this.walletTokenBalanceChanges(this.walletMintBalances(tx, page.read, index)),
      programIds,
      solswapRoute: route,
    }
  }

  private nativeBalanceChangeLamports(tx: ParsedTransactionWithMeta, wallet: AccountAddress): string | null {
    let seen = false
    let delta = 0n
    for (let index = 0; index < tx.transaction.message.accountKeys.length; index += 1) {
      if (!this.accountMatches(tx, index, wallet)) continue
      const pre = tx.meta?.preBalances?.[index]
      const post = tx.meta?.postBalances?.[index]
      if (pre == null || post == null) continue
      seen = true
      delta += BigInt(this.checkedLamports(post)) - BigInt(this.checkedLamports(pre))
    }
    return seen ? delta.toString() : null
  }

  private walletTokenBalanceChanges(balances: ReadonlyMap<string, MintBalances>) {
    const changes = []
    for (const [mint, { preAmount, postAmount, decimals }] of balances) {
      const delta = postAmount - preAmount
      if (delta === 0n) continue
      const amountDelta = delta.toString()
      changes.push({
        mint,
        preAmount: preAmount.toString(),
        postAmount: postAmount.toString(),
        amountDelta,
        decimals,
        uiAmountDeltaString: this.formatSignedIntegerAmount(amountDelta, decimals),
      })
    }
    return changes.sort((a, b) => a.mint.localeCompare(b.mint))
  }

  private walletMintBalances(tx: ParsedTransactionWithMeta, read: WalletRead, index: number) {
    const cached = read.balances[index]
    if (cached) return cached
    const totals = new Map<string, MintBalances>()
    // Transaction account indices are bytes. Reuse one scratch buffer for
    // the whole scan, with separate markers for pre and post balances.
    const seen = read.seenAccounts
    seen.fill(0)
    const add = (rows: TokenBalance[], field: 'preAmount' | 'postAmount', marker: number) => {
      for (const { accountIndex, owner, mint, uiTokenAmount } of rows) {
        // Multiple accounts can share a mint, but each account occurs once
        // per side, even if a conflicting row claims a different owner.
        markBalanceIndex(accountIndex, tx.transaction.message.accountKeys.length, seen, marker)
        if (owner !== read.address) continue
        const { amount, decimals } = uiTokenAmount
        let balance = totals.get(mint)
        if (!balance) {
          if (!read.checkedMints.has(mint)) {
            if (!isSolanaAddress(mint)) throw new Error('invalid_solana_mint_definition')
            read.checkedMints.add(mint)
          }
          balance = { preAmount: 0n, postAmount: 0n, decimals }
          totals.set(mint, balance)
        }
        if (balance.decimals !== decimals) throw new Error('invalid_solana_mint_definition')
        balance[field] += this.rawTokenAmount(amount, decimals)
      }
    }
    add(tx.meta?.preTokenBalances ?? [], 'preAmount', 1)
    add(tx.meta?.postTokenBalances ?? [], 'postAmount', 2)
    // Publish only fully validated balances. A failed row must also fail the
    // other reader, and nothing here survives the in-flight page.
    if (index < read.sharedLimit) read.balances[index] = totals
    return totals
  }

  private parsedTokenAmount(value: unknown): string | null {
    if (value == null) return null
    const amount = this.isRecord(value) ? value.amount : value
    return tokenDigits(amount)
  }

  private tokenProgramName(programId: string): SolanaTokenProgram | 'unknown' {
    if (programId === SPL_PROGRAM_ADDRESS) return 'spl-token'
    if (programId === TOKEN_2022_PROGRAM_ADDRESS) return 'token-2022'
    return 'unknown'
  }

  private tokenExtensions(parsed: unknown) {
    const states = new Map<string, unknown>()
    if (this.isRecord(parsed) && Array.isArray(parsed.extensions)) {
      for (const entry of parsed.extensions) {
        if (!this.isRecord(entry) || typeof entry.extension !== 'string') continue
        // Retain the first occurrence, as in the original extension lookup.
        if (!states.has(entry.extension)) states.set(entry.extension, entry.state)
      }
    }
    return states
  }

  private tokenTransferFeeConfig(state: unknown): TokenTransferFeeConfig | null {
    if (!this.isRecord(state)) return null

    return {
      transferFeeConfigAuthority: this.stringOrNull(state.transferFeeConfigAuthority),
      withdrawWithheldAuthority: this.stringOrNull(state.withdrawWithheldAuthority),
      withheldAmount: this.integerStringOrNull(state.withheldAmount),
      olderTransferFee: this.tokenTransferFee(state.olderTransferFee),
      newerTransferFee: this.tokenTransferFee(state.newerTransferFee),
    }
  }

  private tokenTransferHook(state: unknown, mint: PublicKey): TokenTransferHook | null {
    if (!this.isRecord(state)) return null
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

  private rawTokenAmount(value: string, decimals: number): bigint {
    checkTokenDecimals(decimals)
    return parseTokenUnits(value)
  }

  private checkedLamports(value: number): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid_solana_lamports')
    return value
  }

  private lamportsString(value: number): string {
    return String(this.checkedLamports(value))
  }

  private formatSignedIntegerAmount(value: string, decimals: number): string {
    const negative = value.startsWith('-')
    const formatted = this.formatIntegerAmount(negative ? value.slice(1) : value, decimals)
    if (!negative || formatted === '0') return formatted
    return `-${formatted}`
  }

  private formatIntegerAmount(digits: string, decimals: number): string {
    // Inputs are canonical integer strings. Trim only fractional zeroes,
    // before adding leading padding, even at the SPL limit of 255 decimals.
    if (decimals === 0 || digits === '0') return digits
    const point = digits.length - decimals
    let end = digits.length
    while (end > point && digits.charCodeAt(end - 1) === 48) end--
    if (point <= 0) return '0.' + '0'.repeat(-point) + digits.slice(0, end)
    if (end === point) return digits.slice(0, point)
    return digits.slice(0, point) + '.' + digits.slice(point, end)
  }

  private loadWalletHistory(walletAddress: string): Promise<WalletHistory> {
    // A market filter changes only the view of the same wallet scan.
    return this.memoize(`wallet-swaps:${walletAddress}`, async () => {
      const wallet = new PublicKey(walletAddress)
      const swaps: WalletSwapRecord[] = []
      if (this.routePrograms.length) {
        const { signatures, parsed, read } = await this.readWalletPage(wallet, walletAddress, null, this.config.accountScanLimit)
        for (let i = 0; i < parsed.length; i++) {
          const tx = parsed[i]
          if (!tx) continue
          const swap = this.extractWalletSwap(tx, read, i, signatures[i])
          if (swap) swaps.push(swap)
        }
        swaps.sort((a, b) => b.timestamp - a.timestamp)
      } else {
        // No transaction can match. Still enforce the mainnet identity check.
        await this.getClusterHealth()
      }
      return { response: { wallet: walletAddress, total: swaps.length, syncedAt: Math.floor(Date.now() / 1000), swaps } }
    })
  }

  async getWalletSwaps(walletAddress: string, marketKey?: string | null): Promise<WalletSwapsResponse> {
    const { response: history } = await this.loadWalletHistory(walletAddress)
    // Position summaries are computed lazily from this same snapshot. Never
    // expose its mutable records to either filtered or unfiltered callers.
    const rows = marketKey ? history.swaps.filter(entry => entry.marketKey === marketKey) : history.swaps
    return { ...history, swaps: rows.map(entry => ({ ...entry })), total: rows.length }
  }

  async getSpotPositions(walletAddress: string): Promise<SpotPositionsResponse> {
    const history = await this.loadWalletHistory(walletAddress)
    // Expire the cost basis with the exact scan used to calculate it.
    history.positions ??= this.summarizePositions(history.response.swaps)
    return {
      wallet: history.response.wallet,
      total: history.positions.length,
      syncedAt: history.response.syncedAt,
      positions: history.positions.map(row => ({ ...row, routeCounts: { ...row.routeCounts } })),
    }
  }

  async getPendingIntents(walletAddress: string, marketAddress?: string | null): Promise<PendingIntentsResponse> {
    const program = this.config.batchAuctionProgramId
    if (!program || !marketAddress) {
      const address = new PublicKey(walletAddress).toBase58()
      return { wallet: address, marketAddress: marketAddress ?? null, syncedAt: Math.floor(Date.now() / 1000), intents: [] }
    }

    const result = await this.memoize(`pending-intents:${walletAddress}:${marketAddress}`, async () => {
      const wallet = new PublicKey(walletAddress)
      const window = await this.readAuctionWindow(marketAddress)
      if (!window) {
        return { wallet: walletAddress, marketAddress, syncedAt: Math.floor(Date.now() / 1000), intents: [] }
      }

      const { market, epochs, minContextSlot } = window
      const pdas = epochs.map(epoch => batchIntentPda(program, market, wallet, epoch))
      const accounts = await this.intentReads.read(pdas, minContextSlot)
      const walletBytes = wallet.toBuffer()
      const intents: PendingIntentSummary[] = []

      for (let index = 0; index < accounts.length; index += 1) {
        const account = accounts[index]?.account
        const epoch = epochs[index]
        if (!account || epoch == null) continue
        this.checkBatchAccount(account, market)
        const decoded = decodeIntent(account.data)
        if (!account.data.subarray(34, 66).equals(walletBytes) ||
            decoded.epoch !== epoch || decoded.side > 1) {
          throw new Error('invalid_batch_intent')
        }
        if (decoded.cancelled || decoded.claimed) continue
        intents.push({
          id: `${walletAddress}:${marketAddress}:${epoch}`,
          marketAddress,
          wallet: walletAddress,
          epoch: epoch.toString(),
          side: decoded.side === 0 ? 'sell' : 'buy',
          amountIn: decoded.amountIn.toString(),
          minOut: decoded.minOut.toString(),
          filledIn: decoded.filledIn.toString(),
          amountOut: decoded.amountOut.toString(),
          refundIn: decoded.refundIn.toString(),
          priceQuote: this.q64ToNumber(decoded.priceQ64_64),
          cleared: decoded.cleared,
          cancelled: decoded.cancelled,
          claimed: decoded.claimed,
        })
      }

      return {
        wallet: walletAddress,
        marketAddress,
        syncedAt: Math.floor(Date.now() / 1000),
        intents: intents.reverse(),
      }
    })
    return { ...result, intents: result.intents.map(row => ({ ...row })) }
  }

  private auctionReads(length: number, incomplete: string, invalidContext?: string) {
    // Only coalesce accounts with the same layout and minimum slot. Do not
    // download the full data of an arbitrary address supplied as a market.
    return new AccountReads<AuctionRead>(async (keys, minContextSlot) => {
      const options = {
        commitment: 'confirmed' as const,
        minContextSlot: minContextSlot || undefined,
        dataSlice: { offset: 0, length },
      }
      if (keys.length === 1) {
        const result = await this.withRpcRetry(
          () => this.connection.getAccountInfoAndContext(keys[0], options), 'getAccountInfo',
        )
        const account = checkedAccountValue(result, minContextSlot, invalidContext)
        return [account && { account, slot: result.context.slot }]
      }
      const result = await this.withRpcRetry(
        () => this.connection.getMultipleAccountsInfoAndContext(keys, options), 'getMultipleAccountsInfo',
      )
      const accounts = checkedAccountValue(result, minContextSlot, invalidContext)
      if (!Array.isArray(accounts)) throw new Error(incomplete)
      return accounts.map(account => account && { account, slot: result.context.slot })
    }, incomplete)
  }

  private readAuctionWindow(marketAddress: string) {
    // Share the current read across wallets, never a completed window. The
    // auction can advance several epochs during the health cache lifetime.
    return this.memoize(`auction-window:${marketAddress}`, async () => {
      const config = await this.readMarketConfig(marketAddress)
      if (!config) return null
      const { latestSlot } = await this.getClusterHealth()
      const minContextSlot = Math.max(config.slot, latestSlot)
      const current = currentEpochForSlot(BigInt(minContextSlot), config.scheduleStartSlot, config.auctionDurationSlots)
      const epochs = current === 0n ? [0n, 1n] : [current - 1n, current, current + 1n]
      return { market: config.market, epochs, minContextSlot }
    }, 0)
  }

  private checkBatchAccount(account: AccountInfo<Buffer>, market?: PublicKey): void {
    const program = this.config.batchAuctionProgramId
    if (account.executable !== false || account.data[0] !== 1 || (program && !account.owner.equals(program)) ||
        (market && !account.data.subarray(2, 34).equals(market.toBuffer()))) {
      throw new Error('invalid_batch_account')
    }
  }

  private readMarketConfig(marketAddress: string) {
    // A live configuration can serve both chart and intent requests. A later
    // intent window must never take its epoch from a completed chart scan.
    return this.memoize(`market-config:${marketAddress}`, async () => {
      const market = new PublicKey(marketAddress)
      const [row] = await this.marketReads.read([market])
      if (!row) return null
      this.checkBatchAccount(row.account)
      return { market, slot: row.slot, ...decodeMarketConfig(row.account.data) }
    }, 0)
  }

  private async loadMarketHistory(marketAddress: string): Promise<MarketHistory> {
    // Keep compact vault changes instead of retaining entire parsed RPC transactions.
    return this.memoize(`market-history:${marketAddress}`, async () => {
      const snapshot = await this.readMarketConfig(marketAddress)
      let config: IndexedMarket | null = null
      let trades: VaultTrade[] = []
      if (snapshot) {
        const assetMint = snapshot.mintToken.toBase58()
        const quoteMint = snapshot.mintXor.toBase58()
        config = { ...snapshot, assetMint, quoteMint, marketKey: this.marketKeyFor(assetMint, quoteMint) }
        const signatures = await this.withRpcRetry(
          () => this.connection.getSignaturesForAddress(snapshot.market, {
            limit: this.config.marketScanLimit, minContextSlot: snapshot.slot,
          }),
          'getSignaturesForAddress',
        )
        const transactions = await this.loadParsedTransactions(signatures, this.config.marketScanLimit, { tradesOnly: true })
        trades = this.vaultTrades(transactions, signatures, config)
      }
      return { marketAddress, config, trades, candles: new Map(), syncedAt: Math.floor(Date.now() / 1000) }
    })
  }

  async getMarketCandles(
    marketAddress: string,
    interval: CandleInterval,
    limit: number,
  ): Promise<MarketCandlesResponse> {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('invalid_limit')
    const history = await this.loadMarketHistory(marketAddress)
    const { config, syncedAt } = history
    const rows = this.candlesFor(history, interval, limit)
    // The overview and later callers use the same internal candles.
    const candles = new Array<MarketCandle>(Math.min(rows.length, limit))
    for (let i = 0; i < candles.length; i++) candles[i] = { ...rows[candles.length - 1 - i] }
    return {
      marketAddress,
      marketKey: config?.marketKey ?? 'unknown',
      interval,
      syncedAt,
      candles,
    }
  }

  async getMarketOverview(marketAddress: string): Promise<MarketOverview> {
    const history = await this.loadMarketHistory(marketAddress)
    // Expire the overview with the scan that priced it. A failed epoch read can retry.
    history.overview ??= this.buildMarketOverview(history).catch((error) => {
      delete history.overview
      throw error
    })
    return { ...await history.overview }
  }

  private async buildMarketOverview(history: MarketHistory): Promise<MarketOverview> {
    const { config: marketConfig, marketAddress } = history
    if (!marketConfig) {
      return {
        marketAddress,
        marketKey: 'unknown',
        assetMint: 'unknown',
        quoteMint: 'unknown',
        currentPriceQuote: null,
        currentPriceUsd: null,
        sessionHighQuote: null,
        sessionLowQuote: null,
        sessionChangePct: null,
        demandSkewPct: null,
        currentEpoch: null,
        epochCleared: null,
        totalTokenSupply: null,
        totalTokenDemand: null,
        totalTokenCleared: null,
        syncedAt: history.syncedAt,
      }
    }

    const candles = this.candlesFor(history, '1h', 48)
    const count = Math.min(candles.length, 48)
    const first = candles[count - 1]
    const last = candles[0]
    let high = -Infinity, low = Infinity
    for (let i = 0; i < count; i++) {
      high = Math.max(high, candles[i].high)
      low = Math.min(low, candles[i].low)
    }
    const sessionChangePct =
      first && last && first.open > 0 ? ((last.close - first.open) / first.open) * 100 : null

    let currentEpoch: bigint | null = null
    let epochState: ReturnType<typeof decodeEpochState> | null = null

    if (this.config.batchAuctionProgramId) {
      const { market } = marketConfig
      const liveSlot = await this.liveSlot()
      if (!Number.isSafeInteger(liveSlot) || liveSlot <= 0) throw new Error('invalid_solana_market_slot')
      const slot = Math.max(marketConfig.slot, liveSlot)
      currentEpoch = currentEpochForSlot(BigInt(slot), marketConfig.scheduleStartSlot, marketConfig.auctionDurationSlots)
      const epochPda = batchEpochPda(this.config.batchAuctionProgramId, market, currentEpoch)
      const [row] = await this.epochReads.read([epochPda], slot)
      if (row) {
        const epochAccount = row.account
        this.checkBatchAccount(epochAccount, market)
        epochState = decodeEpochState(epochAccount.data)
        if (epochState.epoch !== currentEpoch) throw new Error('invalid_batch_epoch')
      }
    }

    const currentPriceQuote = this.q64ToNumber(epochState?.priceQ64_64 ?? null) ?? last?.close ?? null
    return {
      marketAddress,
      marketKey: marketConfig.marketKey,
      assetMint: marketConfig.assetMint,
      quoteMint: marketConfig.quoteMint,
      currentPriceQuote,
      currentPriceUsd: currentPriceQuote == null ? null : currentPriceQuote * this.config.quoteUsdRate,
      sessionHighQuote: count ? high : null,
      sessionLowQuote: count ? low : null,
      sessionChangePct,
      demandSkewPct: epochState ? this.computeDemandSkew(epochState.totalTokenSupply, epochState.totalTokenDemand) : null,
      currentEpoch: currentEpoch?.toString() ?? null,
      epochCleared: epochState?.cleared ?? null,
      totalTokenSupply: epochState?.totalTokenSupply.toString() ?? null,
      totalTokenDemand: epochState?.totalTokenDemand.toString() ?? null,
      totalTokenCleared: epochState?.totalTokenCleared.toString() ?? null,
      syncedAt: history.syncedAt,
    }
  }

  private cacheEntry<T>(key: string): CacheEntry<T> | undefined {
    const cached = this.cache.get(key) as CacheEntry<T> | undefined
    if (cached) {
      this.cache.delete(key)
      if (cached.expiresAt > Date.now()) {
        // Keep recently used entries without extending their freshness.
        this.cache.set(key, cached)
        return cached
      }
    }
  }

  private async memoize<T>(key: string, resolver: () => Promise<T>, ttlMs = this.config.cacheTtlMs): Promise<T> {
    const cached = this.cacheEntry<T>(key)
    if (cached) return cached.value
    const pending = this.inFlight.get(key) as Promise<T> | undefined
    if (pending) return pending
    const operation = resolver()
      .then((value) => {
        if (ttlMs <= 0) return value
        if (this.cache.size >= MAX_CACHE_ENTRIES) {
          const oldest = this.cache.keys().next()
          if (!oldest.done) this.cache.delete(oldest.value)
        }
        this.cache.set(key, {
          value,
          expiresAt: Date.now() + ttlMs,
        })
        return value
      })
      .finally(() => {
        if (this.inFlight.get(key) === operation) this.inFlight.delete(key)
      })
    this.inFlight.set(key, operation)
    return operation
  }

  private async withRpcRetry<T>(operation: () => Promise<T>, label: string): Promise<T> {
    const maxAttempts = Math.max(1, this.config.rpcRetryAttempts)
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await operation()
      } catch (error) {
        const after = (error as { retryAfterMs?: number })?.retryAfterMs ?? 0
        // Never shorten a provider's cooldown to fit our backoff cap.
        if (attempt >= maxAttempts || !this.isRetryableRpcError(error) || after > MAX_RETRY_DELAY_MS) {
          throw new Error(`${label}_failed_after_${attempt}_attempts`, { cause: error })
        }
        await this.delay(Math.max(after, this.retryDelayMs(attempt)))
      }
    }
  }

  private isRetryableRpcError(error: unknown): boolean {
    const status = typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : null
    if (status != null) return status === 408 || status === 425 || status === 429 || status >= 500

    if (error instanceof Error && error.name === 'TimeoutError') return true
    const source = error as { code?: unknown; cause?: { code?: unknown } }
    const code = source?.code ?? source?.cause?.code
    if (code === SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_MIN_CONTEXT_SLOT_NOT_REACHED) return true
    if (typeof code === 'string' && ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED'].includes(code)) return true

    const message = error instanceof Error ? error.message.toLowerCase() : ''
    return message.includes('429') || message.includes('timeout') || message.includes('temporarily unavailable')
  }

  private retryDelayMs(attempt: number): number {
    const baseDelay = Math.max(0, this.config.rpcRetryBaseDelayMs)
    const cappedExponent = Math.min(attempt - 1, 6)
    return Math.min(baseDelay * 2 ** cappedExponent, MAX_RETRY_DELAY_MS)
  }

  private delay(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private async readTransactionBatch(signatures: string[]) {
    const parsed = await this.withRpcRetry(
      () => this.connection.getParsedTransactions(signatures, {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
      }),
      'getParsedTransactions',
    )
    if (parsed.length !== signatures.length) throw new Error('incomplete_solana_transactions')
    // JSON-RPC batch results can arrive out of order. Nulls have no signature
    // and correspond to the requested keys left without a transaction.
    const bySignature = new Map<string, ParsedTransactionWithMeta | null>()
    for (const key of signatures) bySignature.set(key, null)
    for (const tx of parsed) {
      if (tx === null) continue
      const key = tx.transaction.signatures[0]
      if (bySignature.get(key) !== null) throw new Error('unexpected_solana_transaction')
      bySignature.set(key, tx)
    }
    return bySignature
  }

  private async loadParsedTransactions(
    entries: ConfirmedSignatureInfo[],
    limit: number,
    { before = null, tradesOnly = false }: { before?: string | null; tradesOnly?: boolean } = {},
  ) {
    if (!Array.isArray(entries) || entries.length > limit) throw new Error('invalid_solana_signature_list')
    if (!entries.length) return []
    // Join overlapping reads once per RPC batch, even when hundreds of
    // signatures are shared. Validate the entire page before starting work.
    const seen = new Set<string>()
    const batches = new Map<TransactionBatch, number[]>()
    const misses: string[] = []
    const missingIndices: number[] = []
    const ordered = new Array<ParsedTransactionWithMeta | null>(entries.length)
    for (let i = 0; i < entries.length; i++) {
      const { signature, slot, blockTime } = entries[i] ?? {}
      if (typeof signature !== 'string' || !signature || signature === before || seen.has(signature) ||
          !Number.isSafeInteger(slot) || slot < 0 ||
          (blockTime != null && (!Number.isSafeInteger(blockTime) || blockTime < 0))) {
        throw new Error('invalid_solana_signature_list')
      }
      seen.add(signature)
      // Failed transactions cannot change a vault. Still check every signature
      // and keep its original index, including when a wallet needs its details.
      if (tradesOnly && entries[i].err != null) {
        ordered[i] = null
        continue
      }
      const batch = this.pendingTransactions.get(signature)
      if (!batch) {
        misses.push(signature)
        missingIndices.push(i)
      } else {
        const indices = batches.get(batch)
        if (indices) indices.push(i)
        else batches.set(batch, [i])
      }
    }
    if (misses.length) {
      const batch = this.readTransactionBatch(misses).finally(() => {
        for (const signature of misses) this.pendingTransactions.delete(signature)
      })
      for (const signature of misses) this.pendingTransactions.set(signature, batch)
      batches.set(batch, missingIndices)
    }
    await Promise.all(Array.from(batches, async ([batch, indices]) => {
      const results = await batch
      for (const index of indices) {
        const { signature, slot, err } = entries[index]
        const tx = results.get(signature) ?? null
        if (tx && (tx.slot !== slot || (tx.meta && (tx.meta.err != null) !== (err != null)) ||
            (tx.blockTime != null && entries[index].blockTime != null && tx.blockTime !== entries[index].blockTime) ||
            (tx.blockTime != null && (!Number.isSafeInteger(tx.blockTime) || tx.blockTime < 0)))) {
          throw new Error('inconsistent_solana_transaction')
        }
        ordered[index] = tx
      }
    }))
    return ordered
  }

  private extractWalletSwap(
    tx: ParsedTransactionWithMeta, read: WalletRead, index: number, entry: ConfirmedSignatureInfo,
  ): WalletSwapRecord | null {
    const route = this.transactionRoute(tx)
    if (!route) return null

    const status = entry.err != null ? 'failed' : 'success'
    const timestamp = tx.blockTime ?? entry.blockTime ?? 0
    let pay: { mint: string; value: number } | undefined
    let receive: { mint: string; value: number } | undefined
    // Subtract in raw units first so a small swap against a large balance survives.
    for (const [mint, { preAmount, postAmount, decimals }] of this.walletMintBalances(tx, read, index)) {
      const value = Number(postAmount - preAmount) / TOKEN_SCALES[decimals]
      if (value < (pay?.value ?? 0)) pay = { mint, value }
      if (value > (receive?.value ?? 0)) receive = { mint, value }
    }

    if (!pay && !receive) {
      return {
        id: `${tx.transaction.signatures[0] ?? 'unknown'}:${route}`,
        signature: tx.transaction.signatures[0] ?? 'unknown',
        slot: tx.slot,
        timestamp,
        status,
        route,
        marketKey: 'unknown',
        assetMint: null,
        quoteMint: this.quoteMint,
        payMint: null,
        receiveMint: null,
        payAmount: null,
        receiveAmount: null,
        side: 'swap',
        qty: null,
        priceQuote: null,
        notionalQuote: null,
        priceUsd: null,
        notionalUsd: null,
      }
    }

    const payMint = pay?.mint ?? null
    const receiveMint = receive?.mint ?? null
    const payAmount = pay ? Math.abs(pay.value) : null
    const receiveAmount = receive ? receive.value : null

    let assetMint: string | null = null
    let quoteMint: string | null = null
    let side: 'buy' | 'sell' | 'swap' = 'swap'
    let qty: number | null = null
    let notionalQuote: number | null = null

    if (this.quoteMint && (payMint === this.quoteMint || receiveMint === this.quoteMint)) {
      quoteMint = this.quoteMint
      if (payMint === this.quoteMint && receiveMint) {
        assetMint = receiveMint
        side = 'buy'
        qty = receiveAmount
        notionalQuote = payAmount
      } else if (receiveMint === this.quoteMint && payMint) {
        assetMint = payMint
        side = 'sell'
        qty = payAmount
        notionalQuote = receiveAmount
      }
    }

    const marketKey = assetMint && quoteMint ? this.marketKeyFor(assetMint, quoteMint) : this.marketKeyFor(payMint, receiveMint)
    const priceQuote =
      qty != null && notionalQuote != null && qty > 0 ? notionalQuote / qty : null

    return {
      id: `${tx.transaction.signatures[0] ?? 'unknown'}:${route}`,
      signature: tx.transaction.signatures[0] ?? 'unknown',
      slot: tx.slot,
      timestamp,
      status,
      route,
      marketKey,
      assetMint,
      quoteMint,
      payMint,
      receiveMint,
      payAmount,
      receiveAmount,
      side,
      qty,
      priceQuote,
      notionalQuote,
      priceUsd: priceQuote == null ? null : priceQuote * this.config.quoteUsdRate,
      notionalUsd: notionalQuote == null ? null : notionalQuote * this.config.quoteUsdRate,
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
          realizedPnlUsd: 0,
          unrealizedPnlQuote: 0,
          unrealizedPnlUsd: 0,
          buyQty: 0,
          sellQty: 0,
          routeCounts: { batch: 0, dlmm: 0, rfq: 0 },
          lastTimestamp: 0,
        }
        grouped.set(swap.marketKey, summary)
      }

      summary.routeCounts[swap.route] += 1
      summary.lastTimestamp = Math.max(summary.lastTimestamp, swap.timestamp)
      if (swap.priceQuote != null) {
        summary.lastPriceQuote = swap.priceQuote
        summary.lastPriceUsd = swap.priceQuote * this.config.quoteUsdRate
      }

      if (swap.side === 'buy' && swap.qty != null && swap.notionalQuote != null) {
        const existingCost = (summary.avgEntryQuote ?? 0) * summary.qty
        summary.qty += swap.qty
        summary.buyQty += swap.qty
        summary.avgEntryQuote = summary.qty > 0 ? (existingCost + swap.notionalQuote) / summary.qty : null
        continue
      }

      if (swap.side === 'sell' && swap.qty != null && swap.notionalQuote != null) {
        const avgEntry = summary.avgEntryQuote ?? 0
        const qtySold = Math.min(summary.qty, swap.qty)
        summary.sellQty += swap.qty
        summary.realizedPnlQuote += swap.notionalQuote - qtySold * avgEntry
        summary.qty = Math.max(0, summary.qty - qtySold)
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
      entry.avgEntryUsd = entry.avgEntryQuote == null ? null : entry.avgEntryQuote * this.config.quoteUsdRate
      entry.realizedPnlUsd = entry.realizedPnlQuote * this.config.quoteUsdRate
      entry.unrealizedPnlQuote = unrealizedQuote
      entry.unrealizedPnlUsd = unrealizedQuote * this.config.quoteUsdRate
      return entry
    })

    return positions.sort((a, b) => b.lastTimestamp - a.lastTimestamp)
  }

  private vaultTrades(
    transactions: (ParsedTransactionWithMeta | null)[], signatures: ConfirmedSignatureInfo[], config: IndexedMarket,
  ): VaultTrade[] {
    const { assetMint: base, quoteMint: quote } = config
    const trades: VaultTrade[] = []
    const seen = new Uint8Array(256)
    const tokenVault: Vault = { key: config.vaultToken }
    const xorVault: Vault = { key: config.vaultXor }
    const vaults = (tx: ParsedTransactionWithMeta, rows: TokenBalance[], marker: number) => {
      let token: TokenBalance | undefined
      let xor: TokenBalance | undefined
      for (const row of rows) {
        const index = row.accountIndex
        markBalanceIndex(index, tx.transaction.message.accountKeys.length, seen, marker, 'duplicate_solana_vault_balance')
        if (row.mint === base && this.accountMatches(tx, index, tokenVault)) {
          if (token) throw new Error('duplicate_solana_vault_balance')
          token = row
        } else if (row.mint === quote && this.accountMatches(tx, index, xorVault)) {
          if (xor) throw new Error('duplicate_solana_vault_balance')
          xor = row
        }
      }
      return { token, xor }
    }
    for (let i = 0; i < transactions.length; i++) {
      const tx = transactions[i]
      if (!tx) continue
      const timestamp = tx.blockTime ?? signatures[i].blockTime ?? 0
      if (!tx.meta || tx.meta.err || timestamp <= 0) continue
      seen.fill(0)
      const pre = vaults(tx, tx.meta.preTokenBalances ?? [], 1)
      const post = vaults(tx, tx.meta.postTokenBalances ?? [], 2)
      const volumeBase = this.vaultVolume(tokenVault, pre.token?.uiTokenAmount, post.token?.uiTokenAmount)
      if (!volumeBase) continue
      const volumeQuote = this.vaultVolume(xorVault, pre.xor?.uiTokenAmount, post.xor?.uiTokenAmount)
      if (volumeQuote) trades.push({ timestamp, slot: tx.slot, volumeBase, volumeQuote })
    }
    // Open and close depend on chronology, independently of RPC response ordering.
    return trades.sort((a, b) => a.timestamp - b.timestamp || a.slot - b.slot)
  }

  private vaultVolume(vault: Vault, pre?: TokenBalance['uiTokenAmount'], post?: TokenBalance['uiTokenAmount']): number | null {
    // An incomplete vault record is not a change from or to a zero balance.
    if (!pre || !post) return null
    if (vault.decimals === undefined) {
      checkTokenDecimals(pre.decimals)
      vault.decimals = pre.decimals
    }
    if (pre.decimals !== vault.decimals || post.decimals !== vault.decimals) throw new Error('invalid_solana_mint_definition')
    return Math.abs(tokenUnitDelta(pre.amount, post.amount)) / TOKEN_SCALES[vault.decimals]
  }

  private candlesFor(history: MarketHistory, interval: CandleInterval, limit: number): readonly MarketCandle[] {
    const { trades } = history
    let series = history.candles.get(interval)
    if (!series) {
      series = { end: trades.length, newestFirst: [] }
      history.candles.set(interval, series)
    }
    const candles = series.newestFirst
    const bucketSize = INTERVAL_SECONDS[interval]
    // Locate just the requested buckets from the end of the sorted scan.
    // Sum each bucket forwards to preserve both chronology and rounding.
    while (series.end > 0 && candles.length < limit) {
      const end = series.end
      let start = end - 1
      const ts = Math.floor(trades[start].timestamp / bucketSize) * bucketSize
      while (start > 0 && trades[start - 1].timestamp >= ts) start--
      const first = trades[start]
      const open = first.volumeQuote / first.volumeBase
      let high = open, low = open, close = open
      let volumeBase = first.volumeBase, volumeQuote = first.volumeQuote
      let volumeUsd = volumeQuote * this.config.quoteUsdRate
      for (let i = start + 1; i < end; i++) {
        const trade = trades[i]
        close = trade.volumeQuote / trade.volumeBase
        high = Math.max(high, close)
        low = Math.min(low, close)
        volumeBase += trade.volumeBase
        volumeQuote += trade.volumeQuote
        volumeUsd += trade.volumeQuote * this.config.quoteUsdRate
      }
      candles.push({ ts, open, high, low, close, volumeBase, volumeQuote, volumeUsd, tradeCount: end - start })
      series.end = start
    }
    return candles
  }

  // Swaps only need the route. Compare the binary program IDs and encode them
  // only for the wallet transaction endpoint that displays the full list.
  private transactionRoute(tx: ParsedTransactionWithMeta, collect?: (id: PublicKey | string) => void): SpotRoute | null {
    if (!collect && this.routePrograms.length === 0) return null
    let best = this.routePrograms.length
    const visit = (id: PublicKey | string) => {
      if (!id) return
      collect?.(id)
      for (let i = 0; i < best; i++) {
        const program = this.routePrograms[i]
        if (typeof id === 'string' ? id === program.address : program.key.equals(id)) {
          best = i
          break
        }
      }
    }
    for (const ix of tx.transaction.message.instructions ?? []) {
      visit(ix.programId)
      if (!collect && best === 0) return this.routePrograms[0].route
    }
    for (const group of tx.meta?.innerInstructions ?? []) {
      for (const ix of group.instructions ?? []) {
        visit(ix.programId)
        if (!collect && best === 0) return this.routePrograms[0].route
      }
    }
    return this.routePrograms[best]?.route ?? null
  }

  private accountMatches(tx: ParsedTransactionWithMeta, index: number, target: AccountAddress): boolean {
    const account = tx.transaction.message.accountKeys[index]
    // Compare SDK keys directly and encode each target at most once for
    // adapters returning strings. Targets belong only to this scan.
    const key: unknown = account?.pubkey ?? account
    if (typeof key === 'string') return key === (target.encoded ??= target.key.toBase58())
    return key instanceof PublicKey && target.key.equals(key)
  }

  private computeDemandSkew(totalSupply: bigint, totalDemand: bigint): number | null {
    const supply = Number(totalSupply)
    const demand = Number(totalDemand)
    const total = supply + demand
    if (!Number.isFinite(total) || total <= 0) return null
    return (demand / total) * 100
  }

  private marketKeyFor(assetMint: string | null, quoteMint: string | null): string {
    return `${assetMint ?? 'unknown'}::${quoteMint ?? 'unknown'}`
  }

  private q64ToNumber(value: bigint | null | undefined): number | null {
    if (value == null || value <= 0n) return null
    const q64 = 1n << 64n
    const intPart = value / q64
    if (intPart > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
    const fractional = Number((value % q64) * 1_000_000n / q64) / 1_000_000
    return Number(intPart) + fractional
  }
}
