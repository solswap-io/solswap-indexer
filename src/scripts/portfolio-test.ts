import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicKey } from '@solana/web3.js'
import type { Config } from '../config'
import { IndexerService } from '../indexerService'
import {
  coverPositionLayout, farmPositionLayout, launchpadPositionLayout, optionsPositionLayout, perpsConfigAddress,
  perpsPositionLayout, primitivePositionItem, primitivePositionLayout, riskEngineFromPerpsConfig,
} from '../modulePositions'
import { decodePrimitiveInstruction, decodePrimitiveMarket, primitiveMarketItem } from '../primitives'

const key = (n: number) => new PublicKey(Buffer.alloc(32, n))
const wallet = key(1), other = key(2), market = key(3), riskEngine = key(4)
const programs = {
  farmsProgramId: key(11), perpsProgramId: key(12), optionsProgramId: key(13), primitivesProgramId: key(14),
  coverProgramId: key(15), launchpadProgramId: key(16),
}
const Q64 = 1n << 64n

function service(rpc: Record<string, any>, overrides: Partial<Config> = {}) {
  const config: Config = { host: '127.0.0.1', port: 0, publicBaseUrl: 'https://indexer.solswap.io', rpcEndpoint: 'http://127.0.0.1:1', batchAuctionProgramId: null,
    dlmmProgramId: null, rfqProgramId: null, stableswapProgramId: null, ...programs, xorMint: key(9), quoteUsdRate: null,
    accountScanLimit: 3, marketScanLimit: 3, rpcBatchSize: 2, rpcBatchConcurrency: 1, cacheTtlMs: 60_000, cacheMaxEntries: 100,
    corsAllowOrigin: '*', trustedProxyCidrs: [], httpBodyLimitBytes: 65536, rateLimitWindowMs: 60000, rateLimitMax: 100,
    rateLimitMaxKeys: 100, rateLimitGlobalWindowMs: 60000, rateLimitGlobalMax: 1000, rpcRetryAttempts: 1,
    rpcRetryBaseDelayMs: 0, ...overrides }
  const value = new IndexerService(config)
  ;(value as any).connection = new Proxy(rpc, { get(target, name) {
    if (name in target) return target[String(name)]
    throw new Error(`Unexpected RPC call: ${String(name)}`)
  } })
  return value
}

// Counting bytes, and the values that the programs themselves read from them:
// tests/fixtures/client_abi.json in the solswap repository.
const pattern = (length: number) => Uint8Array.from({ length }, (_, i) => (i % 251) + 1)
const account = 'account'
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function base58(bytes: Uint8Array): string {
  let text = ''
  for (let value = bytes.reduce((total, byte) => total * 256n + BigInt(byte), 0n); value > 0n; value /= 58n) text = ALPHABET[Number(value % 58n)] + text
  return text
}

