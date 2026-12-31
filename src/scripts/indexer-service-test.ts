import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicKey } from '@solana/web3.js'
import { IndexerService } from '../indexerService'
import type { Config } from '../config'
import { batchEpochPda, currentEpochForSlot, decodeEpochState, decodeIntent, decodeMarketConfig } from '../batchAuction'
import { decodeBase58 } from '../bytes'

const key = (n: number) => new PublicKey(Buffer.alloc(32, n))
const wallet = key(1), asset = key(2), quote = key(3), market = key(4), baseVault = key(5), quoteVault = key(6), program = key(7)
const spl = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const token2022 = new PublicKey('TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb')
function config(overrides: Partial<Config> = {}): Config {
  return { host: '127.0.0.1', port: 0, publicBaseUrl: 'https://indexer.solswap.io', rpcEndpoint: 'http://127.0.0.1:1', batchAuctionProgramId: program,
    dlmmProgramId: key(8), rfqProgramId: key(9), stableswapProgramId: key(10), farmsProgramId: null, perpsProgramId: null,
    optionsProgramId: null, primitivesProgramId: null, coverProgramId: null, launchpadProgramId: null,
    xorMint: quote, quoteUsdRate: 2, accountScanLimit: 10, marketScanLimit: 10, rpcBatchSize: 50, rpcBatchConcurrency: 2,
    cacheTtlMs: 1000, cacheMaxEntries: 100, corsAllowOrigin: '*', trustedProxyCidrs: [], httpBodyLimitBytes: 65536,
    rateLimitWindowMs: 60000, rateLimitMax: 100, rateLimitMaxKeys: 100, rateLimitGlobalWindowMs: 60000,
    rateLimitGlobalMax: 1000, rpcRetryAttempts: 3, rpcRetryBaseDelayMs: 0, ...overrides }
}
function service(rpc: Record<string, any>, overrides: Partial<Config> = {}) {
  const value = new IndexerService(config(overrides))
  ;(value as any).connection = new Proxy(rpc, { get(target, name) {
    if (name in target) return target[String(name)]
    throw new Error(`Unexpected RPC call: ${String(name)}`)
  } })
  return value
}
function balance(mint: PublicKey, amount: number, accountIndex: number, owner = wallet) {
  return { mint: mint.toBase58(), owner: owner.toBase58(), accountIndex,
    uiTokenAmount: { amount: String(amount * 100), decimals: 2, uiAmount: amount, uiAmountString: String(amount) } }
}
const dlmm = key(8), rfq = key(9), stableswap = key(10), stranger = key(20)
function base58(bytes: Uint8Array): string {
  let value = bytes.reduce((total, byte) => total * 256n + BigInt(byte), 0n)
  let text = ''
  for (; value > 0n; value /= 58n) text = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Number(value % 58n)] + text
  return '1'.repeat(bytes.findIndex(byte => byte !== 0)) + text
}
function instruction(programId: PublicKey, tag: number, accounts: PublicKey[] = [wallet]) {
  return { programId, accounts, data: base58(Uint8Array.of(tag, 1, 0, 0)) }
}
function transaction(signature: string, timestamp: number, assetDelta: number, quoteDelta: number,
  instructions: any[] = [instruction(dlmm, 7)]): any {
  return { slot: timestamp, blockTime: timestamp, transaction: { signatures: [signature], message: {
    accountKeys: [{ pubkey: wallet }, baseVault, quoteVault], instructions } },
    meta: { err: null, fee: 5000, preBalances: [10000], postBalances: [5000], innerInstructions: [],
      preTokenBalances: [balance(asset, 100, 1), balance(quote, 100, 2)],
      postTokenBalances: [balance(asset, 100 + assetDelta, 1), balance(quote, 100 + quoteDelta, 2)] } }
}
function transactionsRpc(transactions: any[]) {
  return { getSignaturesForAddress: async () => transactions.map(t => ({ signature: t.transaction.signatures[0], slot: t.slot, blockTime: t.blockTime, err: t.meta.err })),
    getParsedTransactions: async (signatures: string[]) => signatures.map(s => transactions.find(t => t.transaction.signatures[0] === s)) }
}
function accountsRpc(accounts: Array<[PublicKey, Uint8Array, PublicKey]>) {
  return { getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(address => {
    const found = accounts.find(([account]) => account.equals(address))
    return found ? { data: found[1], owner: found[2] } : null
  }) }
}
function mintBytes(decimals: number) {
  const data = Buffer.alloc(82)
  data[44] = decimals
  return data
}
function marketBytes(start = 100n, duration = 10n) {
  const data = Buffer.alloc(352)
  for (const [offset, address] of [[2, asset], [34, quote], [66, baseVault], [98, quoteVault]] as const) address.toBuffer().copy(data, offset)
  data.writeBigUInt64LE(duration, 324); data.writeBigInt64LE(start, 332)
  return data
}
function epochBytes(epoch: bigint, price: bigint, cleared: bigint) {
  const data = Buffer.alloc(98)
  market.toBuffer().copy(data, 2); data.writeBigUInt64LE(epoch, 34); data[42] = 1; data.writeBigUInt64LE(price, 58)
  data.writeBigUInt64LE(77n, 66); data.writeBigUInt64LE(10n, 74); data.writeBigUInt64LE(30n, 82); data.writeBigUInt64LE(cleared, 90)
  return data
}
function intentBytes(side: number, epoch = 3n, amounts = { in: 100n, out: 160n, refund: 20n }) {
  const data = Buffer.alloc(164)
  market.toBuffer().copy(data, 2); wallet.toBuffer().copy(data, 34)
  data.writeBigUInt64LE(epoch, 66); data[74] = side; data.writeBigUInt64LE(amounts.in, 82)
  data.writeUInt16LE(25, 90); data.writeBigUInt64LE(90n, 92); data[108] = 1
  data.writeBigUInt64LE(2n, 124); data.writeBigUInt64LE(80n, 132); data.writeBigUInt64LE(amounts.out, 140); data.writeBigUInt64LE(amounts.refund, 148)
  return data
}

