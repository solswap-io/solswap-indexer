import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicKey } from '@solana/web3.js'
import { IndexerService } from '../indexerService'
import { MAX_TOKEN_AMOUNT, tokenDigits, tokenUnitDelta } from '../solanaAmount'
import { isSolanaAddress } from '../solanaIdentity'
import type { Config } from '../config'
import { batchEpochPda, batchIntentPda, currentEpochForSlot, decodeEpochState, decodeIntent, decodeMarketConfig } from '../batchAuction'

const key = (n: number) => new PublicKey(Buffer.alloc(32, n))
const wallet = key(1), asset = key(2), quote = key(3), market = key(4), baseVault = key(5), quoteVault = key(6), program = key(7)
const spl = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const token2022 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
function config(overrides: Partial<Config> = {}): Config {
  return { host: '127.0.0.1', port: 0, rpcEndpoint: 'http://127.0.0.1:1', batchAuctionProgramId: program,
    dlmmProgramId: key(8), rfqProgramId: key(9), ssMint: quote, quoteUsdRate: 2, accountScanLimit: 10,
    marketScanLimit: 10, cacheTtlMs: 1000, corsAllowOrigin: '*', trustedProxyCidrs: [], httpBodyLimitBytes: 65536,
    rateLimitWindowMs: 60000, rateLimitMax: 100, rateLimitMaxKeys: 100, rateLimitGlobalWindowMs: 60000,
    rateLimitGlobalMax: 1000, rpcRetryAttempts: 3, rpcRetryBaseDelayMs: 0, rpcTimeoutMs: 15_000, ...overrides }
}
function service(rpc: Record<string, any>, overrides: Partial<Config> = {}) {
  const value = new IndexerService(config(overrides))
  // Value-only fixtures represent a node at the requested minimum slot.
  // Explicit contextual fixtures can report a different or malformed slot.
  const methods: Record<string, any> = { ...cluster, ...rpc }
  for (const method of ['getAccountInfo', 'getMultipleAccountsInfo', 'getBalance']) {
    if (!(method in rpc)) continue
    methods[method + 'AndContext'] ??= async (key: unknown, options: { minContextSlot?: number }) => ({
      context: { slot: options.minContextSlot ?? 100 }, value: await rpc[method](key, options),
    })
  }
  ;(value as any).connection = new Proxy(methods, { get(target, name) {
    if (name in target) return target[String(name)]
    throw new Error(`Unexpected RPC call: ${String(name)}`)
  } })
  return value
}
function balance(mint: PublicKey, amount: number, accountIndex: number, owner = wallet) {
  return { mint: mint.toBase58(), owner: owner.toBase58(), accountIndex,
    uiTokenAmount: { amount: String(amount * 100), decimals: 2, uiAmount: amount, uiAmountString: String(amount) } }
}
function transaction(signature: string, timestamp: number, assetDelta: number, quoteDelta: number, route = program): any {
  return { slot: timestamp, blockTime: timestamp, transaction: { signatures: [signature], message: {
    accountKeys: [{ pubkey: wallet }, baseVault, quoteVault], instructions: [{ programId: route }] } },
    meta: { err: null, fee: 5000, preBalances: [10000], postBalances: [5000], innerInstructions: [],
      preTokenBalances: [balance(asset, 100, 1), balance(quote, 100, 2)],
      postTokenBalances: [balance(asset, 100 + assetDelta, 1), balance(quote, 100 + quoteDelta, 2)] } }
}
function transactionsRpc(transactions: any[]) {
  return { getSignaturesForAddress: async () => transactions.map(t => ({ signature: t.transaction.signatures[0], slot: t.slot, blockTime: t.blockTime, err: t.meta.err })),
    getParsedTransactions: async () => transactions }
}
function marketBytes() {
  const data = Buffer.alloc(352)
  data[0] = 1
  for (const [offset, address] of [[2, asset], [34, quote], [66, baseVault], [98, quoteVault]] as const) address.toBuffer().copy(data, offset)
  data.writeBigUInt64LE(10n, 324); data.writeBigUInt64LE(100n, 332)
  return data
}
function intentBytes(side: number, cancelled = false, epoch = 3n) {
  const data = Buffer.alloc(164)
  data[0] = 1
  market.toBuffer().copy(data, 2)
  wallet.toBuffer().copy(data, 34)
  data.writeBigUInt64LE(epoch, 66); data[74] = side; data.writeBigUInt64LE(100n, 82)
  data.writeUInt16LE(25, 90); data.writeBigUInt64LE(90n, 92); data[108] = 1; data[109] = Number(cancelled)
  data.writeBigUInt64LE(2n, 124); data.writeBigUInt64LE(80n, 132); data.writeBigUInt64LE(160n, 140); data.writeBigUInt64LE(20n, 148)
  return data
}

function batchAccount(data: Buffer) {
  return { owner: program, executable: false, data }
}

const currentMarket = async () => ({ context: { slot: 130 }, value: batchAccount(marketBytes()) })

test('newest-first RPC swaps produce chronological cost basis and latest mark price', async () => {
  const buy = transaction('buy', 60, 10, -20)
  const sell = transaction('sell', 120, -4, 12, key(8))
  const ignored = transaction('unknown', 130, 0, 0, key(20))
  const failed = transaction('failed', 140, 100, -1); failed.meta.err = { failure: true }
  const value = service(transactionsRpc([failed, ignored, sell, buy]))
  const swaps = await value.getWalletSwaps(wallet.toBase58())
  assert.deepEqual(swaps.swaps.map(s => s.signature), ['failed', 'sell', 'buy'])
  assert.equal(swaps.swaps[1].route, 'dlmm')
  const result = await value.getSpotPositions(wallet.toBase58())
  assert.equal(result.total, 1)
  assert.deepEqual({ qty: result.positions[0].qty, average: result.positions[0].avgEntryQuote,
    realized: result.positions[0].realizedPnlQuote, mark: result.positions[0].lastPriceQuote,
    unrealized: result.positions[0].unrealizedPnlQuote }, { qty: 6, average: 2, realized: 4, mark: 3, unrealized: 6 })
  assert.equal(result.positions[0].realizedPnlUsd, 8)
  assert.deepEqual(result.positions[0].routeCounts, { batch: 1, dlmm: 1, rfq: 0 })
  assert.deepEqual((await value.getWalletSwaps(wallet.toBase58())).swaps.map(s => s.signature), ['failed', 'sell', 'buy'],
    'Position accounting must not reorder the cached newest-first history')
  assert.equal((await value.getWalletSwaps(wallet.toBase58(), 'absent-market')).total, 0)
})

test('equal timestamps use ascending slot for accounting while history order is preserved', async () => {
  const buy = transaction('buy-slot-60', 60, 10, -20)
  const sell = transaction('sell-slot-61', 60, -4, 12); sell.slot = 61
  const value = service(transactionsRpc([sell, buy]))
  const result = await value.getSpotPositions(wallet.toBase58())
  assert.equal(result.positions[0].qty, 6); assert.equal(result.positions[0].realizedPnlQuote, 4)
  assert.deepEqual((await value.getWalletSwaps(wallet.toBase58())).swaps.map(s => s.signature), ['sell-slot-61', 'buy-slot-60'])
})

test('wallet filters and positions share one retried scan without changing the full history', async () => {
  const tx = transaction('buy', 60, 10, -20)
  const rpc = transactionsRpc([tx])
  let attempts = 0, parses = 0
  const value = service({
    getSignaturesForAddress: async (_address: PublicKey, options: { minContextSlot: number }) => {
      assert.equal(options.minContextSlot, 100)
      if (++attempts === 1) throw Object.assign(new Error('busy'), { status: 429 })
      return rpc.getSignaturesForAddress()
    },
    getParsedTransactions: async () => { parses++; return [tx] },
  })
  const address = wallet.toBase58()
  const [missing, match, positions] = await Promise.all([
    value.getWalletSwaps(address, 'absent'),
    value.getWalletSwaps(address, `${asset}::${quote}`),
    value.getSpotPositions(address),
  ])
  assert.equal(missing.total, 0)
  assert.equal(match.total, 1)
  assert.equal(positions.positions[0].qty, 10)
  assert.deepEqual(await value.getWalletSwaps(address), match)
  assert.deepEqual([attempts, parses], [2, 1])
})

test('a matching wallet page is fetched once and released when the readers finish', async () => {
  const tx = transaction('first', 100, 2, -4)
  const rpc = transactionsRpc([tx])
  const pages: (string | undefined)[] = []
  let parses = 0
  const value = service({
    getSignaturesForAddress: (_wallet: PublicKey, { limit, before }: { limit: number; before?: string }) => {
      assert.equal(limit, 10)
      pages.push(before)
      return before ? [] : rpc.getSignaturesForAddress()
    },
    getParsedTransactions: async () => { parses++; return [tx] },
  }, { cacheTtlMs: 0 })
  const address = wallet.toBase58()
  const [history, swaps, older] = await Promise.all([
    value.getWalletTransactions(address, null, 10),
    value.getWalletSwaps(address),
    value.getWalletTransactions(address, 'first', 10),
  ])
  assert.equal(history.transactions[0].signature, swaps.swaps[0].signature)
  assert.equal(older.total, 0)
  assert.deepEqual(pages, [undefined, 'first'])
  assert.equal(parses, 1)
  await value.getWalletSwaps(address)
  assert.equal(pages.length, 3)
  assert.equal(parses, 2)
})

test('invalid signature pages fail before parsing and do not poison retries', async () => {
  const tx = transaction('next', 100, 2, -4)
  const [next] = await transactionsRpc([tx]).getSignaturesForAddress()
  let page = [next, { ...next, signature: 'extra' }]
  let parses = 0
  const value = service({
    getSignaturesForAddress: async () => page,
    getParsedTransactions: async () => { parses++; return [tx] },
  })
  const read = () => value.getWalletTransactions(wallet.toBase58(), 'cursor', 1)
  await assert.rejects(read(), /invalid_solana_signature_list/)
  page = [{ ...next, signature: 'cursor' }]
  await assert.rejects(read(), /invalid_solana_signature_list/)
  page = [{ ...next, blockTime: NaN }]
  await assert.rejects(read(), /invalid_solana_signature_list/)
  assert.equal(parses, 0)
  page = [next]
  tx.blockTime = Infinity
  await assert.rejects(read(), /inconsistent_solana_transaction/)
  tx.blockTime = 100
  assert.equal((await read()).nextBefore, 'next')
  assert.equal(parses, 2)
})

test('overlapping wallet, swap and market reads parse each signature once and join unordered results', async () => {
  const first = transaction('a', 100, 1, -2)
  const second = transaction('b', 90, 2, -4)
  const third = transaction('c', 80, 3, -6)
  const all = [first, second, third]
  const requests: string[] = []
  const value = service({
    getAccountInfo: async () => batchAccount(marketBytes()),
    getSignaturesForAddress: (address: PublicKey, { limit }: { limit: number }) =>
      transactionsRpc(address.equals(market) ? [second, third] : all.slice(0, limit)).getSignaturesForAddress(),
    getParsedTransactions: async (keys: string[]) => {
      requests.push(...keys)
      await new Promise(resolve => setImmediate(resolve))
      return all.filter(tx => keys.includes(tx.transaction.signatures[0])).reverse()
    },
  }, { cacheTtlMs: 0 })
  const address = wallet.toBase58()
  const [records, swaps, candles] = await Promise.all([
    value.getWalletTransactions(address, null, 2),
    value.getWalletSwaps(address),
    value.getMarketCandles(market.toBase58(), '1m', 10),
  ])
  assert.deepEqual(requests.sort(), ['a', 'b', 'c'])
  assert.deepEqual(records.transactions.map(row => [row.signature, row.slot]), [['a', 100], ['b', 90]])
  assert.deepEqual(swaps.swaps.map(row => row.signature), ['a', 'b', 'c'])
  assert.equal(candles.candles[0].volumeBase, 5)
  await value.getWalletTransactions(address, null, 1)
  assert.deepEqual(requests, ['a', 'b', 'c', 'a'], 'completed parsed transactions are released')
})

