import { PublicKey, SystemProgram, type Connection, type ParsedInstruction,
  type ParsedTransactionWithMeta, type PartiallyDecodedInstruction } from '@solana/web3.js'
import bs58 from 'bs58'
import { batchEpochPda, decodeEpochState } from './batchAuction'
import { MAX_TOKEN_AMOUNT, parseTokenUnits } from './solanaAmount'

export type Market = {
  address: PublicKey
  program: PublicKey
  route: 'batch' | 'dlmm'
  base: PublicKey
  quote: PublicKey
  baseDecimals: number
  quoteDecimals: number
}
type Execution = { id: string; signature: string; timestamp: number; slot: number }
export type Trade = Execution & { side?: 'buy' | 'sell'; priceQuote: number; qty: number; notionalQuote: number }
type Call = (ParsedInstruction | PartiallyDecodedInstruction) & { stackHeight?: number }
const TOKEN_PROGRAM = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')

function callHeight(ix: Call) {
  const height = ix.stackHeight
  if (height == null) throw new Error('missing_stack_height')
  if (!Number.isSafeInteger(height) || height < 2) throw new Error('invalid_stack_height')
  return height
}

// Both programs use tag 1 for creation and 7 for SwapExactIn or ClearEpoch.
// Traverse in reverse order and keep each invocation's own CPI subtree. A
// router may call the same pool twice with the same accounts in one transaction.
function* invocations(tx: ParsedTransactionWithMeta, program: PublicKey) {
  const groups = tx.meta?.innerInstructions
  if (!groups || !tx.blockTime) throw new Error('incomplete_trade_history')
  const { instructions } = tx.transaction.message
  const byIndex: Call[][] = []
  for (const { index, instructions: inner } of groups) {
    if (!Number.isInteger(index) || index < 0 || index >= instructions.length || byIndex[index]) {
      throw new Error('invalid_inner_instruction_index')
    }
    byIndex[index] = inner
  }
  for (let i = instructions.length - 1; i >= 0; i--) {
    const inner = byIndex[i] ?? []
    for (let j = inner.length - 1; j >= -1; j--) {
      const ix = j < 0 ? instructions[i] : inner[j]
      if (!ix.programId.equals(program)) continue
      if (!('data' in ix)) throw new Error('missing_instruction_data')
      const bytes = bs58.decode(ix.data)
      if (bytes[0] !== 1 && bytes[0] !== 7) continue
      const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      let end = inner.length
      if (j >= 0) {
        const height = callHeight(inner[j])
        let previous = height
        end = j + 1
        while (end < inner.length) {
          const next = callHeight(inner[end])
          if (next <= height) break
          if (next > previous + 1) throw new Error('invalid_stack_height')
          previous = next
          end++
        }
      }
      const signature = tx.transaction.signatures[0]
      const id = signature + ':' + i + (j < 0 ? '' : '.' + j)
      const execution = { id, signature, timestamp: tx.blockTime, slot: tx.slot }
      yield { data, accounts: ix.accounts, calls: j < 0 ? inner : inner.slice(j + 1, end), execution }
    }
  }
}

type AddressText = (key: PublicKey) => string

function createdAccount(calls: Call[], owner: PublicKey, address: PublicKey, text: AddressText) {
  return calls.some(ix => {
    if (!ix.programId.equals(SystemProgram.programId) || !('parsed' in ix)) return false
    const { type, info } = ix.parsed
    if (info?.owner !== text(owner)) return false
    return (type === 'createAccount' && info.newAccount === text(address)) ||
      (type === 'assign' && info.account === text(address))
  })
}

function dlmmFill(market: Market, data: Buffer, accounts: PublicKey[], calls: Call[], text: AddressText) {
  if (data.length !== 52 || data[17] > 1 || accounts.length < 8) throw new Error('invalid_swap')
  const sell = data[17] === 1
  const source = text(accounts[1])
  const destination = text(accounts[2])
  const outputVault = text(accounts[sell ? 7 : 6])
  let paid = 0n
  let received = 0n
  // The user's input can be split between the vault, LP fee and treasury.
  // Output is only the amount received after the protocol fee.
  for (const ix of calls) {
    if (!ix.programId.equals(TOKEN_PROGRAM) || !('parsed' in ix)) continue
    const { type, info } = ix.parsed
    if (type !== 'transfer' && type !== 'transferChecked') continue
    const input = info.source === source
    const output = info.source === outputVault && info.destination === destination
    if (!input && !output) continue
    const amount = parseTokenUnits(type === 'transfer' ? info.amount : info.tokenAmount?.amount)
    if (input) paid += amount
    if (output) received += amount
  }
  if (!paid || !received || received > MAX_TOKEN_AMOUNT ||
      paid !== data.readBigUInt64LE(1) || received < data.readBigUInt64LE(9)) {
    throw new Error('incomplete_swap_transfers')
  }
  const qty = Number(sell ? paid : received) / 10 ** market.baseDecimals
  const notionalQuote = Number(sell ? received : paid) / 10 ** market.quoteDecimals
  return { side: sell ? 'sell' as const : 'buy' as const, qty, notionalQuote, priceQuote: notionalQuote / qty }
}

