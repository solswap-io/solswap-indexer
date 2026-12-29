import { Buffer } from 'buffer'
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram } from '@solana/web3.js'
import {
  ORDER_PROGRAM, decodePlan, fillPlanInstructions,
  decodeDlmmBinArrayV1, decodeDlmmConfigV1, decodeDlmmPoolV1,
  dlmmBinArrayStartsForSwapPath, dlmmBinArrayV1Pda, dlmmConfigV1Pda,
} from './orderCore.js'

import { TESTNET_RPC as cluster } from './solanaIdentity'
import { programInstructions } from './transactions'
const genesis = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'
const executor = new PublicKey('Hy3qnuisBPzfhvRQyi4wFwNM58FTxR7LbUVp5qBFgMA5')
const dlmm = new PublicKey('AXfMQ1Ghs9taiR1EFvkgBU55AQKtGj9PXtQWmwcu95Sa')
const configAddress = dlmmConfigV1Pda(dlmm)[0]
const seconds = () => Math.floor(Date.now()/1000)
const key = (account, pubkey) => account && !account.executable && account.owner.equals(pubkey)

// D1 arbitrates site-wide checks. No browser can supply orders, accounts, signers, RPC URLs or instructions.
async function acquire(db, now) {
  return db.prepare(`INSERT INTO order_tick(singleton, next_check, turn)
    VALUES (1, ?, 0) ON CONFLICT(singleton) DO UPDATE
    SET next_check=excluded.next_check, turn=order_tick.turn+1
    WHERE order_tick.next_check <= ? RETURNING turn, discovery`).bind(now+19,now).first()
}

// The public indexer RPC supports keyed reads. Only use successful finalized
// instructions for discovery. The cache never supplies amounts, owners or routes.
const program = new Set([ORDER_PROGRAM.toBase58()])
const pageSize = 8
async function discover(db, lock, rpc, pairs, now) {
  const state = JSON.parse(lock.discovery || '{"ids":[]}')
  const addresses = new Set(state.ids)
  const page = await rpc.getSignaturesForAddress(ORDER_PROGRAM, {
    limit:pageSize, until:state.until, before:state.before,
  },'finalized')
  const recent = page.filter(s=>s.slot>482211599 && (!s.blockTime || s.blockTime>now-7*86400-300))
  await Promise.all(recent.filter(s=>!s.err).map(async s=>{
    const res=await globalThis.fetch(cluster, {
      method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(7000),
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'getTransaction',params:[s.signature,{
        commitment:'finalized',encoding:'jsonParsed',maxSupportedTransactionVersion:1,
      }]}),
    })
    if (!res.ok) throw Error('order_history')
    const tx=(await res.json()).result
    if (!tx?.meta || tx.slot!==s.slot || tx.transaction?.signatures?.[0]!==s.signature) throw Error('order_receipt')
    if (tx.meta.err) return
    for (const ix of programInstructions(tx,program)) {
      if (ix.data[0]===0 && ix.data.length===37 && ix.accounts.length===9) addresses.add(ix.accounts[1])
    }
  }))
  // Keep the high-water mark unchanged while catching up on a multi-page backlog.
  state.head ??= page[0]?.signature
  if (recent.length===pageSize) state.before=page.at(-1).signature
  else {
    state.until=state.head ?? state.until
    delete state.before
    delete state.head
  }
  // Read a rotating batch from the chain on every visit, dropping completed orders.
  const batch=[...addresses].slice(0,80).map(id=>new PublicKey(id))
  const infos=batch.length ? await rpc.getMultipleAccountsInfo(batch,'confirmed') : []
  const live=[]
  for (const [i,id] of batch.entries()) {
    addresses.delete(id.toBase58())
    const info=infos[i]
    if (!key(info,ORDER_PROGRAM)) continue
    const row=decodePlan(id,info.data,pairs)
    if (row.expiry<=now) continue
    addresses.add(row.id)
    live.push(row)
  }
  state.ids=[...addresses]
  const owned=await db.prepare('UPDATE order_tick SET discovery=? WHERE singleton=1 AND turn=? RETURNING turn')
    .bind(JSON.stringify(state),lock.turn).first()
  return owned ? live.sort((a,b)=>a.next-b.next || a.id.localeCompare(b.id)) : []
}

