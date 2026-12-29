import assert from 'node:assert/strict'
import test from 'node:test'
import timers from 'node:timers/promises'
import { PublicKey, SystemProgram, type Connection } from '@solana/web3.js'
import bs58 from 'bs58'
import { batchEpochPda } from '../batchAuction'
import { SOLANA_MAINNET_GENESIS_HASH, SOLANA_TESTNET_GENESIS_HASH } from '../solanaIdentity'
import { deploymentPairs, TestnetIndexer, verifyTestnet } from '../testnetIndexer'
import type { Market } from '../testnetTrades'
import { testnetApp } from './serve-testnet'

const programs = {
  'solswap-batch-auction': 'J98dxjGy1N5iHtpWzuSue6xNAfRs2QJUqUTTfLhiYjL2',
  'solswap-dlmm': 'F8fHvHoHk43gV1wz6AscpqMQV6sgHVcn7TpfwrJ4rFuh',
}
const mints = {
  ss: '4MsDY4DBKVRB4YrcKwvNWTuspQiGDQXh8nsKhspSnHUe',
  xor: 'AZyApeGQdP3bNUH29rY6fAvvon6WnHt86wybUxXyaB9A',
  usdc: 'fKRADpmGMasARTVMhLRrsHmDnojQPyZURNmFQds1gLe',
  usdt: '8XAzR2yeeRaEHD3GkfxQ95qZbuaaqTPKbJqmK5vVcFSz',
}
const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const rpc = (overrides: Record<string, unknown> = {}) => ({
  getGenesisHash: async () => SOLANA_TESTNET_GENESIS_HASH,
  getSlot: async () => 42,
  getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(() => {
    const data = Buffer.alloc(82)
    data[44] = 9
    data[45] = 1
    return { data, owner: token }
  }),
  ...overrides,
} as unknown as Connection)

test('testnet deployment binds both program addresses and verifies the cluster and mints', async () => {
  const pairs = await deploymentPairs(rpc(), programs, mints)
  assert.deepEqual(pairs.map(pair => [pair.batch.address.toBase58(), pair.dlmm.address.toBase58()]), [
    ['59go3WQeFqBu2GFa6uKgtBuASqHLZys5a4Zfvwv36rrc', 'G5o1TxhLtswrQfCVUgkrH5AivzGkQGaoJbiooTpsUa6X'],
    ['95sy4ATJNTn1T9raEccWd2iRk6eraRNbrQRjEEZFFTZ1', '2AyksyPju1KuTVThbHWd5MQiT932CQ99jnQ4ca4TqBAx'],
    ['GMA1t3TQ29sDXcANLJkjRdZ1a5U9gxTXiCFHFRbfrkQQ', '9phz4yJsgkt88eXwtHSk8WWAnxGqtCWe9yDATdtJhBxj'],
  ])
  await assert.rejects(verifyTestnet(rpc({ getGenesisHash: () => SOLANA_MAINNET_GENESIS_HASH })), /unexpected_testnet_cluster/)
  await assert.rejects(verifyTestnet(rpc({ getSlot: () => 0 })), /unexpected_testnet_cluster/)
  const missing = rpc({ getMultipleAccountsInfo: () => [null] })
  await assert.rejects(deploymentPairs(missing, programs, mints), /invalid_testnet_mint/)
  const sparse = rpc({ getMultipleAccountsInfo: (keys: PublicKey[]) => new Array(keys.length) })
  await assert.rejects(deploymentPairs(sparse, programs, mints), /invalid_testnet_mint/)
  const executable = rpc({ getMultipleAccountsInfo: async (keys: PublicKey[]) =>
    (await rpc().getMultipleAccountsInfo(keys)).map(account => ({ ...account, executable: true })) })
  await assert.rejects(deploymentPairs(executable, programs, mints), /invalid_testnet_mint/)
})