test('overlapping pages validate shared transactions against their own slots and release failed batches', async () => {
  const rows = [transaction('a', 100, 1, -2), transaction('b', 90, 2, -4)]
  const signatures = await transactionsRpc(rows).getSignaturesForAddress()
  let failed = true
  const requests: string[] = []
  const value = service({
    getSignaturesForAddress: (_wallet: PublicKey, { limit }: { limit: number }) =>
      limit === 1 ? [{ ...signatures[0], slot: 99 }] : signatures,
    getParsedTransactions: async (keys: string[]) => {
      requests.push(...keys)
      await new Promise(resolve => setImmediate(resolve))
      if (failed) throw new Error('unavailable')
      return rows.filter(tx => keys.includes(tx.transaction.signatures[0]))
    },
  })
  const read = (limit: number) => value.getWalletTransactions(wallet.toBase58(), null, limit)
  await Promise.all([assert.rejects(read(2), /getParsedTransactions_failed/), assert.rejects(read(1), /getParsedTransactions_failed/)])
  failed = false
  const [valid] = await Promise.all([read(2), assert.rejects(read(1), /inconsistent_solana_transaction/)])
  assert.equal(valid.total, 2)
  assert.deepEqual(requests, ['a', 'b', 'a', 'b'])
})

test('inconsistent transaction batches cannot replace a clean retry', async () => {
  const a = transaction('a', 100, 1, -2)
  const b = transaction('b', 90, 2, -4)
  let response = [a, b]
  let signatures = [a, a]
  let requests = 0
  const value = service({
    getSignaturesForAddress: () => transactionsRpc(signatures).getSignaturesForAddress(),
    getParsedTransactions: async () => { requests++; return response },
  })
  const read = () => value.getWalletSwaps(wallet.toBase58())
  await assert.rejects(read(), /invalid_solana_signature_list/)
  assert.equal(requests, 0)
  signatures = [a, b]
  response = [a]
  await assert.rejects(read(), /incomplete_solana_transactions/)
  response = [a, a]
  await assert.rejects(read(), /unexpected_solana_transaction/)
  response = [a, transaction('other', 90, 2, -4)]
  await assert.rejects(read(), /unexpected_solana_transaction/)
  response = [a, { ...b, slot: 91 }]
  await assert.rejects(read(), /inconsistent_solana_transaction/)
  response = [a, { ...b, blockTime: 91 }]
  await assert.rejects(read(), /inconsistent_solana_transaction/)
  response = [a, { ...b, meta: { ...b.meta, err: { failed: true } } }]
  await assert.rejects(read(), /inconsistent_solana_transaction/)
  response = [b, a]
  assert.deepEqual((await read()).swaps.map(row => row.signature), ['a', 'b'])
})

test('route priority spans nested programs and account keys can be parsed or encoded', async () => {
  const tx = transaction('routed', 100, 1, -2, key(9))
  tx.transaction.message.accountKeys = [wallet.toBase58(), { pubkey: baseVault.toBase58() }, { pubkey: quoteVault }]
  tx.meta.innerInstructions = [{ index: 0, instructions: [
    { programId: key(8) }, { programId: program.toBase58() }, { programId: key(8) }, { programId: spl },
  ] }]
  const value = service({ ...transactionsRpc([tx]), getAccountInfo: async () => batchAccount(marketBytes()) })
  const { transactions } = await value.getWalletTransactions(wallet.toBase58(), null, 1)
  assert.equal(transactions[0].solswapRoute, 'batch')
  assert.deepEqual(transactions[0].programIds, [program, key(8), key(9), spl].map(id => id.toBase58()).sort())
  assert.equal(transactions[0].nativeBalanceChangeLamports, '-5000')
  assert.equal((await value.getWalletSwaps(wallet.toBase58())).swaps[0].route, 'batch')
  assert.equal((await value.getMarketCandles(market.toBase58(), '1m', 1)).candles[0].close, 2)
})

test('wallet history and state reject imprecise native units without caching them', async () => {
  const tx = transaction('amounts', 100, 1, -2)
  const value = service({ ...transactionsRpc([tx]), getAccountInfo: async () =>
    ({ owner: program, lamports: tx.meta.fee, executable: false, data: Buffer.alloc(0) }) })
  const history = () => value.getWalletTransactions(wallet.toBase58(), null, 1)
  for (const invalid of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    tx.meta.fee = invalid
    await assert.rejects(history(), /invalid_solana_lamports/)
    await assert.rejects(value.getWalletState(wallet.toBase58()), /invalid_solana_lamports/)
    tx.meta.fee = 5000
    tx.meta.preBalances[0] = invalid
    await assert.rejects(history(), /invalid_solana_lamports/)
    tx.meta.preBalances[0] = 10000
  }
  assert.equal((await history()).transactions[0].nativeBalanceChangeLamports, '-5000')
  assert.equal((await value.getWalletState(wallet.toBase58())).lamports, '5000')
})

test('wallet and vault deltas preserve single-unit trades even when display amounts coincide', async () => {
  const tx = transaction('small', 60, 0, 0)
  const before = tx.meta.preTokenBalances[0].uiTokenAmount
  const after = tx.meta.postTokenBalances[0].uiTokenAmount
  before.amount = '18446744073709551615'
  after.amount = '18446744073709551614'
  tx.meta.postTokenBalances[1].uiTokenAmount.amount = '10002'
  const partial = transaction('partial', 70, -1, 4)
  partial.meta.preTokenBalances.shift()
  const value = service({ ...transactionsRpc([tx, partial]), getAccountInfo: async () => batchAccount(marketBytes()) })
  const { swaps } = await value.getWalletSwaps(wallet.toBase58())
  assert.equal(swaps.find(row => row.signature === 'small')?.priceQuote, 2)
  const { candles } = await value.getMarketCandles(market.toBase58(), '1m', 10)
  assert.equal(candles[0].volumeBase, 0.01)
  assert.equal(candles[0].close, 2)
  assert.equal(candles[0].tradeCount, 1)
})

test('malformed transaction amounts are not cached as zeroes or partial histories', async () => {
  const tx = transaction('buy', 60, 10, -20)
  const value = service({ ...transactionsRpc([tx]), getAccountInfo: async () => batchAccount(marketBytes()) })
  const amount = tx.meta.postTokenBalances[0].uiTokenAmount
  amount.amount = '18446744073709551616'
  await assert.rejects(value.getWalletTransactions(wallet.toBase58(), null, 1), /invalid_solana_token_amount/)
  amount.amount = '1junk'
  await assert.rejects(value.getWalletSwaps(wallet.toBase58()), /invalid_solana_token_amount/)
  amount.amount = '11000'
  amount.decimals = 8
  await assert.rejects(value.getWalletSwaps(wallet.toBase58()), /invalid_solana_mint_definition/)
  await assert.rejects(value.getMarketCandles(market.toBase58(), '1m', 1), /invalid_solana_mint_definition/)
  amount.decimals = 2
  assert.equal((await value.getWalletSwaps(wallet.toBase58())).swaps[0].qty, 10)
  assert.equal((await value.getMarketCandles(market.toBase58(), '1m', 1)).candles[0].volumeBase, 10)
})

test('candle limits, intervals and overview share a scan until its original expiry', async t => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  let reads = 0, scans = 0, parses = 0
  const txs = [transaction('latest', 120, -2, 8), transaction('earliest', 60, -1, 3)]
  const rpc = transactionsRpc(txs)
  const value = service({
    getAccountInfo: async (key: PublicKey) => {
      if (!key.equals(market)) return null
      reads++
      return batchAccount(marketBytes())
    },
    getSignaturesForAddress: async () => { scans++; return rpc.getSignaturesForAddress() },
    getParsedTransactions: async () => { parses++; return txs },
  })
  const address = market.toBase58()
  const [short, long, hourly] = await Promise.all([
    value.getMarketCandles(address, '1m', 1),
    value.getMarketCandles(address, '1m', 120),
    value.getMarketCandles(address, '1h', 48),
  ])
  assert.deepEqual(short.candles, long.candles.slice(-1))
  assert.deepEqual(long.candles.map(c => c.ts), [60, 120])
  assert.equal(hourly.candles[0].tradeCount, 2)
  now += 999
  const overview = await value.getMarketOverview(address)
  assert.equal(overview.currentPriceQuote, 4)
  assert.equal(overview.syncedAt, short.syncedAt)
  assert.deepEqual([reads, scans, parses], [1, 1, 1])
  now++
  txs.unshift(transaction('new', 180, -1, 5))
  assert.equal((await value.getMarketOverview(address)).currentPriceQuote, 5)
  assert.deepEqual([reads, scans, parses], [2, 2, 2])
})

test('market and epoch identity checks reject unexpected accounts and permit a clean retry', async () => {
  let validMarket = false, scans = 0
  const epoch = Buffer.alloc(98)
  epoch[0] = 1
  const value = service({
    getAccountInfo: async (key: PublicKey) => key.equals(market)
      ? { ...batchAccount(marketBytes()), owner: validMarket ? program : spl }
      : batchAccount(epoch),
    getSignaturesForAddress: async () => { scans++; return [] },
    getSlot: async () => 130,
  })
  const address = market.toBase58()
  await assert.rejects(value.getMarketOverview(address), /invalid_batch_account/)
  assert.equal(scans, 0)
  validMarket = true
  await assert.rejects(value.getMarketOverview(address), /invalid_batch_account/)
  market.toBuffer().copy(epoch, 2)
  await assert.rejects(value.getMarketOverview(address), /invalid_batch_epoch/)
  epoch.writeBigUInt64LE(3n, 34)
  assert.equal((await value.getMarketOverview(address)).currentEpoch, '3')
  assert.equal(scans, 1)
})

test('candles open at the earliest trade and close at the latest despite RPC order', async () => {
  const latest = transaction('latest', 120, -2, 8)
  const earliest = transaction('earliest', 60, -1, 3)
  const failed = transaction('failed', 100, -10, 100); failed.meta.err = { failure: true }
  const undated = transaction('undated', 30, -10, 100); undated.blockTime = null
  const epoch = Buffer.alloc(98); epoch.writeBigUInt64LE(3n, 34); epoch[42] = 1
  epoch[0] = 1
  market.toBuffer().copy(epoch, 2)
  epoch.writeBigUInt64LE(5n, 58); epoch.writeBigUInt64LE(77n, 66); epoch.writeBigUInt64LE(10n, 74); epoch.writeBigUInt64LE(30n, 82); epoch.writeBigUInt64LE(8n, 90)
  const zero = transaction('zero', 0, -1, 1)
  const value = service({ ...transactionsRpc([latest, failed, earliest, undated, zero]),
    getParsedTransactions: async (signatures: string[]) => {
      assert.deepEqual(signatures, ['latest', 'earliest', 'undated', 'zero'])
      return [latest, earliest, undated, zero]
    },
    getAccountInfo: async (address: PublicKey) => batchAccount(address.equals(market) ? marketBytes() : epoch), getSlot: async () => 130 })
  const result = await value.getMarketCandles(market.toBase58(), '1h', 10)
  assert.equal(result.candles.length, 1)
  assert.deepEqual(result.candles[0], { ts: 0, open: 3, high: 4, low: 3, close: 4, volumeBase: 3, volumeQuote: 11, volumeUsd: 22, tradeCount: 2 })
  const overview = await value.getMarketOverview(market.toBase58())
  assert.equal(overview.currentPriceQuote, 5); assert.equal(overview.currentPriceUsd, 10)
  assert.equal(overview.currentEpoch, '3'); assert.equal(overview.demandSkewPct, 75)
  assert.equal(overview.totalTokenCleared, '8'); assert.ok(Math.abs(overview.sessionChangePct! - 100 / 3) < 1e-10)
})

const cluster = {
  getGenesisHash: async () => '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  getSlot: async () => 100,
}
function tokenRow(programId: PublicKey, address = programId.equals(spl) ? key(30) : key(31)) {
  return { pubkey: address, account: { owner: programId, executable: false, data: { parsed: { type: 'account', info: {
    mint: (programId.equals(spl) ? asset : quote).toBase58(), owner: wallet.toBase58(),
    tokenAmount: { amount: '18446744073709551615', decimals: 9 }, state: 'initialized',
    isNative: false, delegatedAmount: { amount: '50' }, rentExemptReserve: '20',
  } } } } }
}

