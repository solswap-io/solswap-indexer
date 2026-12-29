import snapshot from '../deployment/ss-xor-history.json'
import { SOLANA_TESTNET_GENESIS_HASH } from './solanaIdentity'
import type { liquidityEvents } from './liquidity'
import { ssMarket } from './dlmm'

type Event = ReturnType<typeof liquidityEvents>[number]
type RecordedEvent = Omit<Event,'slot'|'timestamp'|'signature'|'id'> & {instruction:string}
type Fill = {wallet:string; instruction:string; payRaw:string; receiveRaw:string; side:string}
type Record = {
  signature:string; slot:number; timestamp:number
  events:RecordedEvent[]; fills:Fill[]
}

// Only immutable transaction facts are retained. Current pool state, positions,
// rewards and outstanding fees must be re-read from finalized accounts on each request.
const records: Record[] = snapshot.transactions
const cursor = new Map(records.map((row,i)=>[row.signature,i]))

export function finalizedPage(market:string, before:string|null, limit:number) {
  if (!before || market!==snapshot.pool || snapshot.genesisHash!==SOLANA_TESTNET_GENESIS_HASH) return null
  const index=cursor.get(before)
  if (index===undefined) return null
  const rows=records.slice(index+1,index+2+limit)
  // Never allow range inference or page shortening to mutate a cached row.
  const events=rows.slice(0,limit).flatMap(({signature,slot,timestamp,events})=>
    events.map(({instruction,...event}):Event=>({
      ...event,signature,slot,timestamp,id:signature+':'+instruction,
    })))
  return {rows,events}
}


// The finalized SS/XOR archive predates the public RPC's retention window.
// The caller must still find this exact signature and slot in finalized history
// before returning any chart or marking the checkpoint as current.
export function archivedChart(pool: string) {
  if (pool !== ssMarket.address || pool !== snapshot.pool || snapshot.genesisHash !== SOLANA_TESTNET_GENESIS_HASH) return null
  if (cursor.size !== records.length || !records.length) throw new Error('incomplete_trade_history')
  const trades = records.flatMap(({ signature, slot, timestamp, fills }, i) => {
    if (!signature || !Number.isSafeInteger(slot) || slot <= 0 || !Number.isSafeInteger(timestamp) ||
        timestamp <= 0 || (i > 0 && records[i - 1].slot < slot)) throw new Error('incomplete_trade_history')
    return fills.map(({instruction, side, payRaw, receiveRaw}) => {
      const qty = Number(side === 'sell' ? payRaw : receiveRaw) / 1e9
      const notionalQuote = Number(side === 'sell' ? receiveRaw : payRaw) / 1e9
      if ((side !== 'sell' && side !== 'buy') || !/^\d+(?:\.\d+)?$/.test(instruction) ||
          !(qty > 0 && notionalQuote > 0) || !Number.isFinite(notionalQuote / qty)) {
        throw new Error('incomplete_trade_history')
      }
      return { id: signature + ':' + instruction, signature, slot, timestamp,
        route: 'dlmm' as const, side, qty, priceQuote: notionalQuote / qty, notionalQuote }
    })
  })
  if (new Set(trades.map(t => t.id)).size !== trades.length) throw new Error('incomplete_trade_history')
  const { signature, slot } = records[0]
  return { signature, slot, scanned: records.length, trades }
}
