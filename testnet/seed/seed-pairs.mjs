// Run under Node 24 from the Solswap release workspace. This replays only
// finalized, read-only public testnet history through the bundled indexer.
import assert from 'node:assert/strict'
import { copyFileSync, constants, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../ops/service.mjs'
import pairs from '../backend/deployment/pair-setup.json' with {type:'json'}
import previous from './baseline.json' with {type:'json'}

const archive = 'https://api.testnet.solana.com'
const primary = 'https://solana-testnet-rpc.publicnode.com'
const genesis = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'
const realFetch = globalThis.fetch
const allowed = new Set(['getGenesisHash','getSlot','getSignaturesForAddress','getTransaction'])
const known = new Map()
let next = 0
async function lookup(call) {
  assert(allowed.has(call.method))
  if (call.method === 'getSignaturesForAddress') {
    assert(Object.values(pairs).some(p => p.pool === call.params[0]))
    assert.equal(call.params[1].commitment, 'finalized')
  }
  if (call.method === 'getTransaction') {
    assert.equal(call.params[1].commitment, 'finalized')
    assert(known.has(call.params[0]))
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const url = call.method === 'getTransaction' && known.get(call.params[0]) > 481285000 && !attempt
      ? primary : archive
    if (url === archive) {
      const earliest = Math.max(Date.now(), next)
      next = earliest + 460
      await delay(earliest - Date.now())
    }
    const r = await realFetch(url,{method:'POST',headers:{'Content-Type':'application/json'},redirect:'error',
      body:JSON.stringify(call),signal:AbortSignal.timeout(10000)})
    if (r.status === 429 || r.status >= 500) {
      console.log('retry',call.method,r.status,attempt,url)
      await delay(2000 * (attempt + 1))
      continue
    }
    assert(r.ok, String(r.status))
    const {result,error} = await r.json()
    if ((error || !result) && url === primary) continue
    assert(!error, JSON.stringify(error))
    if (call.method === 'getGenesisHash') assert.equal(result,genesis)
    if (call.method === 'getSignaturesForAddress') {
      for (const row of result) {
        assert.equal(row.confirmationStatus,'finalized')
        known.set(row.signature,row.slot)
      }
    }
    if (call.method === 'getTransaction') {
      assert.equal(result.transaction.signatures[0],call.params[0])
      assert.equal(result.slot,known.get(call.params[0]))
    }
    return {jsonrpc:'2.0',id:call.id,result}
  }
  throw Error('testnet_rpc_unavailable')
}

const dir = mkdtempSync(join(tmpdir(),'solswap-pairs-'))
let db
try {
  db = openDatabase(dir)
  globalThis.fetch = async (target,init) => {
    assert([primary, archive].includes(String(target)))
    assert.equal(init.method,'POST')
    const payload = JSON.parse(init.body)
    let answer
    try {
      answer = Array.isArray(payload) ? await Promise.all(payload.map(lookup)) : await lookup(payload)
    } catch (error) { console.error(error.message.slice(0,120)); throw error }
    return Response.json(answer)
  }
  const worker = (await import('../backend/dist/server/index.js')).default
  for (const symbol of ['usdt','usdc','kusd']) {
    const {pool,receipts} = pairs[symbol]
    const rows = (await lookup({jsonrpc:'2.0',id:1,method:'getSignaturesForAddress',
      params:[pool,{commitment:'finalized',limit:1000}]})).result
    assert(rows.length < 1000 && rows.length >= 7)
    for (const [i,receipt] of receipts.entries()) {
      const row = rows.at(-1-i)
      assert.equal(row.signature,receipt.signature)
      assert.equal(row.err,null)
    }
    const prior = previous[symbol.toUpperCase()]
    assert(prior.complete && !prior.stale && prior.poolAddress === pool && prior.genesisHash === genesis)
    let history
    for (let i = 0; i < 75; i++) {
      const res = await worker.fetch(new Request('https://test.solswap.io/api/indexer/v1/markets/'+pool+'/trades'),{DB:db.DB})
      history = await res.json()
      if (res.status === 202) continue
      assert.equal(res.status,200,history.error)
      break
    }
    assert(history.complete && !history.stale && history.commitment === 'finalized')
    assert.equal(history.scanned,rows.length)
    assert.equal(history.genesisHash,genesis)
    assert.equal(history.poolAddress,pool)
    assert.equal(new Set(history.trades.map(t=>t.id)).size, history.trades.length)
    assert.deepEqual(history.trades.slice(-prior.trades.length),prior.trades)
    const head = await db.DB.prepare('SELECT slot,signature FROM pool_history WHERE pool=? ORDER BY scanned DESC LIMIT 1')
      .bind(pool).first()
    assert.equal(head.slot,rows[0].slot)
    assert.equal(head.signature,rows[0].signature)
    console.log(symbol.toUpperCase(), {scanned:history.scanned,fills:history.trades.length,slot:head.slot})
  }
  db.close()
  db = null
  copyFileSync(join(dir,'indexer.sqlite'), new URL('./stable-pairs.sqlite', import.meta.url), constants.COPYFILE_EXCL)
} finally {
  globalThis.fetch = realFetch
  db?.close()
  rmSync(dir,{recursive:true,force:true})
}
