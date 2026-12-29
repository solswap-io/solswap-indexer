// Run with Node 22.13+ after installing the pinned dependencies.
import { build } from 'esbuild'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { PublicKey } from '@solana/web3.js'
import assert from 'node:assert/strict'
await build({stdin:{contents:"export { IndexerService } from './src/indexerService';export { loadConfig } from './src/config'",resolveDir:process.cwd()},
  bundle:true, packages:'external', platform:'node', format:'esm', outfile:'dist/test-portfolio.mjs'})
const { IndexerService, loadConfig } = await import('./dist/test-portfolio.mjs')
const sql = new DatabaseSync(':memory:')
for (const tag of ['0000_pool_history','0001_program_coverage']) {
  sql.exec(readFileSync('drizzle/'+tag+'.sql','utf8'))
}
const db = {prepare(query) {
  const handle = sql.prepare(query)
  return {all:async()=>({results:handle.all()}),
    bind:(...args)=>({run:async()=>({meta:handle.run(...args)})})}
}}
const seeds=JSON.parse(readFileSync('deployment/program-account-snapshot.json'))
const config=loadConfig()
const program=config.farmsProgramId
const id=program.toBase58()
const {slot,keys}=seeds[id]
const extra=config.xorMint.toBase58()
const other=config.perpsProgramId
const closed=config.optionsProgramId
const account={executable:false,owner:program,data:Buffer.from([8,9])}
const addr=a=>({writable:true,pubkey:a})
const tx=(s,signature,pubkey=extra)=>({slot:s,meta:{err:null},transaction:{
  signatures:[signature],message:{accountKeys:[addr(pubkey),addr(other),addr(closed),{writable:false,pubkey:id}]}}})
const sig=(s,err=null)=>({slot:s,signature:'tx'+s,err})
let actual=[]
function scan({anchor=slot+2,history=[],floor=slot,parsed=undefined,truncate=false,database=db}={}) {
  const service=new IndexerService(config,'testnet',database)
  service.connection={
    getSlot:async c=>{assert.equal(c,'finalized');return anchor},
    getSignaturesForAddress:async (p,opts,c)=>{
      assert.equal(p,program);assert.equal(c,'confirmed')
      assert.equal(opts.minContextSlot,database?anchor:slot);assert.equal(opts.limit,128)
      return history
    },
    getMinimumLedgerSlot:async()=>floor,
    getParsedTransactions:async sigs=>parsed??sigs.map(s=>tx(Number(s.slice(2)),s)),
    getMultipleAccountsInfo:async (batch,opts)=>{
      assert.equal(opts.commitment,'confirmed');assert(opts.minContextSlot>=(database?anchor:slot))
      actual=batch.map(p=>p.toBase58())
      return truncate?[]:batch.map(k=>k.equals(other)?{...account,owner:other}:k.equals(closed)?null:account)
    },
  }
  return service.programAccounts(program,2)
}
const reject=opts=>assert.rejects(scan(opts),/index_refresh_required/)
const initial=keys.map(address=>({address,data:account.data}))
assert.deepEqual(await scan(),initial)
assert.deepEqual(await scan({database:null}),initial)
await reject({floor:slot+1})
await reject({floor:-1})
await reject({floor:NaN})
await reject({truncate:true})
await reject({anchor:slot-1})
const history=[sig(slot+4)]
assert.deepEqual(await scan({history}),[...initial,{address:extra,data:account.data}])
assert.deepEqual(actual,[...keys,extra,other.toBase58(),closed.toBase58()])
await reject({history,floor:slot+1})
await reject({history,parsed:[null]})
for (const bad of [tx(slot+3,'tx'+(slot+4)),tx(slot+4,'wrong'),tx(slot+4,'tx'+(slot+4),null),
  tx(slot+4,'tx'+(slot+4),'invalid!'),{...tx(slot+4,'tx'+(slot+4)),meta:{err:'failed'}}]) {
  await reject({history,parsed:[bad]})
}
await reject({history:[sig(slot+1),sig(slot+2)]})
await reject({history:[sig(slot+2),sig(slot+2)]})
await reject({history:Array.from({length:25},(_,i)=>sig(slot+25-i))})
await reject({history:Array.from({length:128},(_,i)=>sig(slot+128-i,'failed'))})
assert.deepEqual(await scan({history:[sig(slot)],floor:slot+1}),initial)
const later=slot+60000
const stored=()=>sql.prepare('SELECT * FROM program_coverage WHERE program=?').get(id)
await scan({anchor:later,history})
assert.equal(stored(),undefined)
await scan({anchor:later})
assert.equal(stored().verified_slot,later)
assert.equal(stored().seed_slot,slot)
assert.deepEqual(await scan({anchor:later+5,floor:later}),initial)
await reject({anchor:later+5,floor:later+1})
await reject({anchor:later-1})
sql.exec('UPDATE program_coverage SET seed_slot=seed_slot-1')
await reject({anchor:later+5,floor:later})
assert.equal(sql.prepare('SELECT count(*) AS n FROM pool_history').get().n,0)
sql.close()
console.log('Verified portfolio coverage, retention gaps, replay validation, ownership, closures and finalized progress')
