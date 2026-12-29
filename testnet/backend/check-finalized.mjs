import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import worker from './dist/server/index.js'

const data=JSON.parse(readFileSync('deployment/ss-xor-history.json'))
const rows=data.transactions
const origin='https://test.solswap.io'
const url=origin+'/api/indexer/v1/markets/'+data.pool
assert.equal(data.genesisHash,'4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY')
assert.equal(data.pool,'43PudznPwdUuCrPhoYaeiNymWdZYGGiuJSD5D5TDHLGZ')
assert.equal(new Set(rows.map(row=>row.signature)).size,rows.length)
const ids=new Set()
for(const [i,row] of rows.entries()){
  assert(!i||rows[i-1].slot>=row.slot)
  assert(Number.isSafeInteger(row.timestamp)&&row.timestamp>0)
  for (const event of [...row.events,...row.fills]){
    const key=row.signature+':'+event.instruction
    assert(!ids.has(key))
    ids.add(key)
  }
}
const realFetch=globalThis.fetch
// Historical trade lookups need a fresh genesis/health check but no old RPC transactions.
globalThis.fetch=async(endpoint,init)=>{
  assert.equal(String(endpoint),'https://solana-testnet-rpc.publicnode.com')
  const body=JSON.parse(init.body)
  assert(['getGenesisHash','getSlot'].includes(body.method))
  return Response.json({jsonrpc:'2.0',id:body.id,result:body.method==='getSlot'?rows[0].slot+12:data.genesisHash})
}
try{
  let matched=0
  for(const offset of [0,60,146,995,1240,1437,rows.length-10,rows.length-1]){
    const response=await worker.fetch(new Request(url+'/swaps?before='+rows[offset].signature))
    const actual=await response.json()
    assert.equal(response.status,200,JSON.stringify(actual).slice(0,100))
    const page=rows.slice(offset+1,offset+11)
    const expected=page.flatMap(row=>row.fills.map(fill=>[row.signature,row.slot,row.timestamp,fill.wallet,
      fill.instruction,fill.side,fill.payRaw,fill.receiveRaw]))
    assert.equal(actual.scanned,page.length)
    assert.equal(actual.nextBefore,offset+11<rows.length?page.at(-1).signature:null)
    assert.equal(actual.hasMore,!!actual.nextBefore)
    assert.deepEqual(actual.swaps.map(t=>[t.signature,t.slot,t.timestamp,t.wallet,t.instruction,t.side,t.payRaw,t.receiveRaw]),expected)
    matched+=expected.length
  }
  assert(matched>=10)
  console.log('Checked stored history, swap directions, empty pages and final cursor',rows.length,ids.size)
}finally{globalThis.fetch=realFetch}