test('position accounts decode exactly as the Solana programs lay them out', () => {
  const pool = 'Cmn8RVNLZAtyq51B31RXDrrS24DYphEftzDCX4FzPLM', user = '3NBEi4PhG6g9Sj5F8bSpqEZGF6nf6rfUYxKD4gVRu3ey'
  const id = { id: account, account, user }
  const farm = farmPositionLayout.decode(account, pattern(farmPositionLayout.size))
  assert.deepEqual([farm.pool, farm.user, farm.amount], [pool, user, '5352889103065367619'])
  const options = optionsPositionLayout.decode(account, pattern(optionsPositionLayout.size))
  assert.deepEqual(options, { ...id, series: pool, longContracts: '5352889103065367619', writerContracts: '5931610485769981003',
    cumulativePremiumPaidQuote: '6510331868474594387', cumulativePremiumReceivedQuote: '7089053251179207771',
    writerCollateralLockedQuote: '7667774633883821155',
    settledPayoutQuote: (9403938781997661307n + 9982660164702274691n).toString() })
  const cover = coverPositionLayout.decode(account, pattern(coverPositionLayout.size))
  assert.deepEqual([cover.policy, cover.user, cover.notionalQuote, cover.status, cover.premiumPaidQuote, cover.payoutQuote],
    ['Cmn8RVNLZAtyq51B31RXDrrS24DYphEftzDCX4FzPLM', '3NBEi4PhG6g9Sj5F8bSpqEZGF6nf6rfUYxKD4gVRu3ey', '5931610485769981003', 99, '8825217399293047923', '9982660164702274691'])
  const sale = launchpadPositionLayout.decode(account, pattern(launchpadPositionLayout.size))
  assert.deepEqual([sale.sale, sale.user, sale.depositedQuote], ['Cmn8RVNLZAtyq51B31RXDrrS24DYphEftzDCX4FzPLM', '3NBEi4PhG6g9Sj5F8bSpqEZGF6nf6rfUYxKD4gVRu3ey', '5352889103065367619'])
  const risk = pattern(perpsPositionLayout.size)
  const perps = perpsPositionLayout.decode(account, risk)
  assert.equal(perps.market, '3uXbrU7mzV3xZT5Jcz4BAEjNCNUGVNA32DeTXirDsiEd')
  assert.equal(perps.user, 'k89GqDT4wYi6Z54fRcmrE2xPHjpwLBo9AKTfZR3y3v1')
  assert.equal(perps.signedBaseLots, '162796526759607453439171405806918528107')
  assert.equal(perps.realizedPnlQuote, '-2098148699256529701')
  assert.equal(riskEngineFromPerpsConfig(pattern(208)).toBase58(), '5w6U9W65jRxkkAaXhwqjtVtFX8nJhGkdnTe9H8CCHhuq')
  assert.throws(() => riskEngineFromPerpsConfig(pattern(207)), /invalid_perps_config/)

  const primitiveMarket = decodePrimitiveMarket(pattern(326))
  assert.deepEqual(primitiveMarket, { productKind: 3, formulaKind: 4, status: 5, marketId: 1157159078456920585n,
    oracleObservationKey: '4K3NiGuqYGqKPzaMEn1guVMwfKjUXkGxNfePt17pMiAs', underlyingMarket: '6USqHupATpLZrtabCLT6DW4MUQTv5nFCFiyPkAYzGNVV',
    lotSizeXor: 8680537053616894577n, lastObservationPriceQ64: 232187440798387061674839953204769300639n,
    settlementTicksQ64: 36024664573375476854776944214691155212n, settlementFinalizedTs: 2531622362380377372n,
    longLots: 3110343745084990756n, shortLots: 3689065127789604140n, tickSizeQ64: 100077815993787422918470987966553406780n })
  assert.throws(() => decodePrimitiveMarket(pattern(325)), /invalid_primitive_market/)
  const position = primitivePositionLayout.decode(account, pattern(primitivePositionLayout.size))
  assert.deepEqual(position, { id: account, account, market: 'cHYzEHRtLxFpNa3npxwGUVRtyKRbCpA2Lz9YoKrUPGb',
    user: '3mh1ZsBkotTWHGaHkPQLaVBqi43s9EnPuQK9Qxm2P3bD', status: 3, side: 'long', signedBaseLots: '117425544503482324977388124816016099913',
    avgEntryTicksQ64: 138776594976952973665286139399970183769n, realizedPnlQuote: '8101815670912281193',
    settledPayoutQuote: '8680537053616894577', lastUpdateSlot: '9259258436321507961', seq: '9837979819026121345' })
  assert.equal(primitivePositionItem(position, undefined).avgEntryPriceQuote, null)
  // An unknown kind from a newer program must not hide the market.
  assert.equal(primitiveMarketItem(account, { ...primitiveMarket, productKind: 99 }).productKindLabel, 'unknown_99')
})

test('prices are converted from ticks into raw prices, for longs and shorts', () => {
  for (const [lots, basis, side] of [[10n, 6000n, 'long'], [-10n, -6000n, 'short']] as const) {
    const data = Buffer.alloc(370)
    data.writeBigInt64LE(lots, 106); data.writeBigInt64LE(lots < 0n ? -1n : 0n, 114)
    data.writeBigUInt64LE(3n, 138); data.writeBigUInt64LE(250n, 154)
    data.writeBigInt64LE(basis, 202); data.writeBigInt64LE(basis < 0n ? -1n : 0n, 210)
    data.writeBigUInt64LE(Q64 / 4n, 338)
    const item = perpsPositionLayout.decode(account, data)
    // 10 lots x 200 ticks x a lot size of 3 cost 6000, and a tick is a quarter.
    assert.deepEqual([item.side, item.avgEntryPriceQuote, item.lastOraclePriceQuote], [side, 50, 62.5])
  }
  assert.equal(perpsPositionLayout.decode(account, Buffer.alloc(370)).avgEntryPriceQuote, null)
})