test('balances retain integer precision, format decimals and merge both token programs', async () => {
  let requests = 0
  const value = service({ ...cluster, getBalance: async () => { requests++; return 1234567890 },
    getParsedTokenAccountsByOwner: async (_owner: PublicKey, { programId }: { programId: PublicKey }) =>
      ({ context: { slot: 100 }, value: [tokenRow(programId)] }) })
  const [a, b] = await Promise.all([value.getWalletBalances(wallet.toBase58()), value.getWalletBalances(wallet.toBase58())])
  assert.equal(requests, 1); assert.equal(a, b); assert.equal(a.total, 3)
  assert.equal(a.native.uiAmountString, '1.23456789')
  assert.equal(a.tokens[0].uiAmountString, '18446744073.709551615')
  assert.deepEqual(a.tokens.map(t => t.program).sort(), ['spl-token', 'token-2022'])
  assert.equal(a.tokens[0].delegatedAmount, '50'); assert.equal(a.tokens[0].rentExemptReserve, '20')
  assert.equal((await value.getWalletAssets(wallet.toBase58())).assets.length, 3)
})

test('metadata normalizes token extensions, rejects malformed fees, and deduplicates batch lookups', async () => {
  let requests = 0
  const value = service({ getParsedAccountInfo: async () => { requests++; return { context: { slot: 100 }, value: { owner: token2022, data: { parsed: { info: {
    decimals: 2, supply: '12345', mintAuthority: 'mint-authority', freezeAuthority: null, isInitialized: true,
    extensions: [null, { extension: 'transferFeeConfig', state: { transferFeeConfigAuthority: 'fee-authority', withdrawWithheldAuthority: '', withheldAmount: '001',
      olderTransferFee: { epoch: 1, maximumFee: '5', transferFeeBasisPoints: '25' }, newerTransferFee: { epoch: -1, maximumFee: '2.5', transferFeeBasisPoints: '9007199254740992' } } },
      { extension: 'transferHook', state: { authority: 'hook-authority', programId: program.toBase58() } }] } } } } } } })
  const result = await value.getTokenMetadataBatch([asset.toBase58(), asset.toBase58()])
  assert.equal(requests, 1); assert.equal(result.total, 1)
  const token = result.tokens[0]
  assert.equal(token.program, 'token-2022'); assert.equal(token.uiSupplyString, '123.45')
  assert.deepEqual(token.extensions, ['transferFeeConfig', 'transferHook'])
  assert.deepEqual(token.transferFeeConfig?.olderTransferFee, { epoch: '1', maximumFee: '5', transferFeeBasisPoints: 25 })
  assert.deepEqual(token.transferFeeConfig?.newerTransferFee, { epoch: null, maximumFee: null, transferFeeBasisPoints: null })
  assert.equal(token.transferFeeConfig?.withheldAmount, null)
  assert.equal(token.transferHook?.extraAccountMetasAddress, PublicKey.findProgramAddressSync([Buffer.from('extra-account-metas'), asset.toBuffer()], program)[0].toBase58())
})

test('a metadata page batches only misses and shares results with concurrent single reads', async () => {
  const pages: string[][] = []
  const value = service({
    getMultipleParsedAccounts: async (mints: PublicKey[]) => {
      pages.push(mints.map(mint => mint.toBase58()))
      return { context: { slot: 100 }, value: mints.map(mint => mint.equals(quote) ? null : {
        owner: spl, data: { parsed: { info: { decimals: 0, supply: String(mint.toBuffer()[0]) } } },
      }) }
    },
  }, { cacheTtlMs: 60_000 })
  const addresses = Array.from({ length: 100 }, (_, i) => key(i + 1).toBase58())
  const [page, single] = await Promise.all([
    value.getTokenMetadataBatch(addresses),
    value.getTokenMetadata(asset.toBase58()),
  ])
  assert.deepEqual(pages, [addresses])
  assert.equal(page.tokens[2].exists, false)
  assert.equal(page.tokens[99].supply, '100')
  assert.equal(single, page.tokens[1])
  const more = [key(102).toBase58(), addresses[1], key(101).toBase58(), addresses[1]]
  const next = await value.getTokenMetadataBatch(more)
  assert.deepEqual(pages[1], [more[0], more[2]])
  assert.deepEqual(next.tokens.map(t => t.supply), ['102', '2', '101'])
  await value.getTokenMetadataBatch(more)
  assert.equal(pages.length, 2)
})

test('short metadata batches and invalid mint amounts are rejected and can be retried', async () => {
  let reads = 0
  const value = service({
    getMultipleParsedAccounts: async () => ({ context: { slot: 100 }, value: ++reads === 1 ? [null] : [null, null] }),
    getParsedAccountInfo: async () => ({ context: { slot: 100 }, value: { owner: spl, data: { parsed: { info: { supply: '1', decimals: 256 } } } } }),
  })
  const addresses = [asset.toBase58(), quote.toBase58()]
  await assert.rejects(value.getTokenMetadataBatch(addresses), /incomplete_mint_accounts/)
  await assert.rejects(value.getTokenMetadata(addresses[0]), /invalid_solana_token_amount/)
  assert.equal((await value.getTokenMetadataBatch(addresses)).total, 2)
  assert.equal(reads, 2)
})

test('wallet history joins missing transactions and reports exact raw token changes', async () => {
  const tx = transaction('known', 200, -4, 12)
  const value = service({ getSignaturesForAddress: async (_wallet: any, request: any) => {
    assert.equal(request.limit, 2); assert.equal(request.before, 'cursor')
    return [{ signature: 'known', slot: 200, blockTime: 200, err: null }, { signature: 'missing', slot: 199, blockTime: null, err: { failed: true } }]
  }, getParsedTransactions: async () => [tx, null] })
  const result = await value.getWalletTransactions(wallet.toBase58(), 'cursor', 2)
  assert.equal(result.nextBefore, 'missing'); assert.equal(result.total, 2)
  assert.equal(result.transactions[0].feeLamports, '5000'); assert.equal(result.transactions[0].nativeBalanceChangeLamports, '-5000')
  const assetChange = result.transactions[0].tokenBalanceChanges.find(b => b.mint === asset.toBase58())!
  assert.equal(assetChange.amountDelta, '-400'); assert.equal(assetChange.uiAmountDeltaString, '-4')
  assert.equal(result.transactions[1].status, 'failed'); assert.equal(result.transactions[1].feeLamports, null)
})

test('pending intents inspect adjacent epochs and omit cancelled or already claimed intents', async () => {
  const value = service({ getAccountInfoAndContext: currentMarket,
    getMultipleAccountsInfo: async (addresses: PublicKey[], options: { minContextSlot: number }) => {
      assert.equal(options.minContextSlot, 130)
      assert.deepEqual(addresses.map(a => a.toBase58()), [2n, 3n, 4n].map(e => batchIntentPda(program, market, wallet, e).toBase58()))
      return [intentBytes(0, false, 2n), intentBytes(1, true, 3n), intentBytes(1, false, 4n)].map(batchAccount)
    } })
  assert.equal((await value.getClusterHealth()).latestSlot, 100, 'prime the cache with an older epoch')
  const result = await value.getPendingIntents(wallet.toBase58(), market.toBase58())
  assert.deepEqual(result.intents.map(i => [i.epoch, i.side]), [['4', 'buy'], ['2', 'sell']])
  assert.equal(result.intents[0].amountIn, '100'); assert.equal(result.intents[0].priceQuote, 2)
  assert.equal(result.intents[0].filledIn, '80'); assert.equal(result.intents[0].refundIn, '20')
  assert.equal((await value.getPendingIntents(wallet.toBase58())).intents.length, 0)
})

test('pending intents must match the requested wallet, epoch and side', async () => {
  const data = intentBytes(0, false, 2n)
  const value = service({
    getAccountInfoAndContext: currentMarket,
    getMultipleAccountsInfo: async () => [null, batchAccount(data), null],
  })
  const read = () => value.getPendingIntents(wallet.toBase58(), market.toBase58())
  await assert.rejects(read(), /invalid_batch_intent/)
  data.writeBigUInt64LE(3n, 66)
  asset.toBuffer().copy(data, 34)
  await assert.rejects(read(), /invalid_batch_intent/)
  wallet.toBuffer().copy(data, 34)
  data[74] = 2
  await assert.rejects(read(), /invalid_batch_intent/)
  data[74] = 1
  assert.equal((await read()).intents[0].side, 'buy')
})

test('a disabled cache still shares in-flight work but retains no completed reads', async () => {
  let reads = 0
  const value = service({ getParsedAccountInfo: async () => { reads++; return { context: { slot: 100 }, value: null } } }, { cacheTtlMs: 0 })
  const read = () => value.getTokenMetadata(asset.toBase58())
  await Promise.all([read(), read()])
  assert.equal(reads, 1)
  await read()
  assert.equal(reads, 2)
  assert.equal((value as any).cache.size, 0)
})

test('the cache evicts least recently used results at capacity', async () => {
  let reads = 0
  const value = service({ getParsedAccountInfo: async () => { reads++; return { context: { slot: 100 }, value: null } } }, { cacheTtlMs: 60_000 })
  const read = (index: number) => value.getTokenMetadata(new PublicKey(index).toBase58())
  for (let i = 0; i < 512; i++) await read(i)
  await read(0)
  await read(512)
  await read(0)
  assert.equal(reads, 513)
  await read(1)
  assert.equal(reads, 514)
  assert.equal((value as any).cache.size, 512)
})

test('missing accounts produce empty responses and successful wallet state preserves data metadata', async () => {
  const absent = service({ getAccountInfo: async () => null, getParsedAccountInfo: async () => ({ context: { slot: 100 }, value: null }),
    getAccountInfoAndContext: async () => ({ context: { slot: 100 }, value: null }) })
  assert.equal((await absent.getWalletState(wallet.toBase58())).exists, false)
  assert.equal((await absent.getTokenMetadata(asset.toBase58())).exists, false)
  assert.equal((await absent.getPendingIntents(wallet.toBase58(), market.toBase58())).intents.length, 0)
  assert.equal((await absent.getMarketCandles(market.toBase58(), '1m', 2)).candles.length, 0)
  assert.equal((await absent.getMarketOverview(market.toBase58())).currentPriceQuote, null)
  const existing = service({ getAccountInfo: async () => ({ owner: program, lamports: 50, executable: true, rentEpoch: 10, data: Buffer.alloc(3) }) })
  const state = await existing.getWalletState(wallet.toBase58())
  assert.equal(state.lamports, '50'); assert.equal(state.owner, program.toBase58()); assert.equal(state.dataLength, 3); assert.equal(state.rentEpoch, '10')
})

test('transient RPC failures retry and a failed result is never cached', async () => {
  let attempts = 0
  const value = service({ getAccountInfo: async () => { if (++attempts < 3) throw Object.assign(new Error('busy'), { status: 503 }); return null } })
  assert.equal((await value.getWalletState(wallet.toBase58())).exists, false); assert.equal(attempts, 3)
  let failures = 0
  const denied = service({ getAccountInfo: async () => { failures++; throw Object.assign(new Error('permission'), { status: 403 }) } })
  for (let i = 0; i < 2; i++) await assert.rejects(denied.getWalletState(wallet.toBase58()), /getAccountInfo_failed/)
  assert.equal(failures, 2, 'Non-retryable errors fail immediately and do not enter the cache')
})

test('batch binary decoding enforces lengths, little-endian fields and deterministic PDA epoch separation', () => {
  assert.throws(() => decodeMarketConfig(Buffer.alloc(347)), /invalid_market_config/)
  assert.throws(() => decodeEpochState(Buffer.alloc(97)), /invalid_epoch_state/)
  assert.throws(() => decodeIntent(Buffer.alloc(163)), /invalid_intent/)
  assert.equal(decodeMarketConfig(marketBytes()).mintToken.toBase58(), asset.toBase58())
  assert.equal(decodeIntent(intentBytes(0)).maxDeviationBps, 25)
  assert.equal(currentEpochForSlot(130n, 100n, 10n), 3n)
  assert.equal(currentEpochForSlot(90n, 100n, 10n), 0n)
  assert.equal(currentEpochForSlot(130n, 100n, 0n), 0n)
  assert.notEqual(batchEpochPda(program, market, 2n).toBase58(), batchEpochPda(program, market, 3n).toBase58())
})


