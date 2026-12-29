import { Connection, PublicKey, type ConfirmedSignatureInfo, type ParsedTransactionWithMeta } from '@solana/web3.js'
import { setTimeout as delay } from 'node:timers/promises'
import { SOLANA_TESTNET_GENESIS_HASH } from './solanaIdentity'
import { decodeTrades, type Market, type Trade } from './testnetTrades'

export type Pair = { batch: Market; dlmm: Market }
type RoutedTrade = Readonly<Trade & { route: Market['route'] }>
type Checkpoint = Readonly<{ signature: string; slot?: number; blockTime?: number | null; failed: boolean }>
type History = { head?: Checkpoint; complete: boolean; swaps: readonly RoutedTrade[] }
type SharedTransactions = Map<string, ParsedTransactionWithMeta>
type RefreshReads = { shared: SharedTransactions; metadata: Map<string, Checkpoint> }
type Snapshot = {
  batch: History
  dlmm: History
  result: ReturnType<typeof tradeHistory>
  scannedAtMs: number
}

const FINAL = 'finalized'
const PAGE_SIZE = 1000
const REFRESH_PAGE_SIZE = 32
const TX_BATCH = 2
const DECODE_WINDOW = 32
const MAX_STALE_MS = 300_000
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')

function checkpointOf({ signature, slot, blockTime, err }: ConfirmedSignatureInfo): Checkpoint {
  return { signature, slot, blockTime, failed: err != null }
}

function checkCheckpoint(row: ConfirmedSignatureInfo, saved: Checkpoint) {
  if ((row.err != null) !== saved.failed || (row.slot != null && saved.slot != null && row.slot !== saved.slot) ||
      (row.blockTime != null && saved.blockTime != null && row.blockTime !== saved.blockTime)) {
    throw new Error('conflicting_market_checkpoint')
  }
}

function checkedTransaction(row: ConfirmedSignatureInfo, tx: ParsedTransactionWithMeta | null | undefined) {
  if (!tx?.meta || tx.transaction?.signatures?.[0] !== row.signature || tx.meta.err !== null ||
      !Number.isSafeInteger(tx.blockTime) || (tx.blockTime ?? 0) <= 0 ||
      !Number.isSafeInteger(tx.slot) || tx.slot <= 0 || (row.slot !== undefined && tx.slot !== row.slot) ||
      (row.blockTime != null && tx.blockTime !== row.blockTime)) throw new Error('missing_finalized_transaction')
  return tx
}

// Both scans emit newest first. Preserve the original stable ordering of
// same-slot instructions, with auction executions before pool executions.
function mergeTrades(batch: readonly RoutedTrade[], dlmm: readonly RoutedTrade[]) {
  if (!batch.length) return Object.freeze(dlmm)
  if (!dlmm.length) return Object.freeze(batch)
  const trades = new Array<RoutedTrade>(batch.length + dlmm.length)
  let i = 0, j = 0
  for (let n = 0; n < trades.length; n++) {
    trades[n] = j === dlmm.length || (i < batch.length && batch[i].slot >= dlmm[j].slot)
      ? batch[i++] : dlmm[j++]
  }
  return Object.freeze(trades)
}

function tradeHistory(pair: Pair, trades: readonly RoutedTrade[], scannedAtMs: number, complete: boolean) {
  return Object.freeze({
    serviceId: 'solswap-indexer-testnet',
    genesisHash: SOLANA_TESTNET_GENESIS_HASH,
    commitment: FINAL,
    marketAddress: pair.batch.address.toBase58(),
    poolAddress: pair.dlmm.address.toBase58(),
    marketKey: pair.batch.base.toBase58() + '::' + pair.batch.quote.toBase58(),
    syncedAt: Math.floor(scannedAtMs / 1000),
    stale: false,
    complete,
    trades,
  })
}

export async function verifyTestnet(connection: Connection) {
  const [genesisHash, latestSlot] = await Promise.all([connection.getGenesisHash(), connection.getSlot(FINAL)])
  if (genesisHash !== SOLANA_TESTNET_GENESIS_HASH || !Number.isSafeInteger(latestSlot) || latestSlot <= 0) {
    throw new Error('unexpected_testnet_cluster')
  }
  return Object.freeze({ genesisHash, latestSlot })
}