test('every primitives instruction names its action, wallet and market', () => {
  const accounts = [0, 1, 2, 3].map(n => key(100 + n).toBase58())
  const user = 'gCr8XkSUeFUxTpZE8HrZMGC98XdGGVyakeocBNTDibJ'
  const counterparty = '3qcJiAemQBkjRMpoBgjFsMxbxDG4pJUDToyoULod8Nuv'
  const lengths = [161, 179, 9, 10, 41, 49, 158, 17, 158, 13, 11, 11, 50, 49, 25, 17, 9, 9, 41, 49, 73]
  const decoded = lengths.map((length, tag) => {
    const data = pattern(length)
    data[0] = tag
    return decodePrimitiveInstruction(data, accounts)!
  })
  assert.deepEqual(decoded.map(i => i.action), ['initialize', 'create_market', 'initialize_market_automation',
    'initialize_market_book_side', 'init_user_position', 'commit_order', 'reveal_order', 'cancel_order', 'replace_order',
    'match_orders', 'advance_automation', 'expire_stale_orders', 'create_rfq_request', 'submit_rfq_quote',
    'accept_rfq_quote', 'expire_rfq_request', 'refresh_market', 'finalize_settlement', 'settle_position',
    'liquidate_position', 'deleverage_position'])
  assert.deepEqual(decoded.map(i => i.market && accounts.indexOf(i.market)), [null, 2, 2, 2, 1, 2, 2, 2, 2, 2, 2, 2, 1, 1, 2, 1, 2, 2, 2, 2, 2])
  assert.deepEqual(decoded.map(i => i.wallet === accounts[0] ? 'signer' : i.wallet),
    lengths.map((_, tag) => tag === 4 || tag >= 18 ? user : 'signer'))
  // A liquidator takes the lots over, and a deleverage names the wallet that does.
  assert.deepEqual(decoded.map(i => i.counterparty), [...Array(19).fill(null), accounts[0], counterparty])
  const { action, role, wallet: actor, counterparty: none, market: named, ...reveal } = decoded[6]
  assert.deepEqual(reveal, { side: 'ask', priceTicks: '1301839424133073931', baseLots: '1880560806837687315', displayBaseLots: '2459282189542300699' })
  assert.equal(decoded[9].maxMatches, 2826); assert.equal(decoded[9].automationBudget, 3340)
  assert.equal(decoded[13].quoteId, '1808220633999610642'); assert.equal(decoded[13].priceTicks, '2386942016704224026')
  assert.equal(decoded[13].baseLots, '2965663399408837410')
  assert.equal(decodePrimitiveInstruction(Uint8Array.of(21), accounts), null)
  assert.equal(decodePrimitiveInstruction(Uint8Array.of(6, 1, 0), accounts), null, 'Truncated data must not decode')
})

function primitiveMarketBytes(tickSizeQ64 = Q64 / 2n) {
  const data = Buffer.alloc(326)
  data[2] = 4; data[3] = 1; data[4] = 1; data.writeBigUInt64LE(7n, 8)
  data.writeBigUInt64LE(5n, 166); data.writeBigUInt64LE(12n, 286); data.writeBigUInt64LE(9n, 294); data.writeBigUInt64LE(tickSizeQ64, 310)
  return data
}