test('wallet reads verify the cluster before sending the public address', async () => {
  let requests = 0
  const value = service({ ...cluster, getGenesisHash: async () => 'wrong',
    getAccountInfoAndContext: async (key: PublicKey) => {
      if (key.equals(wallet)) requests++
      return currentMarket()
    },
    getMultipleAccountsInfo: async () => { requests++; return [] },
    getSignaturesForAddress: async () => { requests++; return [] },
    getBalance: async () => { requests++; return 1 },
    getParsedTokenAccountsByOwner: async () => { requests++; return { value: [] } } })
  await assert.rejects(value.getWalletBalances(wallet.toBase58()), /unexpected_solana_genesis_hash/)
  await assert.rejects(value.getWalletState(wallet.toBase58()), /unexpected_solana_genesis_hash/)
  await assert.rejects(value.getWalletTransactions(wallet.toBase58(), null, 1), /unexpected_solana_genesis_hash/)
  await assert.rejects(value.getWalletSwaps(wallet.toBase58()), /unexpected_solana_genesis_hash/)
  await assert.rejects(value.getPendingIntents(wallet.toBase58(), market.toBase58()), /unexpected_solana_genesis_hash/)
  assert.equal(requests, 0)
})

for (const fault of [
  'old empty', 'far future', 'missing slot', 'parsed type', 'owner missing', 'foreign', 'wrong program',
  'executable', 'wrong mint', 'not a key', 'no amount', 'unsafe SOL', 'leading zero', 'overflow', 'negative',
  'sparse', 'delegated amount', 'reserve overflow', 'missing decimals', 'decimals too large', 'mint program collision', 'mint decimals conflict',
  'duplicate account', 'duplicate between programs', 'invalid state', 'wrong wrapped mint', 'bad native flag',
]) {
  test('wallet rejects a partial inventory and does not cache it: ' + fault, async () => {
    let broken = true
    const value = service({ ...cluster,
      getBalance: async () => broken && fault === 'unsafe SOL' ? Number.MAX_SAFE_INTEGER + 1 : 5,
      getParsedTokenAccountsByOwner: async (_owner: PublicKey, { programId }: { programId: PublicKey }) => {
        const row = tokenRow(programId)
        const reply: any = { context: { slot: 101 }, value: [row] }
        if (!broken || programId.equals(spl)) return reply
        const info: any = row.account.data.parsed.info
        switch (fault) {
          case 'old empty': return { context: { slot: 99 }, value: [] }
          case 'far future': reply.context.slot = 9999; break
          case 'missing slot': delete reply.context; break
          case 'parsed type': row.account.data.parsed.type = 'mint'; break
          case 'owner missing': delete info.owner; break
          case 'foreign': info.owner = asset.toBase58(); break
          case 'wrong program': row.account.owner = spl; break
          case 'executable': row.account.executable = true; break
          case 'wrong mint': info.mint = 'not-a-mint'; break
          case 'not a key': info.mint = 'z'.repeat(44); break
          case 'no amount': delete info.tokenAmount.amount; break
          case 'leading zero': info.tokenAmount.amount = '01'; break
          case 'overflow': info.tokenAmount.amount = '18446744073709551616'; break
          case 'negative': info.tokenAmount.amount = '-1'; break
          case 'sparse': reply.value = new Array(1); break
          case 'delegated amount': info.delegatedAmount.amount = '-1'; break
          case 'reserve overflow': info.rentExemptReserve = '18446744073709551616'; break
          case 'missing decimals': delete info.tokenAmount.decimals; break
          case 'decimals too large': info.tokenAmount.decimals = 256; break
          case 'mint program collision': info.mint = asset.toBase58(); break
          case 'mint decimals conflict': info.tokenAmount.decimals = 8; reply.value.push(tokenRow(programId, key(32))); break
          case 'duplicate account': reply.value.push(row); break
          case 'duplicate between programs': row.pubkey = key(30); break
          case 'invalid state': info.state = 'uninitialized'; break
          case 'wrong wrapped mint': info.isNative = true; break
          case 'bad native flag': info.isNative = 'false'; break
        }
        return reply
      } })
    await assert.rejects(value.getWalletBalances(wallet.toBase58()), /invalid_solana_/)
    broken = false
    const valid = await value.getWalletBalances(wallet.toBase58())
    assert.equal(valid.total, 3)
  })
}

test('wallet keeps separate accounts for a mint, including a frozen account and each native mint', async () => {
  const value = service({ ...cluster, getBalance: async () => 0,
    getParsedTokenAccountsByOwner: async (_owner: PublicKey, { programId }: { programId: PublicKey }) => {
      const first = tokenRow(programId)
      const second = tokenRow(programId, key(programId.equals(spl) ? 32 : 33))
      second.account.data.parsed.info.state = 'frozen'
      const wrapped = tokenRow(programId, key(programId.equals(spl) ? 34 : 35))
      const info = wrapped.account.data.parsed.info
      info.mint = programId.equals(spl) ? 'So11111111111111111111111111111111111111112' : '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP'
      info.isNative = true
      return { context: { slot: 102 }, value: [first, second, wrapped] }
    } })
  const balances = await value.getWalletBalances(wallet.toBase58())
  assert.equal(balances.tokens.length, 6)
  assert.equal(balances.tokens.filter(t => t.isNative).length, 2)
  assert.equal(balances.tokens.filter(t => t.state === 'frozen').length, 2)
})

test('batch accounts decode exactly as the Solana program lays them out', () => {
  // The values the program itself reads from these bytes, taken from
  // tests/fixtures/client_abi.json in the solswap repository.
  const pattern = (length: number) => Uint8Array.from({ length }, (_, i) => (i % 251) + 1)
  const market = decodeMarketConfig(pattern(352))
  assert.equal(market.mintToken.toBase58(), 'Cmn8RVNLZAtyq51B31RXDrrS24DYphEftzDCX4FzPLM')
  assert.equal(market.mintXor.toBase58(), '3NBEi4PhG6g9Sj5F8bSpqEZGF6nf6rfUYxKD4gVRu3ey')
  assert.equal(market.vaultToken.toBase58(), '5XahHhJ2BeBPud5V69tE9FFg4BX6etdiS1eCvqvbohyb')
  assert.equal(market.vaultXor.toBase58(), '7gz9sLCM7BgeNX5j3iKdTFx5sGFYCvbxK4yCo1MmiNJD')
  assert.equal(market.auctionDurationSlots, 5859270312931904330n)
  assert.equal(market.scheduleStartSlot, 6437991695636517714n)

  assert.deepEqual(decodeEpochState(pattern(98)), {
    epoch: 3038003572246914083n,
    cleared: true,
    priceQ64_64: 88067850102460183031528354763079234611n,
    totalTokenSupply: 5931610485769981003n,
    totalTokenDemand: 6510331868474594387n,
    totalTokenCleared: 7089053251179207771n,
  })

  assert.deepEqual(decodeIntent(pattern(164)), {
    epoch: 5352889103065367619n,
    side: 75,
    amountIn: 6510331868474594387n,
    maxDeviationBps: 23643,
    minOut: 7233733596855361117n,
    cleared: true,
    cancelled: true,
    claimed: true,
    priceQ64_64: 176140933305526608869107664921889830517n,
    filledIn: 10127340510378428037n,
    amountOut: 10706061893083041421n,
    refundIn: 11284783275787654805n,
    feeXor: 11863504658492268189n,
  })
})

test('concurrent metadata callers share bounded pages and retain their own order', async () => {
  const sizes: number[] = []
  const value = service({
    getMultipleParsedAccounts: async (keys: PublicKey[]) => {
      sizes.push(keys.length)
      return { context: { slot: 100 }, value: keys.map(k => ({ owner: spl, executable: false,
        data: { parsed: { info: { supply: String(k.toBuffer()[0]), decimals: 0 } } } })) }
    },
  }, { cacheTtlMs: 60_000 })
  const mints = Array.from({ length: 105 }, (_, i) => key(i + 1).toBase58())
  const singles = mints.slice(0, 99).map(mint => value.getTokenMetadata(mint))
  const page = value.getTokenMetadataBatch([mints[101], mints[0], mints[99], mints[101]])
  const rest = mints.slice(100).map(mint => value.getTokenMetadata(mint))
  const tokens = await Promise.all([...singles, ...rest])
  assert.deepEqual(sizes, [100, 5])
  assert.deepEqual((await page).tokens.map(t => t.supply), ['102', '1', '100'])
  assert.equal((await page).tokens[1], tokens[0])
  assert.equal(tokens.at(-1)?.supply, '105')
})

test('missing RPC rows cannot be cached as absent mints by another caller', async () => {
  let attempts = 0
  const value = service({
    getMultipleParsedAccounts: async () => {
      attempts++
      const rows = [null, null]
      if (attempts === 1) delete rows[1]
      return { context: { slot: 100 }, value: rows }
    },
  })
  const read = () => [asset, quote].map(k => value.getTokenMetadata(k.toBase58()))
  await Promise.all(read().map(call => assert.rejects(call, /incomplete_mint_accounts/)))
  assert.deepEqual((await Promise.all(read())).map(t => t.exists), [false, false])
  assert.equal(attempts, 2)
})

test('metadata rejects executable accounts and incomplete single responses, then retries', async () => {
  let response: unknown = {}
  const value = service({ getParsedAccountInfo: async () => response })
  const read = () => value.getTokenMetadata(asset.toBase58())
  await assert.rejects(read(), /incomplete_mint_accounts/)
  response = { context: { slot: 100 }, value: { executable: true, owner: spl, data: Buffer.alloc(0) } }
  await assert.rejects(read(), /invalid_solana_mint_account/)
  response = { context: { slot: 100 }, value: null }
  assert.equal((await read()).exists, false)
})

test('wallet intent windows share reads without splitting epochs or persisting the market slot', async () => {
  let slot = 130, markets = 0
  const sizes: number[] = []
  const callers = Array.from({ length: 35 }, (_, i) => key(i + 1))
  const owners = new Map(callers.map(w => [batchIntentPda(program, market, w, 3n).toBase58(), w]))
  owners.set(batchIntentPda(program, market, wallet, 4n).toBase58(), wallet)
  const value = service({
    getAccountInfoAndContext: async () => {
      markets++
      return { context: { slot }, value: batchAccount(marketBytes()) }
    },
    getMultipleAccountsInfo: async (keys: PublicKey[], options: { minContextSlot: number }) => {
      assert.equal(options.minContextSlot, slot)
      sizes.push(keys.length)
      return keys.map((_, i) => {
        if (i % 3 !== 1) return null
        const data = intentBytes(0, false, BigInt((slot - 100) / 10))
        const owner = owners.get(keys[i].toBase58())
        assert.ok(owner)
        owner.toBuffer().copy(data, 34)
        return batchAccount(data)
      })
    },
  }, { cacheTtlMs: 0 })
  const read = (w: PublicKey) => value.getPendingIntents(w.toBase58(), market.toBase58())
  const responses = await Promise.all(callers.map(read))
  assert.equal(markets, 1)
  assert.deepEqual(sizes, [99, 6])
  assert.deepEqual(responses.map(r => r.intents[0].wallet), callers.map(w => w.toBase58()))
  slot = 140
  assert.equal((await read(wallet)).intents[0].epoch, '4')
  assert.equal(markets, 2)
})

test('intent reads isolate different minimum slots and reject sparse replies before caching', async () => {
  const slots: number[] = []
  let release!: () => void
  const value = service({
    getAccountInfoAndContext: async (m: PublicKey) => {
      // Two configuration snapshots with different slots arrive together.
      if (m.equals(market)) await new Promise<void>(resolve => { release = resolve })
      else release()
      return { context: { slot: m.equals(market) ? 130 : 100 }, value: batchAccount(marketBytes()) }
    },
    getMultipleAccountsInfo: async (keys: PublicKey[], options: { minContextSlot: number }) => {
      slots.push(options.minContextSlot)
      assert.equal(keys.length, options.minContextSlot === 130 ? 3 : 2)
      return slots.length <= 2 ? new Array(keys.length) : keys.map(() => null)
    },
  })
  const read = async (fail: boolean) => {
    const first = value.getPendingIntents(wallet.toBase58(), market.toBase58())
    await new Promise(resolve => setImmediate(resolve))
    const second = value.getPendingIntents(wallet.toBase58(), asset.toBase58())
    await Promise.all([first, second].map(task => fail ? assert.rejects(task, /incomplete_batch_intents/) : task))
  }
  await read(true)
  await read(false)
  assert.deepEqual(slots.sort(), [100, 100, 130, 130])
})