// Only serve the deployed pairs. Never treat arbitrary wallet addresses as markets.
export async function deploymentPairs(connection: Connection, programs: Record<string, string>, mints: Record<string, string>) {
  const batch = new PublicKey(programs['solswap-batch-auction'])
  const dlmm = new PublicKey(programs['solswap-dlmm'])
  const quote = new PublicKey(mints.xor)
  const bases = [mints.ss, mints.usdt, mints.usdc].filter(Boolean).map(key => new PublicKey(key))
  const accounts = await connection.getMultipleAccountsInfo([quote, ...bases], FINAL)
  const decimals = Array.from(accounts, account => {
    if (!account?.owner.equals(TOKEN_PROGRAM) || account.executable || account.data.length !== 82 || account.data[45] !== 1) {
      throw new Error('invalid_testnet_mint')
    }
    return account.data[44]
  })
  if (accounts.length !== bases.length + 1 || !bases.length) throw new Error('missing_testnet_mint')
  return bases.map((base, index): Pair => {
    function market(route: Market['route'], program: PublicKey, module: string, seed: string): Market {
      const address = PublicKey.findProgramAddressSync([
        Buffer.from('solswap'), Buffer.from(module), Buffer.from(seed), base.toBuffer(), quote.toBuffer(),
      ], program)[0]
      return { route, address, program, base, quote, baseDecimals: decimals[index + 1], quoteDecimals: decimals[0] }
    }
    return { batch: market('batch', batch, 'batch_auction', 'market'), dlmm: market('dlmm', dlmm, 'dlmm', 'pool_v1') }
  })
}

export class TestnetIndexer {
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly pending = new Map<string, Promise<Snapshot>>()
  private checking?: ReturnType<typeof verifyTestnet>
  private txQueue = Promise.resolve()

  constructor(private readonly connection: Connection, private readonly ttlMs: number) {}

  // A launch can start all market backfills and a health probe together.
  // Only share verification while it is in flight, even after a failure.
  verify() {
    return this.checking ??= verifyTestnet(this.connection).finally(() => { this.checking = undefined })
  }

