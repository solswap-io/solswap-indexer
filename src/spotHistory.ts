import { PublicKey, SYSVAR_CLOCK_PUBKEY, type AccountInfo, type ConfirmedSignatureInfo, type ParsedTransactionWithMeta } from '@solana/web3.js'
import { decodeBase58 } from './bytes'
import { applyOpenRanges, liquidityEvents, liquidityState, positionArrays } from './liquidity'
import { marketSnapshot, type spotMarket } from './spotMarket'
import { spotFills } from './spotTrades'

type MarketKeys = NonNullable<ReturnType<typeof spotMarket>>
type Account = AccountInfo<Buffer> | null
type Reader = {
  signatures(address: PublicKey, limit: number, before: string | null): Promise<ConfirmedSignatureInfo[]>
  parsed(signatures: string[]): Promise<ParsedTransactionWithMeta[]>
  snapshot(keys: PublicKey[], minContextSlot?: number): Promise<{ context: { slot: number }; value: Account[] }>
}
const maxAccounts = 99 // Reserve one key for the finalized clock in every snapshot.
const sysvar = new PublicKey('Sysvar1111111111111111111111111111111111111')

export function validSignature(text: string) {
  return /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(text) && decodeBase58(text).length === 64
}

async function scan(reader: Reader, address: PublicKey, limit: number, before: string | null) {
  const signatures = await reader.signatures(address, limit + 1, before)
  const seen = new Set([before])
  let previous = Number.MAX_SAFE_INTEGER
  if (signatures.length > limit + 1) throw new Error('incomplete_history')
  for (const row of signatures) {
    if (!validSignature(row.signature) || seen.has(row.signature) ||
        !Number.isSafeInteger(row.slot) || row.slot <= 0 || row.slot > previous ||
        row.confirmationStatus !== 'finalized' || row.err === undefined) {
      throw new Error('incomplete_history')
    }
    previous = row.slot
    seen.add(row.signature)
  }
  const page = signatures.slice(0, limit)
  const successful = page.filter(row => row.err === null)
  const txs = await reader.parsed(successful.map(row => row.signature))
  if (txs.length !== successful.length || txs.some((tx,i) => !tx.meta || tx.meta.err !== null ||
      tx.slot !== successful[i].slot || tx.transaction.signatures[0] !== successful[i].signature ||
      !Number.isSafeInteger(tx.blockTime) || Number(tx.blockTime) <= 0)) throw new Error('incomplete_history')
  return { page, txs, signatures }
}

async function snapshot(reader: Reader, addresses: PublicKey[], minSlot?: number) {
  const { context, value } = await reader.snapshot([...addresses, SYSVAR_CLOCK_PUBKEY], minSlot)
  const clock = value.at(-1)
  if (!Number.isSafeInteger(context.slot) || context.slot < (minSlot ?? 1) ||
      value.length !== addresses.length + 1 || !clock?.owner.equals(sysvar) || clock.executable ||
      clock.data.length !== 40 || clock.data.readBigUInt64LE(0) !== BigInt(context.slot)) throw new Error('incomplete_history')
  const age = BigInt(Math.floor(Date.now() / 1000)) - clock.data.readBigInt64LE(32)
  if (age < -30n || age > 120n) throw new Error('stale_history')
  return { slot: context.slot, accounts: value.slice(0, -1) }
}

// Pool signatures define the cursor, including failed and unrelated transactions.
// Filtering a wallet after selecting a page preserves the next cursor even for
// pages with no matching events.
export async function spotHistory(reader: Reader, keys: MarketKeys, kind: 'liquidity' | 'swaps',
                                  wallet: string | null, limit: number, before: string | null) {
  const address = kind === 'swaps' && wallet ? new PublicKey(wallet) : keys.pool
  const { page, signatures, txs } = await scan(reader, address, limit, before)
  // Every existing pool has a creation transaction. Returning a successful
  // empty first page here would hide a provider with no address history.
  if (before === null && address.equals(keys.pool) && !page.length) throw new Error('incomplete_history')
  const initial = await snapshot(reader, keys.accounts, page[0]?.slot)
  const market = marketSnapshot(keys, initial.accounts)
  const result = (slot: number) => {
    const nextBefore = signatures.length > page.length ? page.at(-1)!.signature : null
    return {
      marketAddress: market.address, marketKey: market.key, baseMint: market.baseMint, quoteMint: market.quoteMint,
      baseDecimals: market.baseDecimals, quoteDecimals: market.quoteDecimals, slot, scanned: page.length,
      syncedAt: Math.floor(Date.now() / 1000), commitment: 'finalized' as const, before, nextBefore, hasMore: !!nextBefore,
    }
  }
  if (kind === 'swaps') {
    const trades = txs.flatMap(tx => {
      const fills = spotFills(tx, market)
      // Retain only the transaction header in the shared page cache.
      const header = { slot: tx.slot, blockTime: tx.blockTime, transaction: { signatures: [tx.transaction.signatures[0]] } }
      return fills.reverse().flatMap(fill => !wallet || fill.wallet === wallet
        ? [{ tx: header, ...fill, multiple: fills.length > 1 }] : [])
    })
    return { ...result(initial.slot), kind, trades }
  }

  const bySignature = new Map(txs.map(tx => [tx.transaction.signatures[0], liquidityEvents(tx, market)]))
  const eventsForPage = () => page.flatMap(row => bySignature.get(row.signature) ?? [])
  const positions = () => [...new Set(eventsForPage().flatMap(event => event.position ? [event.position] : []))]
  const shorten = () => {
    if (page.length <= 1) throw new Error('incomplete_liquidity_history')
    page.pop()
  }
  let ids = positions()
  // Never truncate individual instructions or use position and bin balances
  // from different banks. Shrink the suffix and its cursor to fit one RPC.
  const count = keys.accounts.length
  while (count + ids.length > maxAccounts) {
    shorten()
    ids = positions()
  }
  const addresses = [...keys.accounts, ...ids.map(id => new PublicKey(id))]
  const first = ids.length ? await snapshot(reader, addresses, initial.slot) : initial
  const required = () => positionArrays(ids, first.accounts.slice(count, count + ids.length), market)
  let spec = required()
  while (count + ids.length + spec.length > maxAccounts) {
    shorten()
    ids = positions()
    spec = required()
  }
  const current = spec.length
    ? await snapshot(reader, [...addresses.slice(0, count + ids.length), ...spec.map(a => a.key)], first.slot)
    : { slot: first.slot, accounts: first.accounts.slice(0, count + ids.length) }
  const verified = marketSnapshot(keys, current.accounts)
  if (market.baseDecimals !== verified.baseDecimals || market.quoteDecimals !== verified.quoteDecimals) {
    throw new Error('inconsistent_spot_mints')
  }
  const events = eventsForPage()
  const state = liquidityState(events, ids, [current.accounts[0], ...current.accounts.slice(count)], spec, verified)
  const details = result(current.slot)
  if (details.nextBefore && events.some(e => e.position && e.lowerBinId === null)) {
    // One bounded lookup for ranges of closed positions. Never infer an
    // unavailable range, advance the cursor, or emit events from this lookup.
    const older = await scan(reader, keys.pool, 3, details.nextBefore)
    const seen = new Set(page.map(row => row.signature))
    if (older.page[0]?.signature !== signatures[page.length].signature ||
        older.page[0].slot !== signatures[page.length].slot || older.page.some(row => seen.has(row.signature))) {
      throw new Error('incomplete_liquidity_history')
    }
    applyOpenRanges(events, older.txs.flatMap(tx => liquidityEvents(tx, market)))
  }
  return { ...details, kind, events, ...state }
}