test('positions expire with the original swaps and return independent nested values', async t => {
  let now = 10000
  t.mock.method(Date, 'now', () => now)
  const rows = [transaction('first', 60, 10, -20)]
  const value = service(transactionsRpc(rows))
  const read = () => value.getSpotPositions(wallet.toBase58())
  await value.getWalletSwaps(wallet.toBase58())
  now += 999
  const first = await read()
  first.positions[0].routeCounts.batch = 42
  first.positions[0].qty = 0
  rows.unshift(transaction('next', 120, -2, 5))
  const cached = await read()
  assert.equal(cached.positions[0].routeCounts.batch, 1)
  assert.equal(cached.positions[0].qty, 10)
  now++
  assert.equal((await read()).positions[0].qty, 8)
})

test('a repeated wallet token balance index never inflates an inferred swap', async () => {
  const tx = transaction('buy', 60, 10, -20)
  const value = service(transactionsRpc([tx]))
  const read = () => value.getWalletSwaps(wallet.toBase58())
  tx.meta.postTokenBalances.push(tx.meta.postTokenBalances[0])
  await assert.rejects(read(), /invalid_solana_token_balance_index/)
  tx.meta.postTokenBalances[2] = { ...tx.meta.postTokenBalances[0], owner: key(10).toBase58() }
  await assert.rejects(read(), /invalid_solana_token_balance_index/)
  tx.meta.postTokenBalances.pop()
  assert.equal((await read()).swaps[0].qty, 10)
})

test('a failed signature cannot become a successful swap when details are missing', async () => {
  const tx = transaction('failed', 10, 1, -2)
  tx.meta = null
  const value = service({
    getSignaturesForAddress: async () => [{ signature: 'failed', slot: 10, err: 'failure' }],
    getParsedTransactions: async () => [tx],
  })
  assert.equal((await value.getWalletSwaps(wallet.toBase58())).swaps[0].status, 'failed')
})

test('failed-only candle pages still reject repeated signatures without loading any transactions', async () => {
  const row = { signature: 'failed', slot: 15, err: 'failure' }
  let rows = [row, row]
  const value = service({
    getAccountInfo: async () => batchAccount(marketBytes()),
    getSignaturesForAddress: async () => rows,
  })
  const read = () => value.getMarketCandles(market.toBase58(), '1h', 10)
  await assert.rejects(read(), /invalid_solana_signature_list/)
  rows = [row]
  assert.deepEqual((await read()).candles, [])
})

test('auction decoders preserve unaligned full-width prices and reject wrapping epoch seeds', () => {
  const raw = new Uint8Array(189).fill(255)
  const data = raw.subarray(5, 169)
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  view.setBigUint64(116, 17n, true)
  assert.equal(decodeIntent(data).priceQ64_64, ((1n << 64n) - 1n) << 64n | 17n)
  assert.equal(decodeEpochState(data).priceQ64_64, (1n << 128n) - 1n)
  for (const epoch of [-1n, 1n << 64n]) {
    assert.throws(() => batchIntentPda(program, market, wallet, epoch), /invalid_batch_epoch/)
    assert.throws(() => batchEpochPda(program, market, epoch), /invalid_batch_epoch/)
  }
})

test('candle scans ignore other accounts of the same mint and reject duplicate vault balances', async () => {
  const tx = transaction('clear', 60, 1, -3)
  const value = service({ ...transactionsRpc([tx]), getAccountInfo: async () => batchAccount(marketBytes()) })
  const read = () => value.getMarketCandles(market.toBase58(), '1m', 10)
  tx.meta.preTokenBalances.unshift(balance(asset, 30, 0))
  tx.meta.postTokenBalances.push(balance(quote, 500, 2))
  await assert.rejects(read(), /duplicate_solana_vault_balance/)
  tx.meta.postTokenBalances.pop()
  tx.meta.preTokenBalances.push(balance(asset, 50, 1))
  await assert.rejects(read(), /duplicate_solana_vault_balance/)
  tx.meta.preTokenBalances.pop()
  const { candles } = await read()
  assert.equal(candles[0].volumeBase, 1)
  assert.equal(candles[0].volumeQuote, 3)
})

test('invalid market slots never select an epoch and can be retried against the same scan', async () => {
  let slot = 0, scans = 0, epochs = 0
  const value = service({
    getSlot: async () => slot,
    getSignaturesForAddress: async () => { scans++; return [] },
    getAccountInfo: async (address: PublicKey) => {
      if (address.equals(market)) return batchAccount(marketBytes())
      epochs++
      return null
    },
  }, { cacheTtlMs: 60_000 })
  const read = () => value.getMarketOverview(market.toBase58())
  for (slot of [0, -1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(read(), /invalid_solana_market_slot/)
  }
  assert.equal(epochs, 0)
  slot = 130
  assert.equal((await read()).currentEpoch, '3')
  assert.deepEqual([epochs, scans], [1, 1])
})

test('failed shared mint reads release every reservation and retry only the original keys', async () => {
  const pages: string[][] = []
  const value = service({
    getMultipleParsedAccounts: async (mints: PublicKey[]) => {
      pages.push(mints.map(m => m.toBase58()))
      if (pages.length === 1) throw new Error('invalid response')
      return { context: { slot: 100 }, value: mints.map(() => null) }
    },
  })
  const read = () => [asset, quote, asset].map(k => value.getTokenMetadata(k.toBase58()))
  await Promise.all(read().map(call => assert.rejects(call, /getMultipleParsedAccounts_failed/)))
  for (const token of await Promise.all(read())) assert.equal(token.exists, false)
  assert.deepEqual(pages, Array(2).fill([asset.toBase58(), quote.toBase58()]))
})

test('concurrent market overviews share bounded slices and only a live slot', async () => {
  const addresses = Array.from({ length: 12 }, (_, i) => key(i + 20))
  const markets = new Map(addresses.map((m, i) => [m.toBase58(), i]))
  const pdas = new Map(addresses.map(m => [batchEpochPda(program, m, 3n).toBase58(), m]))
  let slots = 0, scans = 0
  const pages: number[][] = []
  const value = service({
    getSlot: async () => ++slots === 1 ? 100 : 130,
    getSignaturesForAddress: async () => { scans++; return [] },
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], options: {
      minContextSlot?: number; dataSlice: { offset: number; length: number }
    }) => {
      const { offset, length } = options.dataSlice
      assert.equal(offset, 0)
      pages.push([keys.length, length, options.minContextSlot ?? 0])
      const value = keys.map(k => {
        if (length === 348) {
          const bytes = marketBytes().subarray(0, length)
          key(markets.get(k.toBase58())! + 60).toBuffer().copy(bytes, 2)
          return batchAccount(bytes)
        }
        const m = pdas.get(k.toBase58())!
        const bytes = Buffer.alloc(length)
        bytes[0] = 1
        m.toBuffer().copy(bytes, 2)
        bytes.writeBigUInt64LE(3n, 34)
        bytes.writeBigUInt64LE(BigInt(markets.get(m.toBase58())! + 1), 58)
        return batchAccount(bytes)
      })
      return { context: { slot: 130 }, value }
    },
  })
  assert.equal((await value.getClusterHealth()).latestSlot, 100)
  const rows = await Promise.all(addresses.map(m => value.getMarketOverview(m.toBase58())))
  assert.deepEqual(pages, [[12, 348, 0], [12, 98, 130]])
  assert.deepEqual([slots, scans], [2, 12])
  for (const [i, row] of rows.entries()) {
    assert.equal(row.marketAddress, addresses[i].toBase58())
    assert.equal(row.assetMint, key(60 + i).toBase58())
    assert.equal(row.currentPriceQuote, i + 1)
    assert.equal(row.currentEpoch, '3')
  }
})

test('short market batches and stale epoch snapshots retry without caching missing markets', async () => {
  let reads = 0, epochs = 0, scans = 0, slots = 130
  const value = service({
    getSlot: async () => slots,
    getSignaturesForAddress: async () => { scans++; return [] },
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], options: { minContextSlot?: number }) => {
      assert.equal(keys.length, 2)
      if (!options.minContextSlot) {
        const value = keys.map(() => batchAccount(marketBytes()))
        if (++reads === 1) value.pop()
        return { context: { slot: 120 }, value }
      }
      assert.equal(options.minContextSlot, slots)
      return { context: { slot: ++epochs === 1 ? slots - 1 : slots }, value: [null, null] }
    },
  })
  const read = () => [asset, market].map(m => value.getMarketOverview(m.toBase58()))
  await Promise.all(read().map(task => assert.rejects(task, /incomplete_batch_markets/)))
  assert.equal(scans, 0)
  await Promise.all(read().map(task => assert.rejects(task, /invalid_solana_account_context/)))
  slots = 140
  const rows = await Promise.all(read())
  assert.deepEqual(rows.map(row => row.currentEpoch), ['4', '4'])
  assert.deepEqual([reads, epochs, scans], [2, 2, 2])
})

test('wallet state and native balances require a current slot even for a missing account', async () => {
  let slot = 99
  const value = service({
    getAccountInfoAndContext: async () => ({ context: { slot }, value: null }),
    getBalanceAndContext: async () => ({ context: { slot }, value: 10 }),
    getParsedTokenAccountsByOwner: async () => ({ context: { slot: 100 }, value: [] }),
  })
  const address = wallet.toBase58()
  for (slot of [99, NaN, 100.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(value.getWalletState(address), /invalid_solana_account_context/)
    await assert.rejects(value.getWalletBalances(address), /invalid_solana_account_context/)
  }
  slot = 100
  assert.equal((await value.getWalletState(address)).exists, false)
  assert.equal((await value.getWalletBalances(address)).native.lamports, '10')
})

test('the SDK uses one retry budget, discards HTTP errors and respects long provider cooldowns', async t => {
  const value = new IndexerService(config({ cacheTtlMs: 0 }))
  let status = 429, attempts = 0, cancellations = 0
  let cooldown: string | undefined
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal)
    const { method, id } = JSON.parse(String(options.body))
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'getGenesisHash') return reply(await cluster.getGenesisHash())
    if (method === 'getSlot') return reply(100)
    assert.equal(method, 'getAccountInfo')
    attempts++
    if (status === 200) return reply({ context: { slot: 100 }, value: null })
    const body = new ReadableStream({ cancel() { cancellations++ } })
    return new Response(body, { status, headers: cooldown ? { 'retry-after': cooldown } : {} })
  })
  const read = () => value.getWalletState(wallet.toBase58())
  for (const [code, expected] of [[429, 3], [503, 3], [403, 1], [408, 3], [425, 3]]) {
    status = code
    attempts = cancellations = 0
    await assert.rejects(read(), new RegExp('getAccountInfo_failed_after_' + expected + '_attempts'))
    assert.deepEqual([attempts, cancellations], [expected, expected])
  }
  status = 429
  attempts = 0
  for (cooldown of ['30', new Date(Date.now() + 60_000).toUTCString()]) {
    await assert.rejects(read(), /getAccountInfo_failed_after_1_attempts/)
  }
  assert.equal(attempts, 2)
  status = 200
  assert.equal((await read()).exists, false)
})

test('the SDK retries a timed out request with a fresh signal and releases the pending read', async t => {
  const value = new IndexerService(config({ rpcTimeoutMs: 5000, rpcRetryAttempts: 2 }))
  const signals = new Set<AbortSignal>()
  t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
    assert.equal(milliseconds, 5000)
    return AbortSignal.abort(new DOMException('Expired', 'TimeoutError'))
  })
  t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const signal = options.signal!
    signals.add(signal)
    signal.throwIfAborted()
    throw new Error('missing deadline')
  })
  for (const count of [2, 4]) {
    await assert.rejects(value.getTokenMetadata(asset.toBase58()), /getParsedAccountInfo_failed_after_2_attempts/)
    assert.equal(signals.size, count)
  }
})

test('a lagging RPC node cannot roll a market back below its configuration slot', async () => {
  let reads = 0, scans = 0
  const value = service({
    getSlot: async () => 129,
    getAccountInfoAndContext: async (address: PublicKey, options: { minContextSlot?: number }) => {
      if (address.equals(market)) return currentMarket()
      assert.equal(options.minContextSlot, 130)
      assert.ok(address.equals(batchEpochPda(program, market, 3n)))
      if (++reads === 1) throw Object.assign(new Error('lagging node'), { code: -32016 })
      return { context: { slot: 130 }, value: null }
    },
    getSignaturesForAddress: async (_: PublicKey, options: { minContextSlot?: number }) => {
      assert.equal(options.minContextSlot, 130)
      scans++
      return []
    },
  })
  assert.equal((await value.getMarketOverview(market.toBase58())).currentEpoch, '3')
  assert.deepEqual([scans, reads], [1, 2])
})