  // All pairs share the public RPC's getTransaction quota. A JSON-RPC batch
  // can return a rate-limit error even with HTTP 200.
  private transactions(signatures: string[]) {
    const operation = this.txQueue.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await this.connection.getParsedTransactions(signatures, {
            commitment: FINAL, maxSupportedTransactionVersion: 0,
          })
        } catch (error) {
          if (attempt >= 4 || !/429|rate limit|too many requests/i.test(String(error))) throw error
          await delay(1500 * 2 ** attempt)
        }
      }
    })
    this.txQueue = operation.then(() => delay(2500), () => undefined)
    return operation
  }

  // Stream small RPC batches in signature order. The decoder can stop at a
  // creation instruction without fetching the rest of the window.
  private async *readTransactions(
    rows: ConfirmedSignatureInfo[], shared: SharedTransactions, route: Market['route'], checkpoint: boolean,
  ) {
    let i = 0
    while (i < rows.length) {
      const cached = shared.get(rows[i].signature)
      if (cached) {
        yield checkedTransaction(rows[i++], cached)
        continue
      }
      // When the saved head is in this page we can pack two misses across
      // intervening hits. During backfill a hit could be market creation.
      const start = i
      const missing = [rows[i++].signature]
      while (i < rows.length && missing.length < TX_BATCH) {
        const signature = rows[i].signature
        if (!shared.has(signature)) missing.push(signature)
        else if (!checkpoint) break
        i++
      }
      const data = await this.transactions(missing)
      if (!Array.isArray(data) || data.length !== missing.length) throw new Error('missing_finalized_transaction')
      const ordered = rows.slice(start, i).map(row => {
        const tx = shared.get(row.signature) ?? data.find(item => item?.transaction?.signatures?.[0] === row.signature)
        return checkedTransaction(row, tx)
      })
      if (route === 'batch') {
        for (const tx of ordered) {
          if (shared.size === REFRESH_PAGE_SIZE) break
          shared.set(tx.transaction.signatures[0], tx)
        }
      }
      yield* ordered
    }
  }

  // A finalized signature is a checkpoint. Stop only at that exact signature or
  // a verified creation instruction. An exhausted RPC archive can be incomplete.
  private async scan(market: Market, reads: RefreshReads, minContextSlot: number, previous?: History): Promise<History> {
    const { shared } = reads
    const swaps: RoutedTrade[] = []
    const seen = new Set<string>()
    let head: Checkpoint | undefined
    let before: string | undefined
    let lastSlot = Infinity
    if (previous?.complete) minContextSlot = Math.max(minContextSlot, previous.head?.slot ?? 0)
    for (;;) {
      // Most incremental reads find the checkpoint near the head. Fall back to
      // full pages if the market was busy, without assuming a short page is final.
      const limit = previous?.complete && !before ? REFRESH_PAGE_SIZE : PAGE_SIZE
      const page = await this.connection.getSignaturesForAddress(market.address, { before, limit, minContextSlot }, FINAL)
      if (!Array.isArray(page) || page.length > limit) throw new Error('invalid_finalized_page')
      if (!page.length) return { head, swaps, complete: false }
      let checkpoint = false
      const successful: ConfirmedSignatureInfo[] = []
      for (const row of page) {
        if (typeof row?.signature !== 'string' || !row.signature ||
            (row.confirmationStatus != null && row.confirmationStatus !== FINAL) ||
            (row.slot !== undefined && (!Number.isSafeInteger(row.slot) || row.slot <= 0 || row.slot > lastSlot)) ||
            (row.blockTime != null && (!Number.isSafeInteger(row.blockTime) || row.blockTime <= 0))) {
          throw new Error('invalid_finalized_signature')
        }
        lastSlot = row.slot ?? lastSlot
        const failed = row.err != null
        const cached = shared.get(row.signature)
        // Failed signatures and an already verified checkpoint have no
        // transaction in the shared cache. Check their metadata separately.
        if (market.route === 'dlmm') {
          const saved = reads.metadata.get(row.signature)
          if (saved) checkCheckpoint(row, saved)
          if (failed && cached) throw new Error('conflicting_market_checkpoint')
        } else if (failed && reads.metadata.size < REFRESH_PAGE_SIZE) {
          reads.metadata.set(row.signature, checkpointOf(row))
        }
        if (previous?.complete && row.signature === previous.head?.signature) {
          if (cached) checkedTransaction(row, cached)
          checkCheckpoint(row, previous.head)
          if (market.route === 'batch') reads.metadata.set(row.signature, previous.head)
          if (!head) return previous
          checkpoint = true
          break
        }
        head ??= checkpointOf(row)
        if (seen.has(row.signature)) throw new Error('repeated_market_signature')
        seen.add(row.signature)
        if (!failed) successful.push(row)
      }
      // Collect epoch accounts across multiple RPC batches without holding
      // a whole page of parsed transactions or delaying checks indefinitely.
      for (let i = 0; i < successful.length; i += DECODE_WINDOW) {
        const rows = successful.slice(i, i + DECODE_WINDOW)
        const transactions = this.readTransactions(rows, shared, market.route, checkpoint)
        const decoded = await decodeTrades(market, transactions, this.connection)
        for (const trade of decoded.swaps) {
          if (swaps.length && trade.slot > swaps[swaps.length - 1].slot) throw new Error('invalid_trade_order')
          swaps.push(Object.freeze({ ...trade, route: market.route }))
        }
        if (decoded.created) return { head, swaps, complete: true }
      }
      if (checkpoint && previous) {
        if (swaps.length && previous.swaps.length) {
          const boundary = swaps[swaps.length - 1].slot
          if (boundary < previous.swaps[0].slot) throw new Error('invalid_trade_order')
          // A provider can reorder equal-slot signatures across refreshes.
          // Never prepend a second copy of an already indexed execution.
          for (const trade of previous.swaps) {
            if (trade.slot !== boundary) break
            if (seen.has(trade.signature)) throw new Error('repeated_market_signature')
          }
        }
        return { head, swaps: swaps.length ? swaps.concat(previous.swaps) : previous.swaps, complete: true }
      }
      before = page[page.length - 1].signature
    }
  }

  private async refresh(pair: Pair, key: string, previous?: Snapshot): Promise<Snapshot> {
    const { latestSlot } = await this.verify()
    const scannedAtMs = Date.now()
    // A router may touch both addresses. Retain only a bounded prefix of
    // finalized transactions, and never carry it over to another refresh.
    const reads: RefreshReads = { shared: new Map(), metadata: new Map() }
    const batch = await this.scan(pair.batch, reads, latestSlot, previous?.batch)
    if (previous?.batch.complete && !batch.complete) throw new Error('lost_market_checkpoint')
    const dlmm = await this.scan(pair.dlmm, reads, latestSlot, previous?.dlmm)
    if (previous?.dlmm.complete && !dlmm.complete) throw new Error('lost_market_checkpoint')
    // Share the immutable timeline across readers and refreshes with no new trades.
    const trades = previous && previous.batch.swaps === batch.swaps && previous.dlmm.swaps === dlmm.swaps
      ? previous.result.trades
      : mergeTrades(batch.swaps, dlmm.swaps)
    const result = tradeHistory(pair, trades, scannedAtMs, batch.complete && dlmm.complete)
    const snapshot = { batch, dlmm, result, scannedAtMs }
    this.snapshots.set(key, snapshot)
    return snapshot
  }

  async history(pair: Pair) {
    const marketAddress = pair.batch.address.toBase58()
    let snapshot = this.snapshots.get(marketAddress)
    const now = Date.now()
    if (!snapshot || now < snapshot.scannedAtMs || now - snapshot.scannedAtMs >= this.ttlMs) {
      let request = this.pending.get(marketAddress)
      if (!request) {
        request = this.refresh(pair, marketAddress, snapshot).finally(() => this.pending.delete(marketAddress))
        this.pending.set(marketAddress, request)
      }
      try {
        snapshot = await request
      } catch (error) {
        // Never replace the head or advance syncedAt when a refresh was throttled.
        const age = snapshot ? Date.now() - snapshot.scannedAtMs : Infinity
        if (!snapshot?.batch.complete || !snapshot.dlmm.complete || age < 0 || age > MAX_STALE_MS
          || !/429|too many requests|rate limit|fetch failed|timed? ?out|ECONNRESET|50[234]/i.test(String(error))) throw error
        return { ...snapshot.result, stale: true }
      }
    }
    return snapshot.result
  }
}
