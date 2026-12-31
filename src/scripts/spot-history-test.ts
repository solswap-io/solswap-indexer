import assert from 'node:assert/strict'
import { PublicKey } from '@solana/web3.js'
import { buildApp } from '../index'
import { IndexerService } from '../indexerService'
import type { Config } from '../config'
import { spotMarket, tokenProgram } from '../spotMarket'
import { SOLANA_TESTNET_GENESIS_HASH } from '../solanaIdentity'
import { fixture, spotArtifact } from './spot-fixture'
import { spotRelease, verifySpotPages } from './spot-release'

const release = spotRelease(spotArtifact())
const config: Config = {
  host: '127.0.0.1', port: 0, publicBaseUrl: 'https://indexer.solswap.io', rpcEndpoint: release.rpc,
  batchAuctionProgramId: null, dlmmProgramId: new PublicKey(release.routePrograms.dlmm),
  rfqProgramId: null, stableswapProgramId: null, farmsProgramId: null, perpsProgramId: null,
  optionsProgramId: null, primitivesProgramId: null, coverProgramId: null, launchpadProgramId: null,
  ssMint: new PublicKey(release.ssMint), xorMint: new PublicKey(release.quoteMint), quoteUsdRate: null,
  accountScanLimit: 16, marketScanLimit: 16, rpcBatchSize: 3, rpcBatchConcurrency: 1,
  cacheTtlMs: 0, cacheMaxEntries: 100, corsAllowOrigin: '*', trustedProxyCidrs: [], httpBodyLimitBytes: 65536,
  rateLimitWindowMs: 60000, rateLimitMax: 100, rateLimitMaxKeys: 100, rateLimitGlobalWindowMs: 60000,
  rateLimitGlobalMax: 1000, rpcRetryAttempts: 1, rpcRetryBaseDelayMs: 0,
}
const market = spotMarket(config)!
const { program, pool, base, quote, settings, vaults, fees, reward, oracle } = market
function encode(data: Buffer) {
  let value = BigInt('0x' + data.toString('hex'))
  let text = ''
  for (; value; value /= 58n) text = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Number(value % 58n)] + text
  return text
}

function pda(...seeds: (string | Buffer)[]) {
  return PublicKey.findProgramAddressSync(['solswap', 'dlmm', ...seeds].map(s => Buffer.from(s)), program)
}
const alice = new PublicKey(release.payer), bob = new PublicKey(100)
const [userSS, userXor, moduleId, other] = [110, 111, 112, 113].map(i => new PublicKey(i))
const position = (owner: PublicKey) => pda('position_v1', pool.toBuffer(), owner.toBuffer(), Buffer.alloc(4), Buffer.alloc(4))
const [pos, bump] = position(alice)
const [closed] = position(bob)
const [array, arrayBump] = pda('bin_array', pool.toBuffer(), Buffer.alloc(4))

function accounts() {
  const state = fixture()
  const add = (key: PublicKey, len: number, bump: number) => {
    const data = Buffer.alloc(len)
    data[0] = 2
    data[1] = bump
    pool.toBuffer().copy(data, 2)
    state.values.set(key.toBase58(), { owner: program.toBase58(), data })
    return data
  }
  const position = add(pos, 954, bump)
  alice.toBuffer().copy(position, 34)
  position.writeBigUInt64LE(5n, 74)
  position.writeBigUInt64LE(100n, 82)
  position.writeBigUInt64LE(200n, 90)
  position.writeBigUInt64LE(2n, 146)
  position.writeUInt16LE(1, 170)
  position.writeBigUInt64LE(5n, 182)
  const bins = add(array, 1254, arrayBump)
  bins.writeBigUInt64LE(50n, 58)
  // Three per-share accumulators, each stored in Q64.
  for (const [i, n] of [1n, 2n, 3n].entries()) bins.writeBigUInt64LE(n, 486 + 16 * i + 8)
  return { ...state, position, bins }
}