test('an invalid context cannot cache a missing auction window', async () => {
  let reads = 0
  const value = service({
    getAccountInfoAndContext: async () => ({ context: { slot: ++reads === 1 ? 0 : 130 }, value: null }),
  })
  const read = () => value.getPendingIntents(wallet.toBase58(), market.toBase58())
  await assert.rejects(read(), /invalid_solana_market_slot/)
  assert.deepEqual((await read()).intents, [])
  assert.equal(reads, 2)
})

test('wallet pages encode each repeated binary program once across inner and outer instructions', async t => {
  const rows = [transaction('first', 101, 1, -2), transaction('second', 100, 2, -4)]
  const programIds = [key(7), key(8)].map(id => id.toBase58()).sort()
  const ids = new Set<PublicKey>()
  for (const tx of rows) {
    tx.transaction.message.instructions = [{ programId: key(8) }, { programId: key(7) }]
    tx.meta.innerInstructions = [{ index: 0, instructions: [{ programId: key(8) }, { programId: key(7) }] }]
    for (const ix of [...tx.transaction.message.instructions, ...tx.meta.innerInstructions[0].instructions]) ids.add(ix.programId)
  }
  const encode = PublicKey.prototype.toBase58
  let calls = 0
  t.mock.method(PublicKey.prototype, 'toBase58', function (this: PublicKey) {
    if (ids.has(this)) calls++
    return encode.call(this)
  })
  const value = service(transactionsRpc(rows), { cacheTtlMs: 0 })
  for (const expected of [2, 4]) {
    const result = await value.getWalletTransactions(wallet.toBase58(), null, 10)
    assert.equal(calls, expected)
    for (const tx of result.transactions) {
      assert.equal(tx.solswapRoute, 'batch')
      assert.deepEqual(tx.programIds, programIds)
    }
  }
})

test('the default transaction page shares a concurrent full scan and retains its own cursor in either order', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => transaction('tx-' + i, 500 - i, 1, -2))
  const entries = await transactionsRpc(rows).getSignaturesForAddress()
  const address = wallet.toBase58()
  for (const cacheTtlMs of [0, 60_000]) {
    for (const historyFirst of [false, true]) {
      const scans: number[] = []
      const batches: number[] = []
      const value = service({
        getSignaturesForAddress: async (_key: PublicKey, { limit }: { limit: number }) => {
          scans.push(limit)
          return entries.slice(0, limit)
        },
        getParsedTransactions: async (keys: string[]) => {
          batches.push(keys.length)
          return rows.slice(0, keys.length).reverse()
        },
      }, { accountScanLimit: 150, cacheTtlMs })
      if (cacheTtlMs) await value.getClusterHealth()
      const history = () => value.getWalletTransactions(address, null, 50)
      const swaps = historyFirst ? null : value.getWalletSwaps(address)
      const [page, all, positions] = await Promise.all([history(), swaps ?? value.getWalletSwaps(address), value.getSpotPositions(address)])
      assert.deepEqual(scans, [150])
      assert.deepEqual(batches, [150])
      assert.equal(page.total, 50)
      assert.equal(page.limit, 50)
      assert.equal(page.transactions.length, 50)
      assert.equal(page.nextBefore, 'tx-49')
      assert.equal(page.transactions[49].signature, 'tx-49')
      assert.equal(all.total, 150)
      assert.equal(positions.positions[0].qty, 150)
      assert.equal((value as any).walletScans.size, 0)
      const smaller = await value.getWalletTransactions(address, null, 5)
      assert.deepEqual(scans, [150, 5], 'completed scans are released')
      assert.equal(smaller.nextBefore, 'tx-4')
    }
  }
})

test('short full scans preserve null transactions and isolate wallets, cursors and minimum slots', async () => {
  const first = transaction('first', 80, 2, -4)
  const entries = await transactionsRpc([first, transaction('unknown', 70, 1, -1)]).getSignaturesForAddress()
  const address = wallet.toBase58()
  let slot = 100
  const scans: [string, number, string | undefined, number][] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let started!: () => void
  const waiting = new Promise<void>(resolve => { started = resolve })
  const value = service({
    getSlot: async () => slot,
    getSignaturesForAddress: async (key: PublicKey, { limit, before, minContextSlot }: any) => {
      scans.push([key.toBase58(), limit, before, minContextSlot])
      if (limit !== 10) return []
      started()
      await gate
      return entries
    },
    getParsedTransactions: async () => [null, first],
  }, { cacheTtlMs: 0 })
  const full = value.getWalletSwaps(address)
  await waiting
  const prefix = value.getWalletTransactions(address, null, 3)
  await value.getWalletTransactions(asset.toBase58(), null, 3)
  await value.getWalletTransactions(address, 'cursor', 3)
  slot++
  await value.getWalletTransactions(address, null, 4)
  release()
  const page = await prefix
  assert.equal(page.nextBefore, null)
  assert.equal(page.total, 2)
  assert.equal(page.transactions[1].feeLamports, null)
  assert.equal((await full).total, 1)
  assert.deepEqual(scans, [
    [address, 10, undefined, 100], [asset.toBase58(), 3, undefined, 100],
    [address, 3, 'cursor', 100], [address, 4, undefined, 101],
  ])
})

test('a rejected full page releases short readers without caching a partial prefix', async () => {
  const head = transaction('first', 100, 1, -2)
  const tail = transaction('last', 99, 3, -4)
  const rpc = transactionsRpc([head, tail])
  let attempts = 0
  const value = service({
    ...rpc,
    getParsedTransactions: async () => ++attempts === 1 ? [head, { ...tail, slot: 98 }] : [head, tail],
  })
  const history = () => value.getWalletTransactions(wallet.toBase58(), null, 1)
  const swaps = () => value.getWalletSwaps(wallet.toBase58())
  await Promise.all([assert.rejects(history(), /inconsistent_solana_transaction/),
    assert.rejects(swaps(), /inconsistent_solana_transaction/)])
  assert.equal(attempts, 1)
  const [all, page] = await Promise.all([swaps(), history()])
  assert.equal(attempts, 2)
  assert.equal(page.total, 1)
  assert.equal(all.total, 2)
})

test('unconfigured swap routes still check the cluster without disclosing the wallet', async () => {
  const disabled = { batchAuctionProgramId: null, dlmmProgramId: null, rfqProgramId: null }
  const address = wallet.toBase58()
  const value = service({}, disabled)
  assert.deepEqual((await value.getWalletSwaps(address)).swaps, [])
  assert.deepEqual((await value.getSpotPositions(address)).positions, [])
  const wrong = service({ getGenesisHash: async () => 'wrong' }, disabled)
  await assert.rejects(wrong.getWalletSwaps(address), /unexpected_solana_genesis_hash/)
  const enabled = service(transactionsRpc([transaction('active', 60, 2, -4, key(9))]), { ...disabled, rfqProgramId: key(9) })
  assert.equal((await enabled.getWalletSwaps(address)).swaps[0].route, 'rfq')
})

test('callers cannot mutate a cached swap or the cost basis via full and filtered results', async () => {
  const value = service(transactionsRpc([transaction('buy', 60, 2, -4)]))
  const address = wallet.toBase58()
  for (const filter of [null, `${asset}::${quote}`]) {
    const response = await value.getWalletSwaps(address, filter)
    assert.equal(response.swaps[0].qty, 2)
    response.swaps[0].qty = 99
    response.swaps[0].status = 'failed'
    response.swaps.length = 0
    response.total = 0
  }
  const full = await value.getWalletSwaps(address)
  assert.equal(full.total, 1)
  assert.equal(full.swaps[0].qty, 2)
  assert.equal((await value.getSpotPositions(address)).positions[0].avgEntryQuote, 2)
})

test('single-instruction transactions reuse known routes and encode a repeated unrelated program only once', async t => {
  const ids = [key(7), key(30), key(30), key(7)]
  const rows = ids.map((id, i) => transaction('single-' + i, 100 - i, 2, -4, id))
  const encode = PublicKey.prototype.toBase58
  let calls = 0
  t.mock.method(PublicKey.prototype, 'toBase58', function (this: PublicKey) {
    if (ids.includes(this)) calls++
    return encode.call(this)
  })
  const value = service(transactionsRpc(rows))
  const page = await value.getWalletTransactions(wallet.toBase58(), null, rows.length)
  assert.deepEqual(page.transactions.map(tx => tx.solswapRoute), ['batch', null, null, 'batch'])
  assert.deepEqual(page.transactions.map(tx => tx.programIds), ids.map(id => [encode.call(id)]))
  assert.equal(calls, 1)
})

test('shared readers decode only overlapping wallet balances once and never reuse them for a different wallet', async () => {
  const rows = [transaction('recent', 100, 1, -2), transaction('older', 90, 3, -6)]
  const other = key(17)
  const tx = rows[0]
  tx.transaction.message.accountKeys.push(key(12), key(13))
  tx.meta.preTokenBalances.push(balance(asset, 10, 3, other), balance(quote, 100, 4, other))
  tx.meta.postTokenBalances.push(balance(asset, 6, 3, other), balance(quote, 120, 4, other))
  let parsed = 0
  for (const row of rows) {
    for (const data of [...row.meta.preTokenBalances, ...row.meta.postTokenBalances]) {
      const amount = data.uiTokenAmount.amount
      Object.defineProperty(data.uiTokenAmount, 'amount', { get() { parsed++; return amount } })
    }
  }
  const value = service(transactionsRpc(rows), { cacheTtlMs: 0 })
  const [page, swaps, otherSwaps] = await Promise.all([
    value.getWalletTransactions(wallet.toBase58(), null, 1),
    value.getWalletSwaps(wallet.toBase58()),
    value.getWalletSwaps(other.toBase58()),
  ])
  assert.equal(parsed, 12)
  assert.equal(page.transactions[0].tokenBalanceChanges.find(change => change.mint === asset.toBase58())!.amountDelta, '100')
  assert.deepEqual(swaps.swaps.map(swap => swap.qty), [1, 3])
  assert.deepEqual(otherSwaps.swaps.map(swap => swap.qty), [4, null])
  await value.getWalletSwaps(wallet.toBase58())
  assert.equal(parsed, 20)
})

test('transaction details without timestamps use the signature time for history and position accounting', async () => {
  const buy = transaction('buy', 101, 2, -4)
  const sell = transaction('sell', 102, -1, 3)
  const rows = [sell, buy]
  const entries = await transactionsRpc(rows).getSignaturesForAddress()
  sell.blockTime = null
  const value = service({ getSignaturesForAddress: async () => entries, getParsedTransactions: async () => rows })
  const address = wallet.toBase58()
  const [history, swaps, positions] = await Promise.all([
    value.getWalletTransactions(address, null, 2), value.getWalletSwaps(address), value.getSpotPositions(address),
  ])
  assert.equal(history.transactions[0].timestamp, 102)
  assert.deepEqual(swaps.swaps.map(entry => entry.timestamp), [102, 101])
  assert.equal(positions.positions[0].qty, 1)
  assert.equal(positions.positions[0].lastTimestamp, 102)
})

test('sparse and non-array signature responses are rejected before loading a transaction', async () => {
  let response: unknown = {}
  const value = service({ getSignaturesForAddress: async () => response })
  const page = () => value.getWalletSwaps(wallet.toBase58())
  await assert.rejects(page(), /invalid_solana_signature_list/)
  response = Array(1)
  await assert.rejects(page(), /invalid_solana_signature_list/)
  response = []
  assert.equal((await page()).total, 0)
})

test('wallet account indices are bytes and each side can use index 255 exactly once', async () => {
  const tx = transaction('edge-index', 60, 10, -20)
  tx.transaction.message.accountKeys.length = 257
  tx.meta.preTokenBalances[0].accountIndex = 255
  const last = tx.meta.postTokenBalances[0]
  last.accountIndex = 256
  const value = service(transactionsRpc([tx]))
  const read = () => value.getWalletSwaps(wallet.toBase58())
  await assert.rejects(read(), /invalid_solana_token_balance_index/)
  last.accountIndex = 255
  tx.meta.postTokenBalances.push({ ...last, owner: key(33).toBase58() })
  await assert.rejects(read(), /invalid_solana_token_balance_index/)
  tx.meta.postTokenBalances.pop()
  assert.equal((await read()).swaps[0].qty, 10)
})

