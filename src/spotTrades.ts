import type { ParsedTransactionWithMeta } from '@solana/web3.js'
import { readU64LE } from './bytes'
import { type SpotMarket, tokenProgram } from './spotMarket'
import { addressText, programInstructions } from './transactions'

// Confine transfers to the selected invocation, including its own treasury
// fee CPI. Setup, sibling swaps and unrelated transfers must never count.
export function transfers(tx: ParsedTransactionWithMeta, position: string) {
  if (!Array.isArray(tx.meta?.innerInstructions)) throw new Error('incomplete_trade_history')
  const [outer, inner] = position.split('.').map(Number)
  const groups = tx.meta.innerInstructions.filter(g => g.index === outer)
  if (groups.length > 1) throw new Error('incomplete_trade_history')
  const calls = (groups[0]?.instructions ?? []) as Array<{
    programId: unknown; stackHeight?: number
    parsed?: {type: string; info: {source: string; destination: string; amount: string}}
  }>
  const start = inner === undefined ? 0 : inner + 1
  const level = inner === undefined ? 1 : calls[inner]?.stackHeight
  if (!level || (inner !== undefined && level < 2)) throw new Error('incomplete_trade_history')
  const result = []
  for (const call of calls.slice(start)) {
    if (call.stackHeight != null && call.stackHeight <= level) break
    if (inner !== undefined && call.stackHeight == null) throw new Error('incomplete_trade_history')
    if (addressText(call.programId) !== tokenProgram.toBase58()) continue
    const move = call.parsed?.info
    if (call.parsed?.type !== 'transfer' || !move?.source || !move.destination ||
        typeof move.amount !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(move.amount)) {
      throw new Error('incomplete_trade_history')
    }
    result.push(move)
  }
  return result
}

export function checkToken(tx: ParsedTransactionWithMeta, address: string, mint: string, market: SpotMarket) {
  const decimals = mint === market.baseMint ? market.baseDecimals : market.quoteDecimals
  let found = false
  for (const balances of [tx.meta?.preTokenBalances, tx.meta?.postTokenBalances]) {
    const rows = balances?.filter(row => addressText(tx.transaction.message.accountKeys[row.accountIndex]) === address)
    if (!rows?.length) continue // Account creation or closure within the transaction.
    const [row] = rows
    if (rows.length !== 1 || row.mint !== mint || row.uiTokenAmount.decimals !== decimals ||
        (row.programId && row.programId !== tokenProgram.toBase58())) throw new Error('invalid_spot_token')
    found = true
  }
  if (!found) throw new Error('invalid_spot_token')
}

export function spotFills(tx: ParsedTransactionWithMeta, market: SpotMarket) {
  const programs = new Set([market.program.toBase58()])
  return programInstructions(tx, programs)
    .filter(ix => ix.data[0] === 7 && ix.accounts[5] === market.address)
    .map(({ accounts, data, position }) => {
      const [wallet, source, destination] = accounts
      if (data.length !== 52 || data[17] > 1 || !wallet || !source || !destination || !tx.blockTime ||
          accounts[3] !== market.settings.toBase58() ||
          [...market.vaults, ...market.fees, market.oracle].some((key, i) => accounts[6 + i] !== key.toBase58())) {
        throw new Error('incomplete_trade_history')
      }
      const sell = data[17] === 1
      const payMint = sell ? market.baseMint : market.quoteMint
      const receiveMint = sell ? market.quoteMint : market.baseMint
      checkToken(tx, source, payMint, market)
      checkToken(tx, destination, receiveMint, market)
      const movements = transfers(tx, position)
      const paid = movements.reduce((sum,t) => sum + (t.source === source ? BigInt(t.amount) : 0n), 0n)
      const received = movements.reduce((sum,t) => sum + (
        t.destination === destination && t.source === accounts[sell ? 7 : 6] ? BigInt(t.amount) : 0n
      ), 0n)
      if (!paid || !received || paid !== readU64LE(data,1) || received < readU64LE(data,9) ||
          !movements.some(t => t.source === source && t.destination === accounts[sell ? 6 : 7] && BigInt(t.amount) > 0n)) {
        throw new Error('incomplete_trade_history')
      }
      // Attribute to the DLMM's user account. There is no mainnet order program.
      return { wallet, position, payMint, receiveMint, paid, received, sell }
    })
}