test('newest-first RPC swaps produce chronological cost basis and latest mark price', async () => {
  const buy = transaction('buy', 60, 10, -20)
  const sell = transaction('sell', 120, -4, 12, [instruction(stableswap, 6)])
  const ignored = transaction('unknown', 130, 5, -5, [instruction(stranger, 7)])
  const failed = transaction('failed', 140, 0, 0); failed.meta.err = { failure: true }
  const value = service(transactionsRpc([failed, ignored, sell, buy]))
  const swaps = await value.getWalletSwaps(wallet.toBase58())
  assert.deepEqual(swaps.swaps.map(s => s.signature), ['failed', 'sell', 'buy'])
  assert.equal(swaps.swaps[1].route, 'stableswap')
  assert.equal(swaps.swaps[0].status, 'failed'); assert.equal(swaps.swaps[0].payAmount, null)
  const result = await value.getSpotPositions(wallet.toBase58())
  assert.equal(result.total, 1)
  assert.deepEqual({ qty: result.positions[0].qty, average: result.positions[0].avgEntryQuote,
    realized: result.positions[0].realizedPnlQuote, mark: result.positions[0].lastPriceQuote,
    unrealized: result.positions[0].unrealizedPnlQuote }, { qty: 6, average: 2, realized: 4, mark: 3, unrealized: 6 })
  assert.equal(result.positions[0].realizedPnlUsd, 8)
  assert.deepEqual(result.positions[0].routeCounts, { batch: 0, dlmm: 1, rfq: 0, stableswap: 1 })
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

test('only instructions that trade become swaps, and a swap may be made by another program', async () => {
  const liquidity = [4, 5, 8, 9].map(tag => transaction(`dlmm-${tag}`, 60 + tag, -5, -5, [instruction(dlmm, tag)]))
  const orders = [5, 6].map(tag => transaction(`batch-${tag}`, 80 + tag, 0, -5, [instruction(program, tag)]))
  const received = transaction('received', 90, 5, 0, [instruction(dlmm, 7, [stranger, wallet])])
  const nested = transaction('nested', 100, 5, -10, [instruction(stranger, 1)])
  nested.meta.innerInstructions = [{ index: 0, instructions: [instruction(dlmm, 7)] }]
  const value = service(transactionsRpc([nested, received, ...orders, ...liquidity]))
  const { swaps } = await value.getWalletSwaps(wallet.toBase58())
  assert.deepEqual(swaps.map(s => [s.signature, s.side, s.priceQuote]), [['nested', 'buy', 2]])
})

test('a claimed batch order becomes one trade with the amounts from the order', async () => {
  const claim = (signature: string, timestamp: number, order: PublicKey, assetDelta: number, quoteDelta: number) =>
    transaction(signature, timestamp, assetDelta, quoteDelta, [instruction(program, 8,
      [wallet, key(40), market, key(41), order, key(42), key(43), key(44), baseVault, quoteVault])])
  // 100 XOR in, 20 refunded, 40 tokens out: the claim itself only shows the refund and the tokens.
  const buy = claim('buy', 60, key(50), 40, 20)
  const sell = claim('sell', 70, key(51), 0, 30)
  const unfilled = claim('unfilled', 80, key(52), 0, 100)
  const failed = claim('failed', 90, key(50), 0, 0); failed.meta.err = { failure: true }
  const value = service({ ...transactionsRpc([failed, unfilled, sell, buy]), ...accountsRpc([
    [key(50), intentBytes(1, 3n, { in: 10000n, out: 4000n, refund: 2000n }), program],
    [key(51), intentBytes(0, 4n, { in: 1000n, out: 3000n, refund: 0n }), program],
    [key(52), intentBytes(1, 5n, { in: 10000n, out: 0n, refund: 10000n }), program],
  ]) })
  const { swaps } = await value.getWalletSwaps(wallet.toBase58())
  assert.deepEqual(swaps.map(s => [s.signature, s.route, s.side, s.qty, s.notionalQuote, s.priceQuote]),
    [['sell', 'batch', 'sell', 10, 30, 3], ['buy', 'batch', 'buy', 40, 80, 2]])
  const { positions } = await value.getSpotPositions(wallet.toBase58())
  assert.equal(positions[0].qty, 30); assert.equal(positions[0].realizedPnlQuote, 10)
})

const requestVault = key(42), makerIn = key(45), escrow = key(43), requesterOut = key(44)
/** A settlement of 20 XOR for 10 tokens, sent by `caller`. The maker is named only when that is somebody else. */
function settlement(signature: string, timestamp: number, request: PublicKey, caller: PublicKey, maker: PublicKey, requester: PublicKey, pays = escrow): any {
  const tx = transaction(signature, timestamp, 0, 0, [instruction(rfq, 4,
    [caller, key(40), key(41), request, requestVault, makerIn, pays, requesterOut, spl, ...(caller.equals(maker) ? [] : [maker])])])
  tx.transaction.message.accountKeys = [{ pubkey: caller }, requestVault, makerIn, pays, requesterOut]
  const payer = pays.equals(escrow) ? request : maker
  tx.meta.preTokenBalances = [balance(quote, 20, 1, request), balance(quote, 5, 2, maker), balance(asset, 10, 3, payer), balance(asset, 1, 4, requester)]
  tx.meta.postTokenBalances = [balance(quote, 0, 1, request), balance(quote, 25, 2, maker), balance(asset, 0, 3, payer), balance(asset, 11, 4, requester)]
  const move = (source: PublicKey, destination: PublicKey, amount: number) => ({ program: 'spl-token', programId: spl,
    parsed: { type: 'transfer', info: { source: source.toBase58(), destination: destination.toBase58(), amount: String(amount * 100) } } })
  tx.meta.innerInstructions = [{ index: 0, instructions: [move(pays, requesterOut, 10), move(requestVault, makerIn, 20)] }]
  return tx
}
const trades = (swaps: any[]) => swaps.map(s => [s.signature, s.status, s.side, s.qty, s.notionalQuote])

test('an RFQ requester sees the fill that the maker settled', async () => {
  const requests = [key(60), key(61), key(62)]
  const created = requests.map((request, i) => transaction(`create-${i}`, 60 + i, 0, -20,
    [instruction(rfq, i === 0 ? 1 : 6, [wallet, key(40), key(41), request])]))
  const settle = settlement('settle', 100, requests[0], stranger, stranger, wallet)
  const status = (value: number) => { const data = Buffer.alloc(194); data[186] = value; return data }
  const scanned: string[] = []
  const history = transactionsRpc([...created, settle])
  const value = service({ ...history,
    // The first request is closed, so only its transactions are left. The others are open and cancelled.
    ...accountsRpc([[requests[1], status(1), rfq], [requests[2], status(2), rfq]]),
    getSignaturesForAddress: async (address: PublicKey) => {
      scanned.push(address.toBase58())
      return (address.equals(wallet) ? created : [settle, created[0]]).map(t => ({ signature: t.transaction.signatures[0] }))
    } })
  const { swaps } = await value.getWalletSwaps(wallet.toBase58())
  assert.deepEqual(scanned, [wallet.toBase58(), requests[0].toBase58()])
  assert.deepEqual(swaps.map(s => [s.signature, s.route, s.side, s.qty, s.notionalQuote]), [['settle', 'rfq', 'buy', 10, 20]])
})

test('an RFQ maker sees its fills, whoever settles them and wherever its tokens come from', async () => {
  const byMaker = settlement('by-maker', 60, key(60), wallet, wallet, stranger)
  const byAnyone = settlement('by-anyone', 70, key(61), key(21), wallet, stranger)
  // A quote from before escrows existed is paid from the maker's own account.
  const unfunded = settlement('unfunded', 80, key(62), wallet, wallet, stranger, key(46))
  // A closed account has no balance after the transaction, which must not change the trade.
  const unwrapped = settlement('unwrapped', 90, key(63), wallet, wallet, stranger)
  unwrapped.meta.postTokenBalances = unwrapped.meta.postTokenBalances.filter((b: any) => b.accountIndex !== 2)
  const failed = settlement('failed', 100, key(64), wallet, wallet, stranger); failed.meta.err = { failure: true }
  const value = service({ ...transactionsRpc([failed, unwrapped, unfunded, byAnyone, byMaker]) })
  const { swaps } = await value.getWalletSwaps(wallet.toBase58())
  assert.deepEqual(trades(swaps), [['failed', 'failed', 'swap', null, null],
    ...['unwrapped', 'unfunded', 'by-anyone', 'by-maker'].map(name => [name, 'success', 'sell', 10, 20])])
  assert.equal(swaps[4].id, `by-maker:rfq:${key(60).toBase58()}`)
})

test('an RFQ settlement is one trade for a requester that sends it, and none for a third party', async () => {
  const create = transaction('create', 60, 0, -20, [instruction(rfq, 1, [wallet, key(40), key(41), key(60)])])
  const settle = settlement('settle', 70, key(60), wallet, stranger, wallet)
  const kept = settlement('kept', 80, key(61), wallet, stranger, key(21))
  const keptFailed = settlement('kept-failed', 90, key(61), wallet, stranger, key(21)); keptFailed.meta.err = { failure: true }
  const value = service({ ...transactionsRpc([keptFailed, kept, settle, create]), ...accountsRpc([]) })
  assert.deepEqual(trades((await value.getWalletSwaps(wallet.toBase58())).swaps), [['settle', 'success', 'buy', 10, 20]])
})

test('tokens without a known cost do not count as profit, and an unset rate leaves USD values empty', async () => {
  const value = service(transactionsRpc([transaction('sell', 70, -10, 30), transaction('buy', 60, 4, -8)]), { quoteUsdRate: null })
  const { positions: [position] } = await value.getSpotPositions(wallet.toBase58())
  // Four of the ten sold tokens cost 2 each and brought 3 each.
  assert.equal(position.realizedPnlQuote, 4); assert.equal(position.qty, 0)
  assert.deepEqual([position.realizedPnlUsd, position.unrealizedPnlUsd, position.lastPriceUsd], [null, null, null])
  const { swaps } = await value.getWalletSwaps(wallet.toBase58())
  assert.equal(swaps[0].notionalQuote, 30); assert.equal(swaps[0].notionalUsd, null)
})

test('candles take price and volume from cleared auctions despite RPC order and repeated calls', async () => {
  const clear = (signature: string, timestamp: number, epoch: PublicKey) =>
    transaction(signature, timestamp, 1, -1, [instruction(program, 7, [stranger, key(40), market, key(41), epoch])])
  const failed = clear('failed', 90, key(73)); failed.meta.err = { failure: true }
  const undated = clear('undated', 30, key(73)); undated.blockTime = null
  const repeated = clear('repeated', 4000, key(70))
  const submit = transaction('submit', 95, -1, 1, [instruction(program, 5, [wallet, key(40), market])])
  const current = batchEpochPda(program, market, 3n)
  const value = service({ ...transactionsRpc([repeated, clear('latest', 120, key(71)), submit, failed, clear('empty', 80, key(72)), clear('earliest', 60, key(70)), undated]),
    ...accountsRpc([[market, marketBytes(), program], [asset, mintBytes(6), spl], [quote, mintBytes(9), spl],
      [key(70), epochBytes(1n, 3000n, 1_000_000n), program], [key(71), epochBytes(2n, 4000n, 2_000_000n), program],
      [key(72), epochBytes(2n, 9000n, 0n), program], [current, epochBytes(3n, 5000n, 8n), program]]), getSlot: async () => 130 })
  const result = await value.getMarketCandles(market.toBase58(), '1h', 10)
  assert.equal(result.marketKey, `${asset.toBase58()}::${quote.toBase58()}`)
  // Raw prices of 3000 and 4000 are 3 and 4 XOR for mints with 6 and 9 decimals.
  assert.deepEqual(result.candles, [{ ts: 0, open: 3, high: 4, low: 3, close: 4, volumeBase: 3, volumeQuote: 11, volumeUsd: 22, tradeCount: 2 }])
  const overview = await value.getMarketOverview(market.toBase58())
  assert.equal(overview.currentPriceQuote, 4); assert.equal(overview.currentPriceUsd, 8)
  assert.equal(overview.currentEpoch, '3'); assert.equal(overview.demandSkewPct, 75)
  assert.equal(overview.totalTokenCleared, '8'); assert.ok(Math.abs(overview.sessionChangePct! - 100 / 3) < 1e-10)
})

test('the current epoch follows a schedule from before slot 0, and is null outside a schedule', async () => {
  const overview = (schedule: Buffer, epochs: Array<[PublicKey, Uint8Array, PublicKey]> = []) => service({ ...transactionsRpc([]),
    ...accountsRpc([[market, schedule, program], [asset, mintBytes(6), spl], [quote, mintBytes(9), spl], ...epochs]),
    getSlot: async () => 130 }).getMarketOverview(market.toBase58())
  const cleared = epochBytes(42n, 0n, 0n)
  cleared.fill(0, 74, 98)
  const begun = await overview(marketBytes(-290n), [[batchEpochPda(program, market, 42n), cleared, program]])
  // Nothing traded in this epoch, so there is no demand to compare with supply.
  assert.deepEqual([begun.currentEpoch, begun.epochCleared, begun.totalTokenSupply, begun.totalTokenDemand, begun.demandSkewPct],
    ['42', true, '0', '0', null])
  for (const schedule of [marketBytes(131n), marketBytes(100n, 0n)]) {
    const none = await overview(schedule, [[batchEpochPda(program, market, 0n), epochBytes(0n, 1n, 1n), program]])
    assert.deepEqual([none.currentEpoch, none.epochCleared, none.totalTokenSupply], [null, null, null])
  }
})

test('an address that is not a batch market has no market data', async () => {
  const value = service({ ...accountsRpc([[market, marketBytes(), stranger], [key(70), Buffer.alloc(98), program]]) })
  for (const address of [market, key(70), key(71)]) {
    assert.deepEqual((await value.getMarketCandles(address.toBase58(), '1h', 10)).candles, [])
    const overview = await value.getMarketOverview(address.toBase58())
    assert.equal(overview.marketKey, 'unknown'); assert.equal(overview.currentPriceQuote, null); assert.equal(overview.currentEpoch, null)
  }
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
  const value = service({ getParsedAccountInfo: async () => { requests++; return { value: { owner: token2022, data: { parsed: { info: {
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

test('pending intents list every open order of the wallet, in one market or in all', async () => {
  const requests: any[] = []
  const value = service({ ...accountsRpc([[market, marketBytes(), program], [asset, mintBytes(6), spl], [quote, mintBytes(9), spl]]),
    getProgramAccounts: async (address: PublicKey, { filters }: any) => {
      assert.ok(address.equals(program)); requests.push(filters)
      return [{ pubkey: key(50), account: { data: intentBytes(0, 2n) } }, { pubkey: key(51), account: { data: intentBytes(1, 400n) } }]
    } })
  const result = await value.getPendingIntents(wallet.toBase58(), market.toBase58())
  assert.deepEqual(result.intents.map(i => [i.epoch, i.side, i.marketAddress]), [['400', 'buy', market.toBase58()], ['2', 'sell', market.toBase58()]])
  assert.equal(result.intents[0].amountIn, '100'); assert.equal(result.intents[0].priceQuote, 0.002)
  assert.equal(result.intents[0].filledIn, '80'); assert.equal(result.intents[0].refundIn, '20')
  assert.equal((await value.getPendingIntents(wallet.toBase58())).intents.length, 2)
  const filters = [{ dataSize: 164 }, { memcmp: { offset: 34, bytes: wallet.toBase58() } }, { memcmp: { offset: 109, bytes: '11' } }]
  assert.deepEqual(decodeBase58('11'), Uint8Array.of(0, 0))
  assert.deepEqual(requests, [[...filters, { memcmp: { offset: 2, bytes: market.toBase58() } }], filters])
  assert.deepEqual((await service({}, { batchAuctionProgramId: null }).getPendingIntents(wallet.toBase58())).intents, [])
})

test('missing accounts produce empty responses and successful wallet state preserves data metadata', async () => {
  const absent = service({ ...accountsRpc([]), getAccountInfo: async () => null, getProgramAccounts: async () => [], getParsedAccountInfo: async () => ({ value: null }) })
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
  assert.equal(currentEpochForSlot(130n, -290n, 10n), 42n)
  assert.equal(currentEpochForSlot(90n, 100n, 10n), null)
  assert.equal(currentEpochForSlot(130n, 100n, 0n), null)
  assert.notEqual(batchEpochPda(program, market, 2n).toBase58(), batchEpochPda(program, market, 3n).toBase58())
})


test('wallet reads verify the cluster before sending the public address', async () => {
  let requests = 0
  const value = service({ ...cluster, getGenesisHash: async () => 'wrong',
    getBalance: async () => { requests++; return 1 },
    getParsedTokenAccountsByOwner: async () => { requests++; return { value: [] } } })
  await assert.rejects(value.getWalletBalances(wallet.toBase58()), /unexpected_solana_genesis_hash/)
  assert.equal(requests, 0)
})

for (const fault of [
  'old empty', 'far future', 'missing slot', 'parsed type', 'owner missing', 'foreign', 'wrong program',
  'executable', 'wrong mint', 'not a key', 'no amount', 'unsafe SOL', 'leading zero', 'overflow', 'negative',
  'missing decimals', 'decimals too large', 'mint program collision', 'mint decimals conflict',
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
    market: new PublicKey(pattern(164).slice(2, 34)),
    user: new PublicKey(pattern(164).slice(34, 66)),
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