function invocation(tag: number, length: number, accounts: PublicKey[], amounts: bigint[] = []) {
  const data = Buffer.alloc(length)
  data[0] = tag
  amounts.forEach((amount, i) => data.writeBigUInt64LE(amount, 1 + 8 * i))
  if (tag === 7 && accounts[1].equals(userSS)) data[17] = 1
  return { programId: program, accounts, data: encode(data) }
}
function transfer(source: PublicKey, destination: PublicKey, amount: number) {
  return { programId: tokenProgram, stackHeight: 2, parsed: { type: 'transfer', info: {
    source: source.toBase58(), destination: destination.toBase58(), amount: String(amount),
  } } }
}
function transaction(id: number, calls: [ReturnType<typeof invocation>, ...ReturnType<typeof transfer>[]][]) {
  const accountKeys = [userSS, userXor, ...vaults, ...fees, reward]
  const postTokenBalances = accountKeys.map((_, accountIndex) => ({
    accountIndex, mint: (accountIndex % 2 ? quote : base).toBase58(),
    uiTokenAmount: { amount: '10000', decimals: accountIndex % 2 ? 9 : 6 },
  }))
  return {
    slot: 250 + id, blockTime: 12345678 + id,
    transaction: { signatures: [encode(Buffer.alloc(64, id))], message: {
      accountKeys, instructions: calls.map(([instruction]) => instruction),
    } },
    meta: { err: null, postTokenBalances, innerInstructions: calls.map(([, ...instructions], index) => ({ index, instructions })) },
  }
}
function ledger() {
  const route = [settings, moduleId, pool, ...vaults, ...fees, oracle]
  const trades = transaction(3, [
    [invocation(7, 52, [alice, userSS, userXor, ...route], [1000000n, 1500000000n]),
      transfer(userSS, vaults[0], 999900), transfer(userSS, fees[0], 100), transfer(vaults[1], userXor, 2000000000)],
    [invocation(7, 52, [bob, userXor, userSS, ...route], [2000000000n, 700000n]),
      transfer(userXor, vaults[1], 2000000000), transfer(vaults[0], userSS, 750000)],
  ])
  const withdrawal = transaction(2, [
    [invocation(3, 9, [bob, pool, closed])],
    [invocation(8, 1, [bob, pool, closed, userSS, userXor, ...fees]),
      transfer(fees[0], userSS, 17), transfer(fees[1], userXor, 2)],
    [invocation(9, 1, [bob, pool, closed, userSS, reward]), transfer(reward, userSS, 31)],
    [invocation(5, 9, [bob, userSS, userXor, pool, closed, ...vaults], [25n]),
      transfer(vaults[0], userSS, 101), transfer(vaults[1], userXor, 102)],
    [invocation(6, 1, [bob, pool, closed])],
  ])
  const deposit = transaction(1, [
    [invocation(3, 9, [alice, pool, pos])],
    [invocation(4, 23, [alice, userSS, userXor, pool, pos, ...vaults], [1000n, 2000n]),
      transfer(userSS, vaults[0], 100), transfer(userXor, vaults[1], 200)],
  ])
  return [trades, withdrawal, deposit]
}