function transaction(market: Market, signature: string) {
  const { program, address, base, quote } = market
  const create = signature.startsWith('create')
  const data = create ? Buffer.concat([Buffer.of(1), base.toBuffer(), quote.toBuffer()]) : Buffer.alloc(52)
  const accounts = Array.from({ length: 8 }, (_, index) => new PublicKey(Buffer.alloc(32, index + 1)))
  accounts[create ? 3 : 5] = address
  if (!create) {
    data[0] = signature === 'liquidity' ? 4 : 7
    data[17] = 1
    data.writeBigUInt64LE(1_000_000_000n, 1)
  }
  const transfer = (from: number, to: number, amount: string) => ({
    programId: token, parsed: { type: 'transfer', info: {
      source: accounts[from].toBase58(), destination: accounts[to].toBase58(), amount,
    } },
  })
  const instructions = create ? [{ programId: SystemProgram.programId, parsed: { type: 'createAccount',
    info: { owner: program.toBase58(), newAccount: address.toBase58() } } }] :
    [transfer(1, 6, '1000000000'), transfer(7, 2, '2000000000')]
  return {
    slot: 42, blockTime: 123, meta: { err: null, innerInstructions: [{ index: 0, instructions }] },
    transaction: { signatures: [signature], message: {
      instructions: [{ programId: program, accounts, data: bs58.encode(data) }],
    } },
  }
}

test('concurrent markets and health checks share only the active cluster verification', async () => {
  const pairs = await deploymentPairs(rpc(), programs, mints)
  let genesis = 0, slots = 0, scans = 0
  const connection = rpc({
    getGenesisHash: async () => ++genesis === 1 ? SOLANA_MAINNET_GENESIS_HASH : SOLANA_TESTNET_GENESIS_HASH,
    getSlot: async () => 40 + ++slots,
    getSignaturesForAddress: (_: PublicKey, options: { minContextSlot: number }) => {
      assert.equal(options.minContextSlot, 42)
      scans++
      return []
    },
  })
  const indexer = new TestnetIndexer(connection, 0)
  const burst = () => [indexer.verify(), ...pairs.map(pair => indexer.history(pair))]
  await Promise.all(burst().map(request => assert.rejects(request, /unexpected_testnet_cluster/)))
  assert.deepEqual([genesis, slots, scans], [1, 1, 0])
  await Promise.all(burst())
  assert.deepEqual([genesis, slots, scans], [2, 2, 6])
  assert.equal((await indexer.verify()).latestSlot, 43)
})

test('a refresh packs misses around shared transactions without changing the pool order', async t => {
  const waits: number[] = []
  t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms) })
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  const batches: string[][] = []
  const shared = ['s1', 's2', 's3']
  const pool = ['s1', 'p1', 's2', 'p2', 's3', 'p3', 'p4']
  let initial = true
  const indexer = new TestnetIndexer(rpc({
    getSlot: () => initial ? 42 : 35,
    getSignaturesForAddress: (address: PublicKey, options: { minContextSlot: number }) => {
      assert.equal(options.minContextSlot, 42)
      const batch = address.equals(pair.batch.address)
      const keys = initial ? [] : batch ? shared : pool
      return [...keys, batch ? 'createMarket' : 'createPool'].map(signature => ({ signature, slot: 42 }))
    },
    getParsedTransactions: (keys: string[]) => {
      batches.push(keys)
      return keys.map(key => transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key)).reverse()
    },
  }), 0)
  await indexer.history(pair)
  initial = false
  const result = await indexer.history(pair)
  assert.deepEqual(result.trades.map(trade => trade.signature), pool)
  assert.equal((await indexer.history(pair)).trades, result.trades)
  assert.deepEqual(batches, [['createMarket'], ['createPool'], ['s1', 's2'], ['s3'], ['p1', 'p2'], ['p3', 'p4']])
  assert.deepEqual(waits, batches.map(() => 2500))
})

test('backfill stops at a shared pool creation without fetching older transactions', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  const batches: string[][] = []
  const indexer = new TestnetIndexer(rpc({
    getSignaturesForAddress: (address: PublicKey) =>
      [{ signature: 'createPool' }, { signature: address.equals(pair.batch.address) ? 'createMarket' : 'older' }],
    getParsedTransactions: (keys: string[]) => {
      batches.push(keys)
      return keys.map(key => transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key))
    },
  }), 0)
  const result = await indexer.history(pair)
  assert.equal(result.complete, true)
  assert.deepEqual(result.trades, [])
  assert.deepEqual(batches, [['createPool', 'createMarket']])
})