test('malformed mint data cannot publish partially aggregated balances to the other reader', async () => {
  const tx = transaction('bad-mint', 60, 10, -20)
  const value = service(transactionsRpc([tx]))
  const history = () => value.getWalletTransactions(wallet.toBase58(), null, 1)
  const swaps = () => value.getWalletSwaps(wallet.toBase58())
  for (const mint of ['fake', null, 'z'.repeat(44)]) {
    tx.meta.postTokenBalances[1].mint = mint
    await Promise.all([assert.rejects(history(), /invalid_solana_mint_definition/),
      assert.rejects(swaps(), /invalid_solana_mint_definition/)])
  }
  tx.meta.postTokenBalances[1].mint = quote.toBase58()
  const [page, all] = await Promise.all([history(), swaps()])
  assert.equal(page.transactions[0].tokenBalanceChanges.length, 2)
  assert.equal(all.swaps[0].qty, 10)
})

test('exact signed wallet amounts preserve every SPL decimal precision and integer zeroes', async () => {
  const cases = [0n, 1n, 10n, 100n, 10000000000n, 120030040000n, 18446744073709551615n]
  function expected(delta: bigint, decimals: number) {
    const unsigned = delta < 0n ? -delta : delta
    const scale = 10n ** BigInt(decimals)
    const whole = unsigned / scale
    const remainder = unsigned % scale
    const fraction = remainder ? '.' + remainder.toString().padStart(decimals, '0').replace(/0+$/, '') : ''
    return (delta < 0n ? '-' : '') + whole.toString() + fraction
  }
  const value = service({}) as any
  for (let decimals = 0; decimals <= 255; decimals++) {
    for (const units of cases) {
      for (const delta of [units, -units]) {
        assert.equal(value.formatSignedIntegerAmount(delta.toString(), decimals), expected(delta, decimals))
      }
    }
  }
})

test('concurrent intent windows and charts request each configuration once in groups of up to 100', async () => {
  const addresses = Array.from({ length: 103 }, (_, i) => key(20 + i).toBase58())
  const pages: string[][] = []
  const value = service({
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], options: any) => {
      assert.deepEqual(options.dataSlice, { offset: 0, length: 348 })
      assert.equal(options.minContextSlot, undefined)
      pages.push(keys.map(k => k.toBase58()))
      return { context: { slot: 130 }, value: keys.map(() => null) }
    },
  })
  await Promise.all(addresses.map(async (address, i) => {
    const intents = () => value.getPendingIntents(wallet.toBase58(), address)
    const chart = () => value.getMarketCandles(address, '1m', 1)
    await Promise.all(i % 2 ? [chart(), intents()] : [intents(), chart()])
  }))
  assert.deepEqual(pages, [addresses.slice(0, 100), addresses.slice(100)])
})

test('a shared market read can retry and a new wallet gets a fresh window while the chart is cached', async () => {
  let reads = 0, scans = 0
  const requested: number[] = []
  const address = market.toBase58()
  const value = service({
    getAccountInfoAndContext: async () => {
      const slot = ++reads === 1 ? 0 : reads === 2 ? 130 : 140
      return { context: { slot }, value: batchAccount(marketBytes()) }
    },
    getSignaturesForAddress: async (_: unknown, options: any) => {
      scans++
      assert.equal(options.minContextSlot, 130)
      return []
    },
    getMultipleAccountsInfo: async (keys: PublicKey[], options: any) => {
      requested.push(options.minContextSlot)
      return keys.map(() => null)
    },
  })
  const chart = () => value.getMarketCandles(address, '1h', 20)
  const orders = (owner = wallet) => value.getPendingIntents(owner.toBase58(), address)
  await Promise.all([chart(), orders()].map(task => assert.rejects(task, /invalid_solana_market_slot/)))
  assert.deepEqual([reads, scans, requested.length], [1, 0, 0])
  await Promise.all([orders(), chart()])
  await Promise.all([chart(), orders(asset)])
  assert.deepEqual([reads, scans, requested], [3, 1, [130, 140]])
})

test('an overview joins a pending confirmed slot but never uses a completed health sample', async () => {
  let slots = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const value = service({
    getSlot: async () => {
      if (++slots > 1) return 140
      await gate
      return 130
    },
    getAccountInfo: async (_: PublicKey, options: any) =>
      options.dataSlice.length === 348 ? batchAccount(marketBytes()) : null,
    getSignaturesForAddress: async () => [],
  })
  await value.getMarketCandles(market.toBase58(), '1h', 1)
  const health = value.getClusterHealth()
  const overview = value.getMarketOverview(market.toBase58())
  await new Promise(resolve => setImmediate(resolve))
  release()
  assert.equal((await health).latestSlot, 130)
  assert.equal((await overview).currentEpoch, '3')
  assert.equal(slots, 1)
  assert.equal((await value.getMarketOverview(asset.toBase58())).currentEpoch, '4')
  assert.equal(slots, 2)
})

test('callers cannot mutate cached pending intents, candle inputs or market summaries', async () => {
  const address = market.toBase58()
  const value = service({
    ...transactionsRpc([transaction('trade', 90, 1, -3)]),
    getAccountInfoAndContext: async (k: PublicKey) => k.equals(market)
      ? currentMarket() : { context: { slot: 130 }, value: null },
    getMultipleAccountsInfo: async () => [null, batchAccount(intentBytes(1)), null],
  })
  const chart = () => value.getMarketCandles(address, '1h', 10)
  const orders = () => value.getPendingIntents(wallet.toBase58(), address)
  const [a, b, c, d] = await Promise.all([chart(), chart(), orders(), orders()])
  a.candles[0].close = 404
  c.intents[0].amountIn = '999'
  c.intents.pop()
  assert.equal(b.candles[0].close, 3)
  assert.equal(d.intents[0].amountIn, '100')
  assert.deepEqual(await orders(), d)
  assert.deepEqual(await chart(), b)
  const [e, f] = await Promise.all([value.getMarketOverview(address), value.getMarketOverview(address)])
  assert.equal(e.currentPriceQuote, 3)
  e.currentPriceQuote = -1
  assert.equal(f.currentPriceQuote, 3)
  assert.deepEqual(await value.getMarketOverview(address), f)
})

test('extending a candle series builds only missing buckets and the overview uses the latest 48 hours with trades', async () => {
  const address = market.toBase58()
  const rows = Array.from({ length: 60 }, (_, i) => transaction('trade-' + i, (2 * i + 1) * 3600, 1, -(i + 1)))
  rows[0].meta.postTokenBalances[1] = balance(quote, 999, 2)
  const value = service({
    ...transactionsRpc(rows.reverse()), getAccountInfo: async () => batchAccount(marketBytes()),
  }, { marketScanLimit: 60, batchAuctionProgramId: null })
  const read = async (limit: number) => (await value.getMarketCandles(address, '1h', limit)).candles
  const latest = await read(1)
  const history = await (value as any).loadMarketHistory(address)
  const series = history.candles.get('1h')
  assert.deepEqual([series.end, series.newestFirst.length, latest[0].close], [59, 1, 60])
  const long = await read(200)
  assert.deepEqual([series.end, series.newestFirst.length], [0, 60])
  assert.deepEqual(long.slice(-1), latest)
  assert.deepEqual(await read(3), long.slice(-3))
  const overview = await value.getMarketOverview(address)
  assert.equal(overview.currentPriceQuote, 60)
  assert.equal(overview.sessionHighQuote, 60)
  assert.equal(overview.sessionLowQuote, 13)
  assert.equal(overview.sessionChangePct, (60 - 13) / 13 * 100)
  assert.equal((await value.getMarketCandles(address, '1d', 1)).candles[0].tradeCount, 12)
})

test('signature times fill missing transaction times without modifying shared transaction objects', async () => {
  const recovered = transaction('missing', 90, 1, -2)
  const later = transaction('later', 95, 2, -8)
  const missing = transaction('undated', 40, 1, -6)
  recovered.blockTime = missing.blockTime = null
  const rpc = transactionsRpc([later, recovered, missing])
  const entries = await rpc.getSignaturesForAddress()
  entries[1].blockTime = 90
  const value = service({
    getAccountInfo: async () => batchAccount(marketBytes()),
    getSignaturesForAddress: async () => entries,
    getParsedTransactions: async () => [missing, recovered, later],
  })
  const { candles } = await value.getMarketCandles(market.toBase58(), '1m', 1)
  assert.deepEqual(candles.map(c => [c.ts, c.open, c.close, c.tradeCount]), [[60, 2, 4, 2]])
  assert.equal(recovered.blockTime, null)
})

test('string vault keys encode once per vault and binary keys need no encoding', async t => {
  const txs = Array.from({ length: 8 }, (_, i) => transaction('trade-' + i, 100 + i, 1, -2))
  const keys = [wallet, baseVault, quoteVault].map(k => k.toBase58())
  const encode = PublicKey.prototype.toBase58
  let calls = 0
  t.mock.method(PublicKey.prototype, 'toBase58', function (this: PublicKey) {
    if (this.equals(baseVault) || this.equals(quoteVault)) calls++
    return encode.call(this)
  })
  const value = service({
    ...transactionsRpc(txs), getAccountInfo: async () => batchAccount(marketBytes()),
  }, { cacheTtlMs: 0 })
  const read = () => value.getMarketCandles(market.toBase58(), '1h', 10)
  const first = await read()
  assert.equal(calls, 0)
  for (const tx of txs) tx.transaction.message.accountKeys = [keys[0], keys[1], { pubkey: keys[2] }]
  assert.deepEqual((await read()).candles, first.candles)
  assert.equal(calls, 2)
})

test('invalid or conflicting vault account indices do not cache an incomplete candle history', async () => {
  const tx = transaction('trade', 120, 1, -3)
  const value = service({ ...transactionsRpc([tx]), getAccountInfo: async () => batchAccount(marketBytes()) })
  const read = () => value.getMarketCandles(market.toBase58(), '1m', 10)
  const pre = tx.meta.preTokenBalances
  for (const index of [-1, '1', 1.5, 3, NaN]) {
    pre[0].accountIndex = index
    await assert.rejects(read(), /invalid_solana_token_balance_index/)
  }
  tx.transaction.message.accountKeys[256] = baseVault
  pre[0].accountIndex = 256
  await assert.rejects(read(), /invalid_solana_token_balance_index/)
  pre[0].accountIndex = 1
  pre.push(balance(quote, 6, 1))
  await assert.rejects(read(), /duplicate_solana_vault_balance/)
  pre.pop()
  tx.transaction.message.accountKeys[255] = baseVault
  pre.push(balance(asset, 6, 255))
  await assert.rejects(read(), /duplicate_solana_vault_balance/)
  pre.pop()
  assert.equal((await read()).candles[0].close, 3)
})

test('vault deltas match raw integer subtraction across the short and full-width amount boundaries', () => {
  const values = [0n, 1n, 10n, 2n ** 53n, MAX_TOKEN_AMOUNT - 1n, MAX_TOKEN_AMOUNT]
  for (let i = 1n; i <= 19n; i++) {
    const units = 10n ** i
    values.push(units - 1n, units, units + 1n)
  }
  for (const before of values) for (const after of values) {
    assert.equal(tokenUnitDelta(before.toString(), after.toString()), Number(after - before))
  }
  for (const bad of [null, 1, '', '00', '-1', ' 1', '1e3', '0.1', '100x', String(MAX_TOKEN_AMOUNT + 1n)]) {
    assert.throws(() => tokenUnitDelta(bad, '1'), /invalid_solana_token_amount/)
    assert.throws(() => tokenUnitDelta('1', bad), /invalid_solana_token_amount/)
  }
})

test('a vault cannot change decimals between transactions in a market scan', async () => {
  const first = transaction('first', 60, 1, -2)
  const second = transaction('second', 120, 1, -3)
  const value = service({ ...transactionsRpc([first, second]), getAccountInfo: async () => batchAccount(marketBytes()) })
  const read = () => value.getMarketCandles(market.toBase58(), '1m', 1)
  for (const index of [0, 1]) {
    const pre = second.meta.preTokenBalances[index].uiTokenAmount
    const post = second.meta.postTokenBalances[index].uiTokenAmount
    pre.decimals = post.decimals = 9
    await assert.rejects(read(), /invalid_solana_mint_definition/)
    pre.decimals = post.decimals = 2
  }
  assert.equal((await read()).candles[0].close, 3)
})