async function prepare(rpc, row) {
  const poolKey = new PublicKey(row.pair.pool)
  const poolAccount = await rpc.getAccountInfo(poolKey)
  if (!key(poolAccount, dlmm)) throw Error('pool')
  const initial = decodeDlmmPoolV1(poolAccount.data)
  const starts = dlmmBinArrayStartsForSwapPath(initial.activeBinId, Math.min(64,initial.maxBinCross),row.sell)
  const arrays = starts.map(start => dlmmBinArrayV1Pda(dlmm,poolKey,start)[0])
  const [cfg,info,...result] = await rpc.getMultipleAccountsInfo([configAddress,poolKey,...arrays])
  if (!key(cfg,dlmm) || !key(info,dlmm)) throw Error('snapshot')
  const config = decodeDlmmConfigV1(cfg.data), pool = decodeDlmmPoolV1(info.data)
  if (!pool.config.equals(configAddress) || initial.activeBinId !== pool.activeBinId) throw Error('moved')
  const bins = new Map()
  result.forEach((item,i)=>{
    if (!item) return
    if (!key(item,dlmm)) throw Error('owner')
    const array = decodeDlmmBinArrayV1(item.data)
    if (!array.pool.equals(poolKey) || array.startBinId !== starts[i] || !array.growth) throw Error('array')
    for (const bin of array.bins) bins.set(bin.binId,bin)
  })
  return fillPlanInstructions(row,executor,config,pool,bins,seconds())
}

export async function advance(db, secret, pairs) {
  if (!secret || !db) return {status:'unconfigured'}
  const now = seconds()
  const lock = await acquire(db,now)
  if (!lock) return {status:'cooldown'}
  const rpc = new Connection(cluster, {
    commitment:'confirmed',disableRetryOnRateLimit:true,
    fetch: async (url,init) => {
      if (url !== cluster || init.method !== 'POST') throw Error('unexpected_rpc')
      const response = await globalThis.fetch(cluster, {method:'POST',body:init.body,headers:{'Content-Type':'application/json'},
        redirect:'error',signal:AbortSignal.timeout(7000)})
      if (!response.ok) console.warn('order_rpc_http', JSON.parse(init.body).method, response.status)
      return response
    },
  })
  if (await rpc.getGenesisHash() !== genesis) throw Error('genesis')
  const open = await discover(db,lock,rpc,pairs,now)
  const due = open.filter(row => row.next <= now && row.expiry > now)
  // Rotate fairly, checking a bounded number per request. One transaction at most.
  for (let i=0;i<Math.min(3,due.length);i++) {
    const order = due[(lock.turn+i)%due.length]
    let instructions
    try {
      instructions = await prepare(rpc,order)
    } catch (err) {
      if (['order_price','order_ineligible','order_liquidity','moved','array'].includes(err.message)) continue
      throw err
    }
    const [budget,fill] = instructions
    if (instructions.length !== 2 || !budget.programId.equals(ComputeBudgetProgram.programId) ||
        !fill.programId.equals(ORDER_PROGRAM) || fill.data.length !== 4 || fill.data[0] !== 1 ||
        fill.data[1] !== order.done || !fill.keys[0].pubkey.equals(executor) ||
        fill.keys[2].pubkey.toBase58() !== order.id || fill.keys.slice(1).some(m=>m.isSigner || m.pubkey.equals(executor))) continue
    const payer=Keypair.fromSecretKey(Buffer.from(secret,'base64'))
    if (!payer.publicKey.equals(executor)) throw Error('bad_executor')
    const {blockhash}=await rpc.getLatestBlockhash()
    const tx=new Transaction({feePayer:executor,recentBlockhash:blockhash}).add(...instructions)
    tx.sign(payer)
    // The program enforces the part index, clock, owner, vaults and exact minimum again atomically.
    const signature = await rpc.sendRawTransaction(tx.serialize(),{preflightCommitment:'confirmed',skipPreflight:false,maxRetries:1})
    return {status:'submitted',signature}
  }
  return {status:due.length?'waiting':'idle'}
}