test('the portfolio reads each module from its own program, open positions first', async () => {
  const position = (size: number, userOffset: number, amounts: Array<[number, bigint]>) => {
    const data = Buffer.alloc(size)
    wallet.toBuffer().copy(data, userOffset)
    for (const [offset, amount] of amounts) data.writeBigInt64LE(amount, offset)
    return data
  }
  const cover = (status: number, notional: bigint) => { const data = position(138, 34, [[74, notional]]); data[98] = status; return data }
  const sale = (refunded: number) => { const data = position(90, 34, [[66, 40n]]); data[75] = refunded; return data }
  const primitive = position(136, 40, [[72, -6n], [80, -1n], [96, 20n], [104, -3n]])
  market.toBuffer().copy(primitive, 8)
  const held = new Map<string, Buffer[]>([
    [programs.farmsProgramId.toBase58(), [position(106, 34, []), position(106, 34, [[66, 500n], [90, 7n]])]],
    [riskEngine.toBase58(), [position(370, 10, [[106, 4n], [138, 1n], [202, 8n], [218, -5n]])]],
    [programs.optionsProgramId.toBase58(), [position(154, 34, [[66, 2n], [74, 3n]])]],
    [programs.primitivesProgramId.toBase58(), [primitive]],
    [programs.coverProgramId.toBase58(), [cover(5, 1000n), cover(1, 70n)]],
    [programs.launchpadProgramId.toBase58(), [sale(1), sale(0)]],
  ])
  const perpsConfig = Buffer.alloc(208)
  riskEngine.toBuffer().copy(perpsConfig, 72)
  const value = service({
    getSignaturesForAddress: async () => [],
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(address =>
      address.equals(perpsConfigAddress(programs.perpsProgramId)) ? { data: perpsConfig, owner: programs.perpsProgramId }
        : address.equals(market) ? { data: primitiveMarketBytes(), owner: programs.primitivesProgramId } : null),
    getProgramAccounts: async (program: PublicKey, { filters: [{ dataSize }, { memcmp }, kind] }: any) => {
      const accounts = held.get(program.toBase58())!
      assert.equal(accounts[0].length, dataSize)
      assert.equal(new PublicKey(accounts[0].subarray(memcmp.offset, memcmp.offset + 32)).toBase58(), memcmp.bytes)
      assert.deepEqual(kind, program.equals(riskEngine) ? { memcmp: { offset: 2, bytes: '1' } } : undefined)
      return accounts.map((data, i) => ({ pubkey: key(200 + i), account: { data } }))
    },
  })
  const portfolio = await value.getPortfolio(wallet.toBase58())
  assert.deepEqual(portfolio.totals, { spotPositions: 0, pendingIntents: 0, recentSwaps: 0, farmPositions: 2, perpsPositions: 1,
    optionsPositions: 1, primitivePositions: 1, coverPositions: 2, launchpadPositions: 2 })
  assert.deepEqual(portfolio.farms.items.map(i => i.amount), ['500', '0'])
  assert.equal(portfolio.farms.items[0].pendingRewards, '7')
  assert.deepEqual([portfolio.perps.items[0].side, portfolio.perps.items[0].realizedPnlQuote], ['long', '-5'])
  // An entry of 20 ticks at half a unit each.
  assert.deepEqual([portfolio.primitives.items[0].side, portfolio.primitives.items[0].avgEntryPriceQuote], ['short', 10])
  assert.deepEqual(portfolio.cover.items.map(i => i.status), [1, 5])
  assert.deepEqual(portfolio.risk, { notices: [], spotNotionalQuote: 0, spotUnrealizedPnlQuote: 0, spotRealizedPnlQuote: 0,
    farmStakeAmount: '500', perpsSignedBaseLots: '4', perpsRealizedPnlQuote: '-5', optionsLongContracts: '2', optionsWriterContracts: '3',
    primitiveSignedBaseLots: '-6', primitiveRealizedPnlQuote: '-3', primitiveSettledPayoutQuote: '0',
    // The expired cover protects nothing, and the refunded deposit was returned.
    coverNotionalQuote: '70', launchpadDepositedQuote: '40' })
})

test('perps report no positions until the program is initialized', async () => {
  const value = service({ getMultipleAccountsInfo: async () => [null], getProgramAccounts: async () => [], getSignaturesForAddress: async () => [] })
  assert.deepEqual((await value.getPortfolio(wallet.toBase58())).perps, { status: 'configured', total: 0, items: [], notices: ['perps_not_initialized'] })
})

test('primitive markets are listed in order and valued in raw prices', async () => {
  const accounts = [primitiveMarketBytes(), primitiveMarketBytes()]
  accounts[0].writeBigUInt64LE(10n, 8)
  const settled = primitiveMarketBytes(); settled.writeBigUInt64LE(6n, 270); settled.writeBigInt64LE(1n, 278)
  const value = service({ getProgramAccounts: async () => accounts.map((data, i) => ({ pubkey: key(200 + i), account: { data } })),
    getMultipleAccountsInfo: async ([address]: PublicKey[]) => [
      address.equals(market) ? { data: primitiveMarketBytes(), owner: programs.primitivesProgramId }
        : address.equals(key(5)) ? { data: settled, owner: programs.primitivesProgramId } : { data: settled, owner: other }] })
  const { markets } = await value.getPrimitiveMarkets()
  assert.deepEqual(markets.map(m => m.marketId), ['7', '10'])
  assert.equal(markets[0].productKindLabel, 'funding_basis_swap'); assert.equal(markets[0].formulaKindLabel, 'capped_linear')
  const { overview } = await value.getPrimitiveMarketOverview(market.toBase58())
  assert.deepEqual([overview?.currentPriceQuote, overview?.settlementPriceQuote, overview?.settlementFinalized, overview?.openInterestLots, overview?.netLots],
    [5, null, false, '12', '3'])
  assert.equal((await value.getPrimitiveMarketOverview(key(5).toBase58())).overview?.currentPriceQuote, 3, 'Six ticks of a half')
  assert.equal((await value.getPrimitiveMarketOverview(other.toBase58())).overview, null, 'Another program owns this account')
})

