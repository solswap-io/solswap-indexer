// Local SQLite adapter for testing the Worker with its deployed schema.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import worker from './dist/server/index.js'

export function database() {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync('drizzle/0000_pool_history.sql','utf8'))
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql)
      return {
        bind(...args) {
          return {
            first: async () => statement.get(...args) ?? null,
            all: async () => ({ results:statement.all(...args) }),
            run: async () => ({ meta:statement.run(...args) }),
          }
        },
      }
    },
  }
}

export async function verifyHistory(DB) {
  const base = 'https://test.solswap.io/api/indexer/v1/markets/'
  const pool = '43PudznPwdUuCrPhoYaeiNymWdZYGGiuJSD5D5TDHLGZ'
  const request = (address = pool) => worker.fetch(new Request(base + address + '/trades'),{DB})
  assert.equal((await request('11111111111111111111111111111111')).status,404)
  let scanned = 0
  for (;;) {
    const response = await request()
    const data = await response.json()
    if (response.status === 202) {
      assert(data.pending && !data.trades && data.scanned > scanned)
      scanned = data.scanned
      continue
    }
    assert.equal(response.status,200,JSON.stringify(data.error))
    assert.equal(data.complete,true)
    assert.equal(data.commitment,'finalized')
    assert.equal(data.poolAddress,pool)
    assert(data.scanned >= scanned)
    assert.equal(data.trades.length,new Set(data.trades.map(t => t.id)).size)
    for (const [i,t] of data.trades.entries()) {
      assert(t.qty > 0 && t.notionalQuote > 0 && t.priceQuote === t.notionalQuote / t.qty)
      assert(i === 0 || data.trades[i-1].slot >= t.slot)
    }
    assert.deepEqual((await (await request()).json()).trades,data.trades)
    console.log('Verified', data.scanned, 'finalized pool records and',data.trades.length,'swaps')
    return data
  }
}

if (process.argv.includes('--live-stats')) await verifyHistory(database())
