import type { ParsedTransactionWithMeta } from '@solana/web3.js'
import ids from '../deployment/program-ids.json'
import mints from '../deployment/mints.json'
import { decodeBase58, readU64LE } from './bytes'
import { spotMarkets, type SpotMarket } from './dlmm'
import { addressText, programInstructions, tokenAccountChange, tokenAccountOwner, type ProgramInstruction } from './transactions'

const tokenProgram = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const dlmm = ids['solswap-dlmm']
const programs = new Set([dlmm])
const orderProgram = '6tDpj46pPRtJz2ZmMcpqKCSf8JWs3f64rB2tz1qac87C'

// An Execute order lends its PDA to the DLMM as the user. Attribute only
// that direct call, never another swap in the same transaction or a sibling CPI.
function orderOwner(tx: ParsedTransactionWithMeta, ix: ProgramInstruction) {
  const [outer, inner] = ix.position.split('.').map(Number)
  if (inner === undefined) return null
  type Call = ParsedTransactionWithMeta['transaction']['message']['instructions'][number] & { stackHeight?: number }
  const calls = tx.meta?.innerInstructions?.find(group => group.index === outer)?.instructions as Call[] | undefined
  const height = calls?.[inner]?.stackHeight
  if (!calls || !height || height < 2) return null
  let parent: Call | undefined = tx.transaction.message.instructions[outer]
  if (height > 2) {
    let i = inner - 1
    while (i >= 0 && (calls[i].stackHeight ?? 0) >= height) i--
    parent = calls[i]
    if (parent?.stackHeight !== height - 1) return null
  }
  if (!parent || addressText(parent.programId) !== orderProgram || !('accounts' in parent)) return null
  const execute = decodeBase58(parent.data)
  const keys = parent.accounts.map(addressText)
  const [order, input, output, ...route] = ix.accounts
  const owner = keys[1]
  if (execute.length !== 4 || execute[0] !== 1 || execute[1] >= 10 ||
      execute[2] !== ix.data[18] || execute[3] !== ix.data[19] ||
      !owner || keys[2] !== order || keys[5] !== input || keys[6] !== output || keys[7] !== dlmm ||
      keys.length !== 8 + route.length || route.some((key, index) => key !== keys[8 + index])) return null
  if (tokenAccountOwner(tx, input) !== order || tokenAccountOwner(tx, output) !== order ||
      !keys[3] || !keys[4] || tokenAccountOwner(tx, keys[3]) !== owner || tokenAccountOwner(tx, keys[4]) !== owner) return null
  return owner
}

// Confine transfers to one invocation. This excludes wallet setup, other swaps
// in the same transaction and transfers made by later instructions.
export function transfers(tx: ParsedTransactionWithMeta, position: string) {
  const [outer, inner] = position.split('.').map(Number)
  const group = tx.meta?.innerInstructions?.find(g => g.index === outer)
  const calls = (group?.instructions ?? []) as Array<{
    programId: unknown; stackHeight?: number
    parsed?: {type: string; info: {source: string; destination: string; amount: string}}
  }>
  const start = inner === undefined ? 0 : inner + 1
  const level = inner === undefined ? 1 : calls[inner]?.stackHeight
  if (!level) throw new Error('incomplete_trade_history')
  const result = []
  for (const call of calls.slice(start)) {
    if (call.stackHeight != null && call.stackHeight <= level) break
    if (inner !== undefined && call.stackHeight == null) throw new Error('incomplete_trade_history')
    if (addressText(call.programId) === tokenProgram && call.parsed?.type === 'transfer') {
      result.push(call.parsed.info)
    }
  }
  return result
}

export function isSpotInstruction(ix: ProgramInstruction) {
  return ix.programId === dlmm && ix.data[0] === 7 && spotMarkets.has(ix.accounts[5])
}

/** Successful listed SwapExactInV1 calls. Include both fees in the user's
 * actual payment, and count only transfers into the selected output account. */
export function spotFills(tx: ParsedTransactionWithMeta, selected?: SpotMarket) {
  if (!tx.meta || tx.meta.err) return []
  return programInstructions(tx, programs)
    .filter(ix => isSpotInstruction(ix) && (!selected || ix.accounts[5] === selected.address))
    .map(ix => {
      const { accounts, data, position } = ix
      const market = spotMarkets.get(accounts[5])!
      const [user, source, destination] = accounts
      if (data.length !== 52 || data[17] > 1 || !user || !source || !destination || !tx.blockTime) {
        throw new Error('incomplete_trade_history')
      }
      const sell = data[17] === 1
      const payMint = sell ? market.baseMint : mints.xor
      const receiveMint = sell ? mints.xor : market.baseMint
      const input = tokenAccountChange(tx, source)
      const output = tokenAccountChange(tx, destination)
      const movements = transfers(tx, position)
      const paid = movements.reduce((sum,t) => sum + (t.source === source ? BigInt(t.amount) : 0n), 0n)
      const received = movements.reduce((sum,t) => sum + (
        t.destination === destination && t.source === accounts[sell ? 7 : 6] ? BigInt(t.amount) : 0n
      ), 0n)
      if (paid <= 0n || received <= 0n || paid !== readU64LE(data,1) || received < readU64LE(data,9) ||
          input?.mint !== payMint || output?.mint !== receiveMint || input.decimals !== 9 || output.decimals !== 9) {
        throw new Error('incomplete_trade_history')
      }
      const wallet = orderOwner(tx, ix) ?? user
      return { market, wallet, position, payMint, receiveMint, paid, received }
    })
}