test('shared transactions are read once, decoded for both routes and grouped for epoch reads', async t => {
  const waits: number[] = []
  t.mock.method(timers, 'setTimeout', async (ms: number) => { waits.push(ms) })
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  const { program, address } = pair.batch
  const epochs = new Map<string, Buffer>()
  const keys = ['6', '5', '4', '3', '2', '1']
  const slot = (signature: string) => 42 + Math.ceil((Number(signature) || 0) / 2)
  const batches: string[][] = []
  const accountReads: number[] = []
  function routed(signature: string) {
    if (signature === 'createMarket') return transaction(pair.batch, signature)
    if (signature === 'createPool') return transaction(pair.dlmm, signature)
    const swap = transaction(pair.dlmm, signature)
    const epoch = BigInt(signature)
    const key = batchEpochPda(program, address, epoch)
    const data = Buffer.alloc(98)
    data[0] = data[42] = 1
    address.toBuffer().copy(data, 2)
    data.writeBigUInt64LE(epoch, 34)
    data.writeBigUInt64LE(2n, 58)
    data.writeBigUInt64LE(1_000_000_000n, 90)
    epochs.set(key.toBase58(), data)
    const clear = transaction(pair.batch, 'createEpoch')
    const ix = clear.transaction.message.instructions[0]
    ix.data = bs58.encode(Buffer.concat([Buffer.of(7), data.subarray(34, 42)]))
    ix.accounts[2] = address
    ix.accounts[4] = key
    const group = clear.meta.innerInstructions[0]
    group.index = 1
    group.instructions = [{ programId: SystemProgram.programId, parsed: { type: 'createAccount',
      info: { owner: program.toBase58(), newAccount: key.toBase58() } } }]
    swap.transaction.message.instructions.push(ix)
    swap.meta.innerInstructions.push(group)
    return swap
  }
  const connection = rpc({
    getSignaturesForAddress: (market: PublicKey) => {
      const creation = market.equals(address) ? 'createMarket' : 'createPool'
      return [...keys, creation, '0', 'neverFetched'].map(signature => ({ signature, slot: slot(signature), blockTime: 123 }))
    },
    getParsedTransactions: (batch: string[], options: unknown) => {
      assert.deepEqual(options, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })
      batches.push(batch)
      return batch.map(key => ({ ...routed(key), slot: slot(key) })).reverse()
    },
    getMultipleAccountsInfo: (accounts: PublicKey[], commitment: string) => {
      assert.equal(commitment, 'finalized')
      accountReads.push(accounts.length)
      return accounts.map(key => ({ owner: program, data: epochs.get(key.toBase58()) }))
    },
  })
  const result = await new TestnetIndexer(connection, 0).history(pair)
  assert.equal(result.complete, true)
  assert.deepEqual(result.trades.map(trade => trade.id), [
    '6:1', '5:1', '6:0', '5:0', '4:1', '3:1', '4:0', '3:0', '2:1', '1:1', '2:0', '1:0',
  ])
  assert.deepEqual(batches, [['6', '5'], ['4', '3'], ['2', '1'], ['createMarket', '0'], ['createPool']])
  assert.deepEqual(accountReads, [6])
  assert.deepEqual(waits, batches.map(() => 2500))
})

test('a partial archive is re-read and conflicting finalized metadata never becomes a checkpoint', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  let mode = 'partial'
  let reads = 0
  const connection = rpc({
    getSignaturesForAddress: (market: PublicKey, { before }: { before?: string }) => {
      if (before) return []
      const dlmm = market.equals(pair.dlmm.address)
      return [{ signature: 'shared', slot: dlmm && mode === 'slot' ? 43 : 42,
        blockTime: dlmm && mode === 'time' ? 124 : 123 }]
    },
    getParsedTransactions: () => {
      reads++
      const tx = transaction(pair.dlmm, 'shared')
      if (mode === 'extra') return [tx, tx]
      if (mode === 'wrong') tx.transaction.signatures[0] = 'another'
      return [tx]
    },
  })
  const indexer = new TestnetIndexer(connection, 0)
  const partial = await indexer.history(pair)
  assert.equal(partial.complete, false)
  assert.equal(partial.trades.length, 1)
  for (mode of ['slot', 'time', 'extra', 'wrong']) {
    await assert.rejects(indexer.history(pair), /missing_finalized_transaction/)
  }
  mode = 'partial'
  assert.equal((await indexer.history(pair)).complete, false)
  assert.equal(reads, 6)
  connection.getSignaturesForAddress = async () => { throw new Error('429') }
  await assert.rejects(indexer.history(pair), /429/)
})

