import assert from 'node:assert/strict'
import test from 'node:test'
import { PublicKey, SystemProgram, type Connection, type ParsedTransactionWithMeta } from '@solana/web3.js'
import bs58 from 'bs58'
import { batchEpochPda } from '../batchAuction'
import { decodeTrades, type Market } from '../testnetTrades'

const key = (n: number) => new PublicKey(Buffer.alloc(32, n))
const program = key(1), address = key(2), base = key(3), quote = key(4)
const pool: Market = { program, address, base, quote, route: 'dlmm', baseDecimals: 3, quoteDecimals: 2 }
const batch: Market = { ...pool, route: 'batch' }
const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
const offline = {} as Connection
const instruction = (data: Buffer, accounts: PublicKey[]) => ({ programId: program, accounts, data: bs58.encode(data) })
const creation = instruction(Buffer.concat([Buffer.of(1), base.toBuffer(), quote.toBuffer()]), [key(5), key(6), key(7), address])
const create = (account: PublicKey) => ({
  programId: SystemProgram.programId,
  parsed: { type: 'createAccount', info: { newAccount: account.toBase58(), owner: program.toBase58() } },
})

function tx(instructions: unknown[], inner: unknown[][], signature = 'tx'): ParsedTransactionWithMeta {
  return {
    slot: 42, blockTime: 123,
    transaction: { signatures: [signature], message: { instructions } },
    meta: { err: null, innerInstructions: inner.map((instructions, index) => ({ index, instructions })) },
  } as ParsedTransactionWithMeta
}

const accounts = [key(10), key(11), key(12), key(13), key(14), address, key(16), key(17)]
function swap(sell: boolean) {
  const data = Buffer.alloc(52)
  data[0] = 7
  data.writeBigUInt64LE(sell ? 2000n : 1200n, 1)
  data.writeBigUInt64LE(sell ? 400n : 4000n, 9)
  data[17] = Number(sell)
  return instruction(data, accounts)
}
function transfer(from: number, to: number, amount: number, stackHeight = 3) {
  return { programId: token, stackHeight, parsed: { type: 'transfer', info: {
    source: accounts[from].toBase58(), destination: accounts[to].toBase58(), amount: String(amount),
  } } }
}

test('a router can execute two swaps and unrelated token transfers in a single transaction', async () => {
  const router = { programId: key(18) }
  const routed = tx([router], [[
    { ...swap(true), stackHeight: 2 }, transfer(1, 6, 1994), transfer(1, 4, 6), transfer(7, 2, 400),
    transfer(1, 6, 1000, 2),
    { ...swap(false), stackHeight: 2 }, transfer(1, 7, 1192), transfer(1, 3, 4), transfer(1, 4, 4, 4),
    transfer(6, 2, 4000), transfer(6, 2, 1000, 2),
  ]])
  const setup = tx([creation, instruction(Buffer.of(4), accounts)], [[create(address)], [transfer(1, 6, 500)]])
  const { swaps, created } = await decodeTrades(pool, [routed, setup], offline)
  assert.equal(created, true)
  assert.deepEqual(swaps.map(t => [t.id, t.side, t.qty, t.notionalQuote, t.priceQuote]), [
    ['tx:0.5', 'buy', 4, 12, 3], ['tx:0.0', 'sell', 2, 4, 2],
  ])
})

test('routed swaps require valid call depths and cannot skip a stack level', async () => {
  const router = { programId: key(18) }
  for (const height of [1, -1, 2.5, NaN, undefined]) {
    const routed = tx([router], [[{ ...swap(true), stackHeight: height }, transfer(1, 6, 2000), transfer(7, 2, 400)]])
    await assert.rejects(decodeTrades(pool, [routed], offline), height == null ? /missing_stack_height/ : /invalid_stack_height/)
  }
  const jump = tx([router], [[{ ...swap(true), stackHeight: 2 }, transfer(1, 6, 2000, 4), transfer(7, 2, 400)]])
  await assert.rejects(decodeTrades(pool, [jump], offline), /invalid_stack_height/)
})

test('equivalent public keys share base58 encodings only within one decode window', async t => {
  const rows = Array.from({ length: 32 }, (_, i) => {
    const ix = { ...swap(true), accounts: accounts.map(key => new PublicKey(key.toBuffer())) }
    return tx([ix], [[transfer(1, 6, 2000), transfer(7, 2, 400)]], String(i))
  })
  const encode = t.mock.method(bs58, 'encode')
  assert.equal((await decodeTrades(pool, rows, offline)).swaps.length, 32)
  assert.equal(encode.mock.callCount(), 3)
  await decodeTrades(pool, [rows[0]], offline)
  assert.equal(encode.mock.callCount(), 6)
})

test('another instruction cannot supply a missing output, fee, or account creation', async () => {
  const partial = tx([swap(true), swap(true)], [[transfer(1, 6, 2000)], [transfer(7, 2, 400)]])
  await assert.rejects(decodeTrades(pool, [partial], offline), /incomplete_swap_transfers/)
  await assert.rejects(decodeTrades(pool, [tx([creation], [[create(key(9))]])], offline), /invalid_market_creation/)
  const missing = tx([swap(true)], [])
  missing.meta!.innerInstructions = null
  await assert.rejects(decodeTrades(pool, [missing], offline), /incomplete_trade_history/)
})

