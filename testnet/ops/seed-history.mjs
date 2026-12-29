// Node 24. Prepare or refresh an SS/XOR SQLite checkpoint in an isolated
// directory. This script never starts the scheduler or reads credentials.
// Usage: node ops/seed-history.mjs /path/to/isolated/state
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { openDatabase } from './service.mjs'

const pool = '43PudznPwdUuCrPhoYaeiNymWdZYGGiuJSD5D5TDHLGZ'
const publicSource = 'https://solana-testnet-rpc.publicnode.com'
const url = 'https://test.solswap.io/api/indexer/v1/markets/' + pool + '/trades'
const genesis = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'
const allowed = new Set(['getGenesisHash', 'getSlot', 'getSignaturesForAddress', 'getTransaction'])
const original = globalThis.fetch
const directory = process.argv[2]
if (!directory || process.argv.length !== 3 || (process.env.STATE_DIRECTORY &&
    resolve(directory) === resolve(process.env.STATE_DIRECTORY))) throw Error('use_isolated_directory')
mkdirSync(directory, { recursive: true, mode: 0o700 })
const db = openDatabase(directory)
try {
  globalThis.fetch = (target, init) => {
    assert.equal(String(target), publicSource)
    assert.equal(init.method, 'POST')
    const body = JSON.parse(init.body)
    for (const call of [body].flat()) assert(allowed.has(call.method))
    return original(target, { ...init, redirect: 'error' })
  }
  const worker = (await import('../backend/dist/server/index.js')).default
  let scanned = 0
  for (let round = 0; ; round++) {
    assert(round < 500, 'history scan limit')
    const response = await worker.fetch(new Request(url), { DB: db.DB })
    const data = await response.json()
    if (response.status === 202) {
      assert(data.pending && !data.trades && data.scanned > scanned)
      scanned = data.scanned
      await pause(250)
      continue
    }
    assert.equal(response.status, 200, data.error)
    assert(data.complete && !data.stale && data.poolAddress === pool && data.scanned >= scanned)
    assert.equal(data.commitment, 'finalized')
    assert.equal(data.genesisHash, genesis)
    assert.equal(new Set(data.trades.map(t => t.id)).size, data.trades.length)
    assert(data.trades.every((t, i) => (i === 0 || t.slot <= data.trades[i - 1].slot) &&
      ['buy', 'sell'].includes(t.side) && t.qty > 0 && t.notionalQuote > 0 &&
      t.priceQuote === t.notionalQuote / t.qty))
    const head = await db.DB.prepare('SELECT scanned, slot, signature FROM pool_history WHERE pool=? ORDER BY scanned DESC LIMIT 1')
      .bind(pool).first()
    assert.equal(head.scanned, data.scanned)
    console.log(JSON.stringify({ pool, scanned: head.scanned, slot: head.slot, fills: data.trades.length }))
    break
  }
} finally {
  globalThis.fetch = original
  db.close()
}