export async function decodeTrades(
  market: Market,
  transactions: Iterable<ParsedTransactionWithMeta> | AsyncIterable<ParsedTransactionWithMeta>,
  connection: Connection,
) {
  const { program, address } = market
  // The SDK creates distinct PublicKey objects even for the same vault.
  // Reuse encodings only within this decoder window.
  const addresses = new Map<string, string>()
  const text = (key: PublicKey) => {
    const bytes = key.toBuffer()
    const id = bytes.toString('hex')
    let encoded = addresses.get(id)
    if (!encoded) {
      encoded = bs58.encode(bytes)
      addresses.set(id, encoded)
    }
    return encoded
  }
  const swaps: Trade[] = []
  const epochKeys = new Map<bigint, PublicKey>()
  const clears = new Map<bigint, { key: PublicKey; epoch: bigint; execution: Execution }>()
  let created = false
  history: for await (const tx of transactions) {
    for (const { data, accounts, calls, execution } of invocations(tx, program)) {
      if (data[0] === 1) {
        if (!accounts[3]?.equals(address)) continue
        if (!data.subarray(1, 33).equals(market.base.toBuffer()) ||
            !data.subarray(33, 65).equals(market.quote.toBuffer()) ||
            !createdAccount(calls, program, address, text)) throw new Error('invalid_market_creation')
        created = true
        // Instructions and transactions are newest first. Nothing before the
        // verified creation belongs to this market's history.
        break history
      } else if (market.route === 'dlmm') {
        if (accounts[5]?.equals(address)) swaps.push({ ...execution, ...dlmmFill(market, data, accounts, calls, text) })
      } else if (accounts[2]?.equals(address)) {
        const key = accounts[4]
        if (data.length < 9) throw new Error('invalid_epoch_address')
        const epoch = data.readBigUInt64LE(1)
        let expected = epochKeys.get(epoch)
        if (!expected) {
          expected = batchEpochPda(program, address, epoch)
          epochKeys.set(epoch, expected)
        }
        if (!key?.equals(expected)) throw new Error('invalid_epoch_address')
        // Retrying a cleared epoch can succeed. Only the original clear creates its account.
        if (createdAccount(calls, program, key, text)) {
          if (clears.has(epoch)) throw new Error('duplicate_epoch_creation')
          clears.set(epoch, { key, epoch, execution })
        }
      }
    }
  }

  if (!clears.size) return { created, swaps }
  const entries = [...clears.values()]
  const marketBytes = address.toBuffer()
  for (let i = 0; i < entries.length; i += 100) {
    const page = entries.slice(i, i + 100)
    const accounts = await connection.getMultipleAccountsInfo(page.map(item => item.key), 'finalized')
    if (accounts.length !== page.length) throw new Error('invalid_epoch_account')
    for (const [index, { epoch, execution }] of page.entries()) {
      const account = accounts[index]
      if (!account?.owner.equals(program) || account.executable || account.data[0] !== 1 ||
          !account.data.subarray(2, 34).equals(marketBytes)) throw new Error('invalid_epoch_account')
      const state = decodeEpochState(account.data)
      if (state.epoch !== epoch || account.data[42] !== 1) throw new Error('invalid_epoch_state')
      if (!state.totalTokenCleared) continue
      if (!state.priceQ64_64) throw new Error('invalid_epoch_price')
      const priceQuote = Number(state.priceQ64_64) / 2 ** 64 * 10 ** (market.baseDecimals - market.quoteDecimals)
      const qty = Number(state.totalTokenCleared) / 10 ** market.baseDecimals
      swaps.push({ ...execution, priceQuote, qty, notionalQuote: priceQuote * qty })
    }
  }
  return { created, swaps }
}