test('invalid service candle limits fail before any RPC call', async () => {
  const value = service({})
  for (const limit of [0, -1, 1.25, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(value.getMarketCandles(market.toBase58(), '1h', limit), /invalid_limit/)
  }
})

const emptyInventory = async () => ({ context: { slot: 100 }, value: [] })
const stateAccount = (lamports: number) => ({
  owner: program, lamports, executable: false, data: Buffer.alloc(5), rentEpoch: 10,
})

test('balances, assets and state share a live native read in either order, including an absent account', async () => {
  const address = wallet.toBase58()
  for (const warm of [false, true]) for (const stateFirst of [false, true]) for (const exists of [false, true]) {
    let states = 0, lists = 0, balances = 0
    const value = service({
      getAccountInfo: async (id: PublicKey, options: any) => {
        states++
        assert.ok(id.equals(wallet))
        assert.deepEqual(options, { commitment: 'confirmed', minContextSlot: 100 })
        return exists ? stateAccount(123) : null
      },
      getBalance: async () => { balances++; return 999 },
      getParsedTokenAccountsByOwner: async () => { lists++; return emptyInventory() },
    })
    if (warm) await value.getClusterHealth()
    const first = stateFirst ? value.getWalletState(address) : undefined
    const [inventory, assets, state] = await Promise.all([
      value.getWalletBalances(address), value.getWalletAssets(address), first ?? value.getWalletState(address),
    ])
    assert.deepEqual([states, lists, balances], [1, 2, 0])
    assert.equal(state.exists, exists)
    assert.equal(state.lamports, exists ? '123' : '0')
    assert.equal(inventory.native.lamports, state.lamports)
    assert.deepEqual(assets.assets, [inventory.native])
  }
})

test('native reads never reuse a different wallet, slot floor or completed state', async () => {
  let slot = 100
  let release!: () => void, started!: () => void
  const pending = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const reads: [string, number][] = []
  const value = service({
    getSlot: async () => slot,
    getAccountInfoAndContext: async () => {
      started()
      await gate
      return { context: { slot: 100 }, value: stateAccount(20) }
    },
    getBalanceAndContext: async (owner: PublicKey, options: any) => {
      reads.push([owner.toBase58(), options.minContextSlot])
      return { context: { slot }, value: 50 + reads.length }
    },
    getParsedTokenAccountsByOwner: async () => ({ context: { slot }, value: [] }),
  }, { cacheTtlMs: 0 })
  const address = wallet.toBase58()
  const state = value.getWalletState(address)
  await pending
  assert.equal((await value.getWalletBalances(asset.toBase58())).native.lamports, '51')
  slot = 101
  assert.equal((await value.getWalletBalances(address)).native.lamports, '52')
  release()
  assert.equal((await state).lamports, '20')
  slot = 100
  assert.equal((await value.getWalletBalances(address)).native.lamports, '53')
  assert.deepEqual(reads, [[asset.toBase58(), 100], [address, 101], [address, 100]])
})

test('malformed, stale and failed state reads cannot publish a balance and release both readers for retry', async () => {
  const address = wallet.toBase58()
  let attempts = 0
  const value = service({
    getParsedTokenAccountsByOwner: emptyInventory,
    getAccountInfoAndContext: async () => {
      attempts++
      if (attempts === 1) throw new Error('offline')
      if (attempts === 2) return { context: { slot: 99 }, value: null }
      if (attempts === 3) return { context: { slot: 100 }, value: false }
      return { context: { slot: 100 }, value: stateAccount(attempts === 4 ? Number.MAX_SAFE_INTEGER + 1 : 42) }
    },
  })
  const read = () => [value.getWalletBalances(address), value.getWalletState(address)] as const
  for (const error of [/getAccountInfo_failed/, /invalid_solana_account_context/, /invalid_solana_wallet_account/, /invalid_solana_lamports/]) {
    await Promise.all(read().map(result => assert.rejects(result, error)))
  }
  const [balances, state] = await Promise.all(read())
  assert.equal(attempts, 5)
  assert.equal(state.lamports, '42')
  assert.equal(balances.native.lamports, state.lamports)
})

test('shared cluster, wallet state and inventory records resist caller edits', async () => {
  const address = wallet.toBase58()
  const value = service({
    getAccountInfo: async () => ({ ...stateAccount(10), rentEpoch: Number.MAX_SAFE_INTEGER + 1 }),
    getParsedTokenAccountsByOwner: async (_: PublicKey, { programId }: { programId: PublicKey }) =>
      ({ context: { slot: 100 }, value: [tokenRow(programId)] }),
  })
  const health = await value.getClusterHealth()
  assert.equal(Reflect.set(health, 'latestSlot', 1), false)
  const [inventory, assets, state] = await Promise.all([
    value.getWalletBalances(address), value.getWalletAssets(address), value.getWalletState(address),
  ])
  assert.equal(state.rentEpoch, null)
  assert.equal(Reflect.set(state, 'lamports', '0'), false)
  assert.equal(Reflect.set(inventory, 'total', 0), false)
  assert.equal(Reflect.set(inventory.tokens, 'length', 0), false)
  assert.equal(Reflect.set(assets.assets[0], 'lamports', '0'), false)
  assert.equal(Reflect.set(assets.assets[1], 'amount', '0'), false)
  assets.assets.pop()
  assert.equal((await value.getWalletAssets(address)).assets.length, 3)
  assert.equal((await value.getWalletBalances(address)).native.lamports, '10')
  assert.equal((await value.getWalletState(address)).lamports, '10')
})

test('checking base58 addresses agrees with the SDK across leading zeroes, byte lengths and invalid characters', () => {
  for (let i = 0; i <= 32; i++) {
    const bytes = Buffer.alloc(32, 255)
    bytes.fill(0, 0, i)
    const address = new PublicKey(bytes).toBase58()
    assert.equal(isSolanaAddress(address), true)
    assert.equal(isSolanaAddress('1' + address), false)
    assert.equal(isSolanaAddress(address.slice(0, -1) + '0'), false)
  }
  for (const bad of [null, 1, {}, [], '1'.repeat(31), 'z'.repeat(44), '1'.repeat(31) + '１', 'A'.repeat(60_000)]) {
    assert.equal(isSolanaAddress(bad), false)
  }
})

test('display amounts preserve canonical u64 strings and reject invalid quantities', () => {
  for (let length = 1; length <= 20; length++) {
    const first = 10n ** BigInt(length - 1)
    for (const amount of [first - 1n, first, first + 1n, first * 10n - 1n]) {
      if (amount <= MAX_TOKEN_AMOUNT) assert.equal(tokenDigits(String(amount)), String(amount))
      else assert.throws(() => tokenDigits(String(amount)), /invalid_solana_token_amount/)
    }
  }
  assert.equal(tokenDigits(String(MAX_TOKEN_AMOUNT)), String(MAX_TOKEN_AMOUNT))
  for (const bad of [String(MAX_TOKEN_AMOUNT + 1n), '01', '1e1', '+1', '-0', '1 ', '1\n', '', 0, null]) {
    assert.throws(() => tokenDigits(bad), /invalid_solana_token_amount/)
  }
})

test('mint batches protect all cached fee and hook fields, including results shared with a single read', async () => {
  const fee = { epoch: 2, maximumFee: '15', transferFeeBasisPoints: 75 }
  const hook = { programId: program.toBase58(), authority: wallet.toBase58() }
  const info = { decimals: 9, supply: String(MAX_TOKEN_AMOUNT), extensions: [
    { extension: 'transferHook', state: hook },
    { extension: 'transferFeeConfig', state: { olderTransferFee: fee, newerTransferFee: fee } },
  ] }
  let calls = 0
  const value = service({
    getMultipleParsedAccounts: async () => {
      calls++
      return { context: { slot: 100 }, value: [{ owner: token2022, executable: false, data: { parsed: { type: 'mint', info } } }, null] }
    },
  })
  const address = asset.toBase58()
  const [single, batch] = await Promise.all([
    value.getTokenMetadata(address), value.getTokenMetadataBatch([address, quote.toBase58()]),
  ])
  assert.equal(single, batch.tokens[0])
  assert.equal(single.uiSupplyString, '18446744073.709551615')
  assert.equal(Reflect.set(batch.tokens[1], 'exists', true), false)
  assert.equal(Reflect.set(single, 'supply', '0'), false)
  assert.equal(Reflect.set(single.extensions, 'length', 0), false)
  assert.equal(Reflect.set(single.transferHook!, 'programId', null), false)
  const fees = single.transferFeeConfig!
  assert.equal(Reflect.set(fees, 'olderTransferFee', null), false)
  assert.equal(Reflect.set(fees.olderTransferFee!, 'epoch', '0'), false)
  assert.equal(Reflect.set(fees.newerTransferFee!, 'maximumFee', '0'), false)
  batch.tokens.pop()
  const later = await value.getTokenMetadataBatch([quote.toBase58(), address])
  assert.equal(later.tokens[0].exists, false)
  assert.equal(later.tokens[1].transferFeeConfig?.newerTransferFee?.maximumFee, '15')
  assert.equal(later.tokens[1].transferHook?.programId, hook.programId)
  assert.equal(calls, 1)
})

test('batch hits preserve the original expiry and invalid later keys prevent any partial RPC request', async t => {
  let now = 10_000
  t.mock.method(Date, 'now', () => now)
  const calls: string[][] = []
  const value = service({
    getParsedAccountInfo: async (mint: PublicKey) => {
      calls.push([mint.toBase58()])
      return { context: { slot: 100 }, value: null }
    },
    getMultipleParsedAccounts: async (mints: PublicKey[]) => {
      calls.push(mints.map(mint => mint.toBase58()))
      return { context: { slot: 100 }, value: mints.map(() => null) }
    },
  })
  const addresses = Array.from({ length: 202 }, (_, i) => key(i + 1).toBase58())
  await assert.rejects(value.getTokenMetadataBatch([...addresses, 'bad']))
  assert.equal(calls.length, 0)
  const first = await value.getTokenMetadata(addresses[1])
  now += 999
  const batch = await value.getTokenMetadataBatch([...addresses, addresses[1]])
  assert.equal(batch.tokens[1], first)
  assert.deepEqual(batch.tokens.map(token => token.mint), addresses)
  assert.deepEqual(calls.map(keys => keys.length), [1, 100, 100, 1])
  now++
  const refreshed = await value.getTokenMetadataBatch(addresses)
  assert.notEqual(refreshed.tokens[1], first)
  assert.equal(refreshed.tokens[0], batch.tokens[0])
  assert.deepEqual(calls.slice(4), [[addresses[1]]])
})

test('malformed mint quantities cannot be cached as missing metadata', async () => {
  let info: unknown
  const value = service({
    getParsedAccountInfo: async () => ({ context: { slot: 100 }, value: { owner: spl, executable: false, data: { parsed: { info } } } }),
  })
  const read = () => value.getTokenMetadata(asset.toBase58())
  for (info of [{ decimals: '1', supply: '2' }, { decimals: 1, supply: 2 }, { supply: String(MAX_TOKEN_AMOUNT + 1n) }]) {
    await assert.rejects(read(), /invalid_solana_token_amount/)
  }
  info = { decimals: 0, supply: '2' }
  assert.equal((await read()).uiSupplyString, '2')
})

test('missing or invalid metadata slots reject single and batched account misses before caching', async () => {
  let slot: number | undefined
  let reads = 0
  const reply = (value: unknown) => {
    reads++
    return { context: slot == null ? undefined : { slot }, value }
  }
  const value = service({
    getParsedAccountInfo: async () => reply(null),
    getMultipleParsedAccounts: async () => reply([null, null]),
  })
  const single = () => value.getTokenMetadata(wallet.toBase58())
  const batch = () => value.getTokenMetadataBatch([asset.toBase58(), quote.toBase58()])
  const invalid = [undefined, 0, -1, 1.25, Number.MAX_SAFE_INTEGER + 1]
  for (slot of invalid) {
    await assert.rejects(single(), /incomplete_mint_accounts/)
    await assert.rejects(batch(), /incomplete_mint_accounts/)
  }
  slot = 100
  assert.equal((await single()).exists, false)
  assert.deepEqual((await batch()).tokens.map(row => row.exists), [false, false])
  assert.equal(reads, (invalid.length + 1) * 2)
})
