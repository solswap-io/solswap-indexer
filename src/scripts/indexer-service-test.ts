import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicKey } from '@solana/web3.js'
import { IndexerService } from '../indexerService'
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
  const data = Buffer.alloc(348)
  for (const [offset, address] of [[2, asset], [34, quote], [66, baseVault], [98, quoteVault]] as const) address.toBuffer().copy(data, offset)
  data.writeBigUInt64LE(10n, 324); data.writeBigUInt64LE(100n, 332)
  return data
}
function intentBytes(side: number, cancelled = false, epoch = 3n) {
  const data = Buffer.alloc(164)
  data.writeBigUInt64LE(epoch, 66); data[74] = side; data.writeBigUInt64LE(100n, 82)
  data.writeUInt16LE(25, 90); data.writeBigUInt64LE(90n, 92); data[108] = 1; data[109] = Number(cancelled)
  data.writeBigUInt64LE(2n, 124); data.writeBigUInt64LE(80n, 132); data.writeBigUInt64LE(160n, 140); data.writeBigUInt64LE(20n, 148)
  return data
}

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

test('candles open at the earliest trade and close at the latest despite RPC order', async () => {
  const latest = transaction('latest', 120, -2, 8)
  const earliest = transaction('earliest', 60, -1, 3)
  const failed = transaction('failed', 100, -10, 100); failed.meta.err = { failure: true }
  const undated = transaction('undated', 30, -10, 100); undated.blockTime = null
  const epoch = Buffer.alloc(98); epoch.writeBigUInt64LE(3n, 34); epoch[42] = 1
  epoch.writeBigUInt64LE(5n, 58); epoch.writeBigUInt64LE(77n, 66); epoch.writeBigUInt64LE(10n, 74); epoch.writeBigUInt64LE(30n, 82); epoch.writeBigUInt64LE(8n, 90)
  const value = service({ ...transactionsRpc([latest, failed, earliest, undated, transaction('zero', 0, -1, 1)]),
    getAccountInfo: async (address: PublicKey) => ({ data: address.equals(market) ? marketBytes() : epoch }), getSlot: async () => 130 })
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

test('pending intents inspect adjacent epochs and omit cancelled or already claimed intents', async () => {
  const value = service({ getAccountInfo: async () => ({ data: marketBytes() }), getSlot: async () => 130,
    getMultipleAccountsInfo: async (addresses: PublicKey[]) => {
      assert.deepEqual(addresses.map(a => a.toBase58()), [2n, 3n, 4n].map(e => batchIntentPda(program, market, wallet, e).toBase58()))
      return [{ data: intentBytes(0, false, 2n) }, { data: intentBytes(1, true, 3n) }, { data: intentBytes(1, false, 4n) }]
    } })
  const result = await value.getPendingIntents(wallet.toBase58(), market.toBase58())
  assert.deepEqual(result.intents.map(i => [i.epoch, i.side]), [['4', 'buy'], ['2', 'sell']])
  assert.equal(result.intents[0].amountIn, '100'); assert.equal(result.intents[0].priceQuote, 2)
  assert.equal(result.intents[0].filledIn, '80'); assert.equal(result.intents[0].refundIn, '20')
  assert.equal((await value.getPendingIntents(wallet.toBase58())).intents.length, 0)
})

test('missing accounts produce empty responses and successful wallet state preserves data metadata', async () => {
  const absent = service({ getAccountInfo: async () => null, getParsedAccountInfo: async () => ({ value: null }) })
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