async function run() {
  const service = new IndexerService(config)
  let state = accounts(), rows = ledger(), slot = 256
  let missing = false, duplicate = false, wrongCommitment = false, transactionsRead = 0
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
  const executable = Buffer.alloc(36)
  executable.writeUInt32LE(2, 0)
  PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0].toBuffer().copy(executable, 4)
  const rpc = {
    getGenesisHash: async () => state.genesis,
    getSlot: async () => 255,
    getSignaturesForAddress: async (key: PublicKey, options: { limit: number; before?: string }, commitment: string) => {
      assert.equal(commitment, 'finalized')
      assert.ok([alice, bob, pool, other].some(k => k.equals(key)))
      const signatures = rows.map(tx => ({
        signature: tx.transaction.signatures[0], slot: tx.slot, err: null,
        confirmationStatus: wrongCommitment ? 'confirmed' : 'finalized',
      }))
      if (duplicate) signatures[1] = signatures[0]
      const index = options.before ? signatures.findIndex(row => row.signature === options.before) + 1 : 0
      return signatures.slice(index, index + options.limit)
    },
    getParsedTransactions: async (sigs: string[], options: { commitment: string }) => {
      assert.equal(options.commitment, 'finalized')
      transactionsRead += sigs.length
      return sigs.map(sig => missing ? null : rows.find(row => row.transaction.signatures[0] === sig))
    },
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[], opts: string | { commitment: string }) => {
      assert.equal(typeof opts === 'string' ? opts : opts.commitment, keys[0].equals(program) ? 'confirmed' : 'finalized')
      return { context: { slot }, value: keys.map(key => {
        if (key.equals(program)) return { executable: true, owner: loader, data: executable }
        const item = state.values.get(key.toBase58())
        return item && { ...item, owner: new PublicKey(item.owner), executable: false } || null
      }) }
    },
  }
  Object.assign(service, { connection: rpc })
  await service.verifyMainnetDeployment()
  const app = buildApp(config, service)
  const root = '/api/indexer/v1/'
  const lp = root + 'markets/' + pool + '/liquidity', swaps = root + 'markets/' + pool + '/swaps'
  const wallet = (key: PublicKey) => root + 'accounts/' + key + '/'
  const marketQuery = '?marketKey=' + encodeURIComponent(market.key)
  async function get(url: string, status = 200) {
    const response = await app.inject({ method: 'GET', url })
    assert.equal(response.statusCode, status, response.body.slice(0, 256))
    return response.json()
  }
  try {
    const marketInfo = (await get(root + 'health')).capabilities.spotMarket
    assert.equal(marketInfo.pool, market.address)
    assert.equal(marketInfo.commitment, 'finalized')
    const page = await get(lp)
    assert.equal(page.commitment, 'finalized')
    assert.equal(page.slot, slot)
    assert.equal(page.pool.reserveBaseRaw, (1n << 56n).toString())
    assert.deepEqual(page.events.map((e: { action: string }) => e.action),
      ['close', 'remove', 'claimRewards', 'claimFees', 'open', 'add', 'open'])
    assert.deepEqual(page.events.map((e: { baseRaw: string }) => e.baseRaw), ['0', '101', '31', '17', '0', '100', '0'])
    assert.equal(page.events[1].sharesRaw, '25')
    assert.equal(page.positions.length, 1)
    assert.deepEqual(page.positions[0], { position: pos.toBase58(), wallet: alice.toBase58(), lowerBinId: 0, upperBinId: 0,
      depositedBaseRaw: '100', depositedQuoteRaw: '200', sharesRaw: '5', feeBaseRaw: '7', feeQuoteRaw: '10', rewardSsRaw: '15' })
    assert.equal((await get(wallet(alice) + 'liquidity')).total, 2)
    assert.equal((await get(wallet(bob) + 'liquidity')).positions.length, 0)
    assert.equal((await get(wallet(other) + 'liquidity')).total, 0)
    const fills = await get(swaps)
    assert.deepEqual(fills.swaps.map((s: { side: string }) => s.side), ['buy', 'sell'])
    assert.notEqual(fills.swaps[0].id, fills.swaps[1].id)
    assert.equal(fills.swaps[0].receiveRaw, '750000')
    assert.equal(fills.swaps[0].receiveAmount, 0.75)
    assert.equal(fills.swaps[1].payAmount, 1)
    assert.equal(fills.swaps[1].priceQuote, 2)
    assert.equal((await get(wallet(alice) + 'swaps' + marketQuery)).total, 1)
    assert.equal((await get(wallet(bob) + 'swaps' + marketQuery)).swaps[0].side, 'buy')
    const seen = await verifySpotPages(release, { baseDecimals: 6, quoteDecimals: 9 }, async (url, options) => {
      assert.equal(options?.redirect, 'manual')
      assert.equal(url.origin, release.origin)
      return Response.json(await get(url.pathname + url.search))
    })
    assert.equal(seen.length, 4)
    await assert.rejects(verifySpotPages(release, { baseDecimals: 9, quoteDecimals: 9 },
      async () => Response.json(page)), /Invalid finalized/)
    // A finalized transaction never changes, so every page above together read each of the three once.
    assert.equal(transactionsRead, 3)
    const kept = (service as unknown as { finalizedTransactions: Map<string, unknown> }).finalizedTransactions
    for (let i = 0; i < 1_500; i += 1) kept.set('old' + i, {})
    await get(lp)
    assert.equal(kept.size, 1_000)
    config.marketScanLimit = 1
    const first = await get(lp)
    assert.equal(first.total, 0)
    assert.equal(first.hasMore, true)
    assert.equal(first.nextBefore, rows[0].transaction.signatures[0])
    const next = await get(lp + '?before=' + first.nextBefore)
    assert.equal(next.total, 5)
    config.marketScanLimit = 16
    await get(lp + '?before=' + '2'.repeat(64), 400)
    await get(lp + '?before=' + first.nextBefore + '&before=' + first.nextBefore, 400)
    await get(root + 'markets/' + other + '/swaps', 404)
    await get(wallet(alice) + 'swaps' + marketQuery + '&marketKey=other', 400)
    rows = []
    await get(lp, 503)
    assert.equal((await get(wallet(alice) + 'swaps' + marketQuery)).total, 0)
    // The cases below change transactions that were read before, which a real chain cannot do.
    const forget = () => kept.clear()
    rows = ledger()
    rows[0].meta.postTokenBalances.push(rows[0].meta.postTokenBalances[0])
    forget()
    await get(swaps, 503)
    // A refused page leaves nothing behind.
    rows = ledger()
    assert.equal((await get(swaps)).total, 2)
    wrongCommitment = true
    await get(lp, 503)
    wrongCommitment = false
    duplicate = true
    await get(swaps, 503)
    duplicate = false
    missing = true
    forget()
    await get(lp, 503)
    missing = false
    slot = 100
    await get(swaps, 503)
    slot = 256
    rows[0].meta.postTokenBalances[0].uiTokenAmount.decimals = 9
    forget()
    await get(swaps, 503)
    rows = ledger()
    rows[0].meta.innerInstructions[0].instructions[0].parsed.info.amount = '1'
    forget()
    await get(swaps, 503)
    rows = ledger()
    state.clock.writeBigInt64LE(1n, 32)
    await get(lp, 503)
    state = accounts()
    state.position[74] ^= 1
    await get(lp, 503)
    state = accounts()
    state.values.delete(array.toBase58())
    await get(lp, 503)
    state = accounts()
    state.values.get(pos.toBase58())!.owner = market.baseMint
    await get(lp, 503)
    state = accounts()
    state.pool[34] ^= 1
    await get(lp, 503)
    state = accounts()
    state.values.get(market.baseMint)!.data[45] = 0
    await assert.rejects(service.verifyMainnetDeployment(), /invalid_mainnet_ss_mint/)
    state = accounts()
    state.genesis = SOLANA_TESTNET_GENESIS_HASH
    await get(swaps, 503)
    await get(lp, 503)
    state = accounts()
    const unconfigured = new IndexerService({ ...config, ssMint: null })
    Object.assign(unconfigured, { connection: rpc })
    const off = buildApp({ ...config, ssMint: null }, unconfigured)
    try {
      assert.equal((await off.inject({ method: 'GET', url: lp })).statusCode, 503)
    } finally { await off.close() }
    console.log('Verified finalized SS/XOR market and wallet swaps, LP fees, rewards, exits, cursors, mint precisions and failure handling')
  } finally { await app.close() }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