test('invalid pages and conflicting checkpoint metadata leave the previous history intact', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  const head = { signature: 'failed', slot: 43, blockTime: 125, err: {} }
  const initial = [head, { signature: 'createMarket', slot: 42 }]
  let page: unknown = initial
  const indexer = new TestnetIndexer(rpc({
    getSignaturesForAddress: (address: PublicKey, { before }: { before?: string }) => {
      if (address.equals(pair.dlmm.address)) return [{ signature: 'createPool', slot: 42 }]
      return before ? [head] : page
    },
    getParsedTransactions: (keys: string[]) => keys.map(key =>
      transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key)),
  }), 0)
  const original = await indexer.history(pair)
  for (page of [null, Array(33).fill(head)]) {
    await assert.rejects(indexer.history(pair), /invalid_finalized_page/)
  }
  for (const change of [{ signature: 1 }, { slot: -1 }, { slot: 1.2 }, { blockTime: NaN }]) {
    page = [{ ...head, ...change }]
    await assert.rejects(indexer.history(pair), /invalid_finalized_signature/)
  }
  for (const change of [{ slot: 44 }, { blockTime: 124 }, { err: null }]) {
    page = [{ ...head, ...change }]
    await assert.rejects(indexer.history(pair), /conflicting_market_checkpoint/)
  }
  page = [{ ...head, signature: 'new', slot: 42 }]
  await assert.rejects(indexer.history(pair), /invalid_finalized_signature/)
  page = [head]
  assert.equal((await indexer.history(pair)).trades, original.trades)
})

test('both routes must agree on the success of a shared finalized transaction', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  for (const batchFailed of [true, false]) {
    const indexer = new TestnetIndexer(rpc({
      getSignaturesForAddress: (address: PublicKey) => {
        const batch = address.equals(pair.batch.address)
        return [{ signature: 'shared', err: batch === batchFailed ? {} : null },
          { signature: batch ? 'createMarket' : 'createPool', err: null }]
      },
      getParsedTransactions: (keys: string[]) => keys.map(key =>
        transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key)),
    }), 0)
    await assert.rejects(indexer.history(pair), /conflicting_market_checkpoint/)
  }
})

test('refresh rejects a conflicting batch head or an overlap with same-slot history', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  const batchHead = { signature: 'createMarket', slot: 42, blockTime: 123, err: null }
  const original = ['a', 'b', 'createPool'].map(signature => ({ signature, slot: 42, err: null }))
  let pool: unknown = original
  const indexer = new TestnetIndexer(rpc({
    getSignaturesForAddress: (address: PublicKey) => address.equals(pair.batch.address) ? [batchHead] : pool,
    getParsedTransactions: (keys: string[]) => keys.map(key =>
      transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key)),
  }), 0)
  const first = await indexer.history(pair)
  for (const change of [{ err: {} }, { slot: 43 }, { blockTime: 124 }]) {
    pool = [{ ...batchHead, ...change }, ...original]
    await assert.rejects(indexer.history(pair), /conflicting_market_checkpoint/)
  }
  pool = [original[1], original[0]]
  await assert.rejects(indexer.history(pair), /repeated_market_signature/)
  pool = [{ signature: 'c', slot: 42 }, ...original]
  const recovered = await indexer.history(pair)
  assert.deepEqual(recovered.trades.map(trade => trade.signature), ['c', 'a', 'b'])
  assert.equal(recovered.trades[1], first.trades[0])
})

