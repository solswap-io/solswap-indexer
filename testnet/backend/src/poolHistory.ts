import type { ConfirmedSignatureInfo, ParsedTransactionWithMeta } from '@solana/web3.js'
import ids from '../deployment/program-ids.json'
import mints from '../deployment/mints.json'
import type { SpotMarket } from './dlmm'
import { spotFills } from './spotTrades'
import { archivedChart } from './finalizedPool'
import { networks } from './solanaIdentity'
import { addressText, programInstructions } from './transactions'

interface Statement {
  bind(...values: (string | number)[]): Statement
  first<T>(): Promise<T | null>
  all<T>(): Promise<{ results: T[] }>
  run(): Promise<{ meta: { changes: number } }>
}
export interface HistoryDB { prepare(sql: string): Statement }
type Head = { scanned: number; signature: string; slot: number; synced_at: number }
type Signatures = (before?: string, limit?: number) => Promise<ConfirmedSignatureInfo[]>
type Transactions = (sigs: string[]) => Promise<ParsedTransactionWithMeta[]>
const dlmm = ids['solswap-dlmm']
const pageSize = 14 // Worker budget includes retries, D1, genesis and signature scans.
const incomplete = () => new Error('incomplete_trade_history')

function createdPool(tx: ParsedTransactionWithMeta, market: SpotMarket) {
  const created = programInstructions(tx, new Set([dlmm])).some(ix =>
    ix.data[0] === 1 && ix.accounts[3] === market.address && ix.accounts[12] === market.baseMint && ix.accounts[13] === mints.xor)
  return created && tx.meta?.innerInstructions?.some(group => group.instructions.some(ix =>
    'parsed' in ix && addressText(ix.programId) === '11111111111111111111111111111111'
    && ix.parsed.type === 'createAccount' && ix.parsed.info.owner === dlmm
    && ix.parsed.info.newAccount === market.address))
}

// An empty page or a pruned signature list is not proof of a complete backfill.
// Find the previous finalized checkpoint, or verify the pool's first instruction.
async function changesSince(head: Head | null, signatures: Signatures) {
  const changes: ConfirmedSignatureInfo[] = []
  const seen = new Set<string>()
  let before: string | undefined
  for (let page = 0; page < 5; page++) {
    const limit = head && !page ? pageSize + 1 : 1000
    const rows = await signatures(before, limit)
    for (const row of rows) {
      if (row.confirmationStatus !== 'finalized' || seen.has(row.signature) ||
          row.slot > (changes.at(-1)?.slot ?? Infinity)) throw incomplete()
      if (row.signature === head?.signature) {
        if (row.slot !== head.slot) throw incomplete()
        return changes.reverse()
      }
      seen.add(row.signature)
      changes.push(row)
    }
    if (rows.length < limit) {
      if (head || !changes.length) throw incomplete()
      return changes.reverse()
    }
    before = rows.at(-1)!.signature
  }
  throw new Error('index_refresh_required')
}

function tradesFor(tx: ParsedTransactionWithMeta, market: SpotMarket) {
  const signature = tx.transaction.signatures[0]
  return spotFills(tx,market).reverse().map(fill => {
    const sell = fill.payMint === market.baseMint
    const qty = Number(sell ? fill.paid : fill.received) / 1e9
    const notionalQuote = Number(sell ? fill.received : fill.paid) / 1e9
    return { id:signature + ':' + fill.position, signature, slot:tx.slot, timestamp:tx.blockTime!,
      route:'dlmm' as const, side:sell ? 'sell' as const : 'buy' as const, qty, priceQuote:notionalQuote / qty, notionalQuote }
  })
}

// Older checkpoints already have exact amounts, but no direction. Replay only
// their fills, in bounded batches. A transaction can contain multiple swaps.
async function backfillSides(db: HistoryDB, market: SpotMarket, transactions: Transactions) {
  const {results} = await db.prepare(
    "SELECT scanned,trades FROM pool_history WHERE pool = ? AND trades != '[]' " +
    "AND json_extract(trades, '$[0].side') IS NULL ORDER BY scanned DESC LIMIT 10"
  ).bind(market.address).all<{scanned:number; trades:string}>()
  if (!results.length) return false
  const signatures = new Set<string>()
  const pages = []
  for (const row of results) {
    const fills = JSON.parse(row.trades) as ReturnType<typeof tradesFor>
    const keys = new Set(fills.map(f => f.signature))
    if (keys.size + signatures.size > pageSize) break
    keys.forEach(key => signatures.add(key))
    pages.push({row,fills})
  }
  if (!pages.length) throw incomplete()
  const txs = await transactions([...signatures])
  const decoded = new Map(txs.flatMap(tx => tradesFor(tx,market)).map(t => [t.id,t]))
  for (const {row,fills} of pages) {
    const updated = fills.map(fill => {
      const actual = decoded.get(fill.id)
      if (!actual || actual.slot !== fill.slot || actual.signature !== fill.signature ||
          actual.timestamp !== fill.timestamp || actual.qty !== fill.qty ||
          actual.notionalQuote !== fill.notionalQuote) throw incomplete()
      return {...fill, side:actual.side}
    })
    // Concurrent requests may see the same page. Never replace a changed row.
    await db.prepare('UPDATE pool_history SET trades = ? WHERE pool = ? AND scanned = ? AND trades = ?')
      .bind(JSON.stringify(updated), market.address, row.scanned, row.trades).run()
  }
  return true
}

