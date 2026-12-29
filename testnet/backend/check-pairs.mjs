import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { database } from './check-history.mjs'
import worker from './dist/server/index.js'

const origin = 'https://test.solswap.io'
const api = origin + '/api/indexer/v1'
const archive = JSON.parse(readFileSync('deployment/previous-testnet.json'))
const setup = JSON.parse(readFileSync('deployment/pair-setup.json'))
const mints = JSON.parse(readFileSync('deployment/mints.json'))

export async function verifyPairs(DB, hosted = false) {
  const get = async path => {
    const url = api + path
    const response = hosted ? await fetch(url) : await worker.fetch(new Request(url), {DB})
    const data = await response.json()
    assert([200,202].includes(response.status),path+' '+response.status+' '+data.error)
    return data
  }
  const info = await get('/service-info')
  assert.equal(info.spotMarkets.length,4)
  assert.equal(info.previousTestnet.markets.length,4)
  const seen = new Set()
  for (const {symbol,marketKey,poolAddress} of info.spotMarkets) {
    const mint = mints[symbol.toLowerCase()]
    assert.equal(marketKey,mint+'::'+mints.xor)
    const path = '/markets/'+poolAddress
    const listing = setup[symbol.toLowerCase()]
    assert.equal(poolAddress,listing?.pool ?? '43PudznPwdUuCrPhoYaeiNymWdZYGGiuJSD5D5TDHLGZ')
    const overview = await get(path+'/overview')
    assert(overview.assetMint===mint && overview.marketKey===marketKey && overview.currentPriceQuote>0)
    let history, scanned = 0, attempts = 0
    do {
      history = await get(path+'/trades')
      if (history.pending) {
        assert(++attempts<500 && !history.trades)
        assert(history.scanned>scanned || (history.stage==='directions' && history.scanned===scanned))
        scanned = history.scanned
        if (hosted) await new Promise(resolve=>setTimeout(resolve,1000))
      }
    } while (history.pending)
    assert(history.complete && !history.stale && !history.archived && history.scanned>=5)
    assert(history.poolAddress===poolAddress && history.marketKey===marketKey)
    assert.equal(history.genesisHash,archive.genesisHash)
    assert.equal(history.commitment,'finalized')
    for (const trade of history.trades) {
      assert(['buy','sell'].includes(trade.side))
      assert(!seen.has(trade.id) && trade.qty>0 && trade.notionalQuote>0 && trade.route==='dlmm')
      seen.add(trade.id)
    }
    if (listing) {
      const liq = await get(path+'/liquidity')
      assert.equal(liq.marketKey,marketKey)
      assert.equal(liq.marketAddress,poolAddress)
      if (!liq.hasMore) assert(!!liq.events.find(e=>e.action==='add'))
      assert.equal((await get(path+'/swaps')).marketKey,marketKey)
      assert.equal((await get(path+'/candles?interval=1h')).marketKey,marketKey)
    }
    // Exercise a pre-direction checkpoint without changing any public rows.
    if (!hosted && listing && history.trades.length && history.scanned<=14) {
      const withoutSide=history.trades.map(({side,...trade})=>trade)
      await DB.prepare('UPDATE pool_history SET trades=? WHERE pool=? AND scanned=?')
        .bind(JSON.stringify(withoutSide),poolAddress,history.scanned).run()
      const pending=await get(path+'/trades')
      assert(pending.pending && pending.stage==='directions' && !pending.trades)
      assert.deepEqual((await get(path+'/trades')).trades,history.trades)
    }
    const old = archive.markets.find(row=>row.symbol===symbol)
    const earlier = await get('/markets/'+old.poolAddress+'/trades')
    assert(earlier.archived && earlier.complete && earlier.marketKey!==marketKey && earlier.syncedAt===archive.syncedAt)
    assert.deepEqual(earlier.trades,old.trades)
    assert.equal(earlier.poolAddress,old.poolAddress)
    for (const trade of earlier.trades) {
      assert(trade.route==='batch' ? trade.side==null : ['buy','sell'].includes(trade.side))
      assert(!seen.has(trade.id))
      seen.add(trade.id)
    }
    const volume = trades => trades.reduce((n,t)=>n+Math.round(t.notionalQuote*1e9),0)/1e9
    console.log(symbol,history.scanned,'records',history.trades.length,'live trades',volume(history.trades),'XOR',
      earlier.trades.length,'earlier trades',volume(earlier.trades),'previous XOR')
  }
}

if (process.argv.includes('--live-pairs')) await verifyPairs(database())
if (process.argv.includes('--public-pairs')) await verifyPairs(null,true)