test('backfill crosses failed and liquidity-only pages, then refreshes only newer signatures', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  let refresh = false
  const fetched: string[] = []
  const pages: Record<string, string[]> = { failed: ['liquidity'], liquidity: ['old', 'older', 'createPool'] }
  const connection = rpc({
    getSignaturesForAddress: (address: PublicKey, { before }: { before?: string }, commitment: string) => {
      assert.equal(commitment, 'finalized')
      const keys = address.equals(pair.batch.address) ? ['createMarket'] :
        before ? pages[before] : refresh ? ['new', 'failed'] : ['failed']
      return keys.map(signature => ({ signature, err: signature === 'failed' ? {} : null }))
    },
    getParsedTransactions: (keys: string[]) => {
      fetched.push(...keys)
      return keys.map(key => transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key)).reverse()
    },
  })
  const indexer = new TestnetIndexer(connection, 0)
  const [first, concurrent] = await Promise.all([indexer.history(pair), indexer.history(pair)])
  assert.deepEqual(first, concurrent)
  assert.equal(first.complete, true)
  assert.deepEqual(first.trades.map(t => t.signature), ['old', 'older'])
  assert.deepEqual(fetched, ['createMarket', 'liquidity', 'old', 'older', 'createPool'])
  refresh = true
  fetched.length = 0
  const next = await indexer.history(pair)
  assert.equal(next.complete, true)
  assert.deepEqual(next.trades.map(t => t.signature), ['new', 'old', 'older'])
  assert.deepEqual(fetched, ['new'])
  connection.getSignaturesForAddress = async () => { throw new Error('429 Too Many Requests') }
  const cached = await indexer.history(pair)
  assert.deepEqual(cached, { ...next, stale: true })
  connection.getGenesisHash = async () => SOLANA_MAINNET_GENESIS_HASH
  await assert.rejects(indexer.history(pair), /unexpected_testnet_cluster/)
})

test('a snapshot shares immutable trades and refreshes only after the full TTL', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  let now = 10_990
  t.mock.method(Date, 'now', () => now)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  const limits: number[] = []
  let outage = false
  let batches = 0
  const connection = rpc({
    getSignaturesForAddress: (address: PublicKey, { limit }: { limit: number }) => {
      if (outage) throw new Error('429 Too Many Requests')
      limits.push(limit)
      const keys = address.equals(pair.batch.address) ? ['createMarket'] : ['swap', 'createPool']
      return keys.map(signature => ({ signature, err: null }))
    },
    getParsedTransactions: (keys: string[]) => {
      batches++
      return keys.map(key => transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key))
    },
  })
  const indexer = new TestnetIndexer(connection, 1000)
  const first = await indexer.history(pair)
  assert.equal(first.trades[0].route, 'dlmm')
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.trades) && Object.isFrozen(first.trades[0]))
  now += 999
  assert.equal(await indexer.history(pair), first)
  assert.deepEqual(limits, [1000, 1000])
  now++
  const fresh = await indexer.history(pair)
  assert.notEqual(fresh, first)
  assert.equal(fresh.trades, first.trades)
  assert.deepEqual(limits, [1000, 1000, 32, 32])
  assert.equal(batches, 2)
  outage = true
  now--
  await assert.rejects(indexer.history(pair), /429/)
  now++
  now += 300_000
  assert.deepEqual(await indexer.history(pair), { ...fresh, stale: true })
  now++
  await assert.rejects(indexer.history(pair), /429/)
})

test('HTTP uses the fresh sync timestamp and stale flag even when trades are unchanged', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  let outage = false
  const connection = rpc({
    getSignaturesForAddress: (address: PublicKey) => {
      if (outage) throw new Error('429 Too Many Requests')
      return [{ signature: address.equals(pair.batch.address) ? 'createMarket' : 'createPool' }]
    },
    getParsedTransactions: (keys: string[]) =>
      keys.map(key => transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key)),
  })
  const oldTtl = process.env.CACHE_TTL_MS
  process.env.CACHE_TTL_MS = '1000'
  t.after(() => {
    if (oldTtl === undefined) delete process.env.CACHE_TTL_MS
    else process.env.CACHE_TTL_MS = oldTtl
  })
  const app = testnetApp(connection, [pair])
  t.after(() => app.close())
  const read = async () => {
    const response = await app.inject('/api/indexer/v1/markets/' + pair.batch.address.toBase58() + '/trades')
    assert.equal(response.statusCode, 200)
    assert.match(response.headers['content-type']!, /^application\/json/)
    return response.json()
  }
  const first = await read()
  assert.equal(first.complete, true)
  assert.deepEqual(await read(), first)
  now += 1000
  const next = await read()
  assert.deepEqual(next, { ...first, syncedAt: first.syncedAt + 1 })
  outage = true
  now += 1000
  assert.deepEqual(await read(), { ...next, stale: true })
  outage = false
  assert.deepEqual(await read(), { ...next, syncedAt: next.syncedAt + 1 })
})