test('trades stop at creation and ambiguous instruction groups are rejected', async () => {
  const swapTx = tx([swap(true)], [[transfer(1, 6, 2000), transfer(7, 2, 400)]], 'new')
  const setup = tx([creation], [[create(address)]])
  const older = tx([swap(true)], [[]], 'prior')
  const result = await decodeTrades(pool, [swapTx, setup, older], offline)
  assert.equal(result.created, true)
  assert.deepEqual(result.swaps.map(t => t.signature), ['new'])
  const groups = swapTx.meta!.innerInstructions!
  groups.push(groups[0])
  await assert.rejects(decodeTrades(pool, [swapTx], offline), /invalid_inner_instruction_index/)
  groups.pop()
  groups[0].index = 1
  await assert.rejects(decodeTrades(pool, [swapTx], offline), /invalid_inner_instruction_index/)
})

test('transfer amounts must be canonical u64 values and fit in the output account', async () => {
  const input = transfer(1, 6, 2000)
  const output = transfer(7, 2, 400)
  for (const invalid of ['-1', '0x190', '0400', '18446744073709551616']) {
    output.parsed.info.amount = invalid
    await assert.rejects(decodeTrades(pool, [tx([swap(true)], [[input, output]])], offline), /invalid_solana_token_amount/)
  }
  output.parsed.info.amount = '18446744073709551615'
  const oversized = tx([swap(true)], [[input, output, transfer(7, 2, 1)]])
  await assert.rejects(decodeTrades(pool, [oversized], offline), /incomplete_swap_transfers/)
})

const epoch = 11n
const epochKey = batchEpochPda(program, address, epoch)
const clear = instruction(Buffer.from([7, 11, 0, 0, 0, 0, 0, 0, 0]), [key(1), key(5), address, key(6), epochKey])
const cleared = tx([clear], [[create(epochKey)]], 'original')
function epochData() {
  const data = Buffer.alloc(98)
  data[0] = 1
  address.toBuffer().copy(data, 2)
  data.writeBigUInt64LE(epoch, 34)
  data[42] = 1
  data.writeBigUInt64LE(2n, 58) // Q64.64 price 2, with different base and quote decimals.
  data.writeBigUInt64LE(2000n, 90)
  return data
}
function rpc(data: Buffer, owner = program) {
  return { getMultipleAccountsInfo: async (keys: PublicKey[], commitment: string) => {
    assert.deepEqual(keys, [epochKey])
    assert.equal(commitment, 'finalized')
    return [{ data, owner }]
  } } as unknown as Connection
}

test('a clearing is counted once at its original execution and empty epochs are excluded', async () => {
  const retry = tx([clear], [[]], 'retry')
  const setup = tx([creation], [[create(address)]])
  const { created, swaps } = await decodeTrades(batch, [retry, cleared, setup], rpc(epochData()))
  assert.equal(created, true)
  assert.deepEqual(swaps, [{ id: 'original:0', signature: 'original', slot: 42, timestamp: 123,
    priceQuote: 20, qty: 2, notionalQuote: 40 }])
  assert.deepEqual((await decodeTrades(batch, [retry], offline)).swaps, [])
  await assert.rejects(decodeTrades(batch, [cleared, cleared], offline), /duplicate_epoch_creation/)
  const empty = epochData()
  empty.writeBigUInt64LE(0n, 90)
  assert.deepEqual((await decodeTrades(batch, [cleared], rpc(empty))).swaps, [])
})

test('epoch retries share PDA derivation but every retry still checks its supplied key', async t => {
  const derive = t.mock.method(PublicKey, 'findProgramAddressSync')
  const retry = tx([clear], [[]], 'retry')
  const { swaps } = await decodeTrades(batch, [retry, retry, cleared], rpc(epochData()))
  assert.equal(derive.mock.callCount(), 1)
  assert.deepEqual(swaps.map(trade => trade.signature), ['original'])
  const other = { ...clear, accounts: [...clear.accounts.slice(0, 4), key(21)] }
  await assert.rejects(decodeTrades(batch, [retry, tx([other], [[]])], offline), /invalid_epoch_address/)
  await assert.rejects(decodeTrades(batch, [tx([instruction(Buffer.of(7), clear.accounts)], [[]])], offline),
    /invalid_epoch_address/)
})

test('epoch responses reject extra or executable accounts and noncanonical cleared flags', async () => {
  const account = { owner: program, data: epochData() }
  for (const response of [[], [account, account], [{ ...account, executable: true }]]) {
    const connection = { getMultipleAccountsInfo: () => response } as unknown as Connection
    await assert.rejects(decodeTrades(batch, [cleared], connection), /invalid_epoch_account/)
  }
  account.data[42] = 2
  await assert.rejects(decodeTrades(batch, [cleared], rpc(account.data)), /invalid_epoch_state/)
})

test('clear records require the matching epoch PDA, program, market, number and cleared state', async () => {
  const invalid = { ...clear, accounts: [...clear.accounts.slice(0, 4), key(23)] }
  await assert.rejects(decodeTrades(batch, [tx([invalid], [[create(key(23))]])], offline), /invalid_epoch_address/)
  await assert.rejects(decodeTrades(batch, [cleared], rpc(epochData(), key(24))), /invalid_epoch_account/)
  for (const offset of [2, 34, 42, 58]) {
    const bad = epochData()
    bad[offset] = 0
    await assert.rejects(decodeTrades(batch, [cleared], rpc(bad)), /invalid_epoch/)
  }
})