export async function indexedPoolTrades(db: HistoryDB, market: SpotMarket, signatures: Signatures, transactions: Transactions) {
  const readHead = () => db.prepare(
    'SELECT signature, slot, scanned, synced_at FROM pool_history WHERE pool = ? ORDER BY scanned DESC LIMIT 1'
  ).bind(market.address).first<Head>()
  let head = await readHead()
  if (!head) {
    const archive = archivedChart(market.address)
    if (archive) {
      // Seed atomically, but never consider the archived head fresh. A racing
      // reader may already have ingested the entire prefix and newer trades.
      await db.prepare(
        'INSERT INTO pool_history (pool,scanned,signature,slot,trades,synced_at) ' +
        'SELECT ?,?,?,?,?,0 WHERE NOT EXISTS (SELECT 1 FROM pool_history WHERE pool = ?)'
      ).bind(market.address, archive.scanned, archive.signature, archive.slot,
        JSON.stringify(archive.trades), market.address).run()
      head = await readHead()
      if (!head) throw incomplete()
    }
  }
  if (head && await backfillSides(db,market,transactions)) return {pending:true, scanned:head.scanned, stage:'directions'}
  const now = Math.floor(Date.now() / 1000)
  const result = async (scanned: number, syncedAt: number, stale = false) => {
    const {results} = await db.prepare(
      "SELECT trades FROM pool_history WHERE pool = ? AND scanned <= ? AND trades != '[]' ORDER BY scanned DESC"
    ).bind(market.address, scanned).all<{trades:string}>()
    const trades = results.flatMap(row => JSON.parse(row.trades) as ReturnType<typeof tradesFor>)
    const {serviceId, genesisHash} = networks.testnet
    return {serviceId, genesisHash, commitment:'finalized', marketAddress:market.address, poolAddress:market.address,
      marketKey:market.key, scanned, complete:true, syncedAt, stale, trades}
  }
  if (head?.synced_at && now - head.synced_at < 15) return result(head.scanned,head.synced_at)
  try {
    const changes = await changesSince(head, signatures)
    if (head && !changes.length) {
      await db.prepare('UPDATE pool_history SET synced_at = ? WHERE pool = ? AND scanned = ? AND synced_at < ?')
        .bind(now,market.address,head.scanned,now).run()
      return result(head.scanned,now)
    }
    const page = changes.slice(0,pageSize)
    const successful = page.filter(row => !row.err)
    const txs = await transactions(successful.map(row => row.signature))
    if (txs.length !== successful.length || txs.some((tx,i) => !tx.meta || tx.meta.err || !tx.blockTime ||
        tx.slot !== successful[i].slot || tx.transaction.signatures[0] !== successful[i].signature) ||
        (!head && (page[0].err || !txs[0] || !createdPool(txs[0],market)))) throw incomplete()

    const trades = txs.reverse().flatMap(tx => tradesFor(tx,market))
    const last = page.at(-1)!
    const prior = head?.scanned ?? 0
    const scanned = prior + page.length
    const more = changes.length > page.length
    // Compare and append in one statement. Racing requests cannot add the same
    // instructions twice, and a failed decode never advances the cursor.
    const write = await db.prepare(
      'INSERT INTO pool_history (pool,scanned,signature,slot,trades,synced_at) ' +
      'SELECT ?,?,?,?,?,? WHERE (SELECT COALESCE(MAX(scanned),0) FROM pool_history WHERE pool = ?) = ?'
    ).bind(market.address,scanned,last.signature,last.slot,JSON.stringify(trades),more ? 0 : now,market.address,prior).run()
    if (more || !write.meta.changes) return {pending:true, scanned:write.meta.changes ? scanned : prior}
    return result(scanned,now)
  } catch (error) {
    const cause = error instanceof Error ? error.cause as {status?:number; code?:number; message?:string} | undefined : undefined
    const status = cause?.status ?? cause?.code
    if (head?.synced_at && now - head.synced_at <= 300 &&
        (status === 429 || (status && status >= 500) || /timeout|fetch failed/i.test(cause?.message ?? ''))) {
      return result(head.scanned,head.synced_at,true)
    }
    throw error
  }
}