test('HTTP reuses only the current immutable timeline and limits cached bytes', async t => {
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  const app = testnetApp(rpc(), [pair])
  t.after(() => app.close())
  let encodes = 0
  const timeline = (value: string) => Object.freeze([Object.freeze({
    toJSON() { encodes++; return { value } },
  })])
  let history = { syncedAt: 10, stale: false, trades: timeline('first') }
  t.mock.method(TestnetIndexer.prototype, 'history', async () => history)
  async function read(value: string) {
    const response = await app.inject('/api/indexer/v1/markets/' + pair.batch.address.toBase58() + '/trades')
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), { ...history, trades: [{ value }] })
  }
  await read('first')
  await read('first')
  history = { ...history, syncedAt: 11 }
  await read('first')
  history = { ...history, stale: true }
  await read('first')
  assert.equal(encodes, 1)
  history = { ...history, stale: false, trades: timeline('new') }
  await read('new')
  assert.equal(encodes, 2)
  const large = '€'.repeat(700_000)
  history = { ...history, trades: timeline(large) }
  await read(large)
  await read(large)
  assert.equal(encodes, 4)
})

test('a busy refresh pages through to the checkpoint and a failed scan cannot replace it', async t => {
  t.mock.method(timers, 'setTimeout', async () => undefined)
  const [pair] = await deploymentPairs(rpc(), programs, mints)
  let mode = 'initial'
  const cursors: Array<[string | undefined, number]> = []
  const connection = rpc({
    getSignaturesForAddress: (address: PublicKey, { before, limit }: { before?: string; limit: number }) => {
      if (address.equals(pair.batch.address)) return mode === 'lost' ? [] : [{
        signature: 'createMarket', confirmationStatus: mode === 'unfinalized' ? 'confirmed' : 'finalized',
      }]
      cursors.push([before, limit])
      const keys = mode === 'initial' ? ['old', 'createPool'] : before ? ['old'] : ['new', 'failed']
      return keys.map(signature => ({ signature, err: signature === 'failed' ? {} : null }))
    },
    getParsedTransactions: (keys: string[]) => keys.map(key => {
      const tx = transaction(key === 'createMarket' ? pair.batch : pair.dlmm, key)
      if (mode === 'corrupt') tx.slot = -1
      return tx
    }),
  })
  const indexer = new TestnetIndexer(connection, 0)
  const first = await indexer.history(pair)
  assert.deepEqual(first.trades.map(trade => trade.signature), ['old'])
  mode = 'lost'
  await assert.rejects(indexer.history(pair), /lost_market_checkpoint/)
  mode = 'unfinalized'
  await assert.rejects(indexer.history(pair), /invalid_finalized_signature/)
  assert.equal(cursors.length, 1, 'stop before reading a second market after losing the first')
  mode = 'corrupt'
  await assert.rejects(indexer.history(pair), /missing_finalized_transaction/)
  mode = 'recovered'
  const latest = await indexer.history(pair)
  assert.deepEqual(cursors.slice(-2), [[undefined, 32], ['failed', 1000]])
  assert.deepEqual(latest.trades.map(trade => trade.signature), ['new', 'old'])
  assert.equal(latest.trades[1], first.trades[0])
  assert.equal(first.trades.length, 1)
})

test('HTTP exposes testnet identity, restricts markets and labels a pruned archive incomplete', async t => {
  const connection = rpc({ getSignaturesForAddress: () => [] })
  const pairs = await deploymentPairs(connection, programs, mints)
  const app = testnetApp(connection, pairs)
  t.after(() => app.close())
  const health = await app.inject('/api/indexer/v1/health')
  assert.equal(health.statusCode, 200)
  assert.equal(health.json().serviceId, 'solswap-indexer-testnet')
  assert.equal(health.json().genesisHash, SOLANA_TESTNET_GENESIS_HASH)
  assert.equal(health.json().capabilities.routePrograms.dlmm, programs['solswap-dlmm'])
  const url = (address: string) => '/api/indexer/v1/markets/' + address + '/trades'
  assert.equal((await app.inject(url(mints.ss))).statusCode, 404)
  const response = await app.inject(url(pairs[0].batch.address.toBase58()))
  assert.equal(response.statusCode, 200)
  const history = response.json()
  assert.equal(history.marketKey, mints.ss + '::' + mints.xor)
  assert.equal(history.poolAddress, pairs[0].dlmm.address.toBase58())
  assert.equal(history.complete, false)
  assert.deepEqual(history.trades, [])
})