test('primitive history pages through the scanned transactions and keeps failures', async () => {
  const data = (tag: number, length: number) => { const bytes = pattern(length); bytes[0] = tag; return base58(bytes) }
  const tx = (signature: string, instructions: any[], err: any = null) => ({ slot: 5, blockTime: 50,
    transaction: { signatures: [signature], message: { accountKeys: [], instructions } }, meta: { err, innerInstructions: [] } })
  const call = (tag: number, length: number, accounts: PublicKey[]) => ({ programId: programs.primitivesProgramId, accounts, data: data(tag, length) })
  const transactions = [
    tx('mine', [{ programId: other, accounts: [], data: '2' }, call(7, 17, [wallet, key(50), market])]),
    tx('rejected', [call(6, 158, [wallet, key(50), other])], { InstructionError: [0, { Custom: 7905 }] }),
    tx('theirs', [call(7, 17, [other, key(50), market])]),
  ]
  const batches: number[] = []
  const requests: any[] = []
  const value = service({
    getSignaturesForAddress: async (address: PublicKey, options: any) => {
      requests.push([address.toBase58(), options])
      return transactions.map(t => ({ signature: t.transaction.signatures[0] })).slice(0, options.limit)
    },
    getParsedTransactions: async (signatures: string[]) => {
      batches.push(signatures.length)
      return signatures.map(s => transactions.find(t => t.transaction.signatures[0] === s))
    },
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(address =>
      address.equals(market) ? { data: primitiveMarketBytes(), owner: programs.primitivesProgramId } : null),
  })
  const history = await value.getPrimitiveWalletHistory(wallet.toBase58(), 'cursor', 100, null)
  assert.deepEqual(requests, [[wallet.toBase58(), { before: 'cursor', limit: 3 }]])
  assert.deepEqual(batches, [2, 1], 'Transactions are requested in batches of RPC_BATCH_SIZE')
  assert.deepEqual([history.scanLimit, history.nextBefore, history.hasMore], [3, 'theirs', true])
  assert.deepEqual(history.activities.map(a => [a.id, a.action, a.status, a.error, a.productKindLabel]), [
    ['mine:1', 'cancel_order', 'success', null, 'funding_basis_swap'],
    ['rejected:0', 'reveal_order', 'failed', 'custom_program_error_7905', null],
  ])
  assert.deepEqual((await value.getPrimitiveWalletHistory(wallet.toBase58(), null, 2, market.toBase58())).activities.map(a => a.id), ['mine:1'])
  assert.deepEqual((await value.getPrimitiveMarketHistory(market.toBase58(), null, 100)).activities.map(a => a.id), ['mine:1', 'theirs:0'])
})

test('a deleverage is in the history of both wallets that it names', async () => {
  const data = pattern(73)
  data[0] = 20; wallet.toBuffer().copy(data, 9); other.toBuffer().copy(data, 41)
  const instruction = { action: 'deleverage_position', wallet: wallet.toBase58(), counterparty: other.toBase58() }
  const tx = { slot: 5, blockTime: 50, transaction: { signatures: ['forced'], message: { accountKeys: [], instructions: [
    { programId: programs.primitivesProgramId, accounts: [key(60), key(50), market], data: base58(data) }] } },
    meta: { err: null, innerInstructions: [] } }
  const value = service({ getSignaturesForAddress: async () => [{ signature: 'forced' }], getParsedTransactions: async () => [tx],
    getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(() => null) })
  for (const [address, rows] of [[wallet, 1], [other, 1], [key(61), 0]] as const) {
    const { activities } = await value.getPrimitiveWalletHistory(address.toBase58(), null, 3, null)
    assert.deepEqual(activities.map(({ action, wallet, counterparty }) => ({ action, wallet, counterparty })), Array(rows).fill(instruction))
  }
})

test('the cache drops the oldest answers at its limit', async () => {
  let requests = 0
  const value = service({ getAccountInfo: async () => { requests++; return null } }, { cacheMaxEntries: 2 })
  for (const n of [30, 31, 32]) await value.getWalletState(key(n).toBase58())
  assert.equal(value.getCapabilities().runtime.cacheEntries, 2)
  await value.getWalletState(key(32).toBase58()); assert.equal(requests, 3)
  await value.getWalletState(key(30).toBase58()); assert.equal(requests, 4)
})
