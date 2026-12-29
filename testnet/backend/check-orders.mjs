import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import worker from './dist/server/index.js'
const db = new DatabaseSync(':memory:')
db.exec(readFileSync('drizzle/0002_order_tick.sql','utf8'))
db.exec(readFileSync('drizzle/0003_order_discovery.sql','utf8'))
const DB = { prepare(sql) {return {bind(...args) {return {first:async()=>db.prepare(sql).get(...args)}}}} }
const origin = 'https://test.invalid'
const check = (init={}, suffix='', env={}) => worker.fetch(new Request(origin+'/api/orders/advance'+suffix,
  {method:'POST',headers:{origin},...init}),env)
assert.equal((await check({method:'GET'})).status,405)
assert.equal((await check({headers:{origin:'https://elsewhere.invalid'}})).status,403)
assert.equal((await check({body:'{}'})).status,403)
assert.equal((await check({},'?key=any')).status,403)
assert.equal((await check()).status,503)
const env = {DB,TESTNET_ORDER_EXECUTOR:'unused'}
const orig = globalThis.fetch
let requests = 0
try {
  globalThis.fetch = async (url,init) => {
    assert.equal(url,'https://solana-testnet-rpc.publicnode.com')
    const {method,id} = JSON.parse(init.body)
    requests++
    assert.equal(method,'getGenesisHash')
    return Response.json({id,jsonrpc:'2.0',result:'wrong_cluster'})
  }
  assert.equal((await check({},'',env)).status,503)
  assert.equal((await (await check({},'',env)).json()).status,'cooldown')
  assert.equal(requests,1)
  const signature = '4mPiXSJzXudhvT9vQANcJivoEM8Cbgj386CDmA67DprxCvpCKgBbm6go8mn6oPoqY9KoQenSFAZYy934Qy5LVksM'
  const address = 'YMsqiWmupqP6uNC24SWqnYii1WiKWG1MyJMEYeXbvt8'
  const orderProgram = '6tDpj46pPRtJz2ZmMcpqKCSf8JWs3f64rB2tz1qac87C'
  let history=0, lookups=0
  globalThis.fetch = async (url, init) => {
    assert.equal(url,'https://solana-testnet-rpc.publicnode.com')
    const {method,id,params} = JSON.parse(init.body)
    const respond = result => Response.json({id,jsonrpc:'2.0',result})
    switch (method) {
      case 'getGenesisHash': return respond('4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY')
      case 'getSignaturesForAddress':
        assert.equal(params[0],orderProgram)
        assert.equal(params[1].commitment,'finalized')
        if (params[1].until) {
          assert.equal(params[1].until,signature)
          return respond([])
        }
        return respond([{signature,slot:482212496,err:null,memo:null}])
      case 'getTransaction':
        history++
        assert.equal(params[0],signature)
        return respond({slot:482212496,meta:{err:null},transaction:{signatures:[signature],message:{
          instructions:[{programId:orderProgram,accounts:Array(9).fill(address),data:'1'.repeat(37)}],
        }}})
      case 'getMultipleAccounts':
        lookups++
        assert.deepEqual(params[0],[address])
        return respond({context:{slot:482212500},value:[null]})
      default: throw Error('unexpected request')
    }
  }
  for (let i=0;i<2;i++) {
    db.exec('UPDATE order_tick SET next_check=0')
    assert.equal((await (await check({},'',env)).json()).status,'idle')
  }
  assert.equal(history,1)
  assert.equal(lookups,1)
  assert.deepEqual(JSON.parse(db.prepare('SELECT discovery FROM order_tick').get().discovery),{ids:[],until:signature})
} finally {globalThis.fetch=orig; db.close()}
console.log('PASS order endpoint, genesis guard, shared cooldown, finalized discovery and closed-order removal')
