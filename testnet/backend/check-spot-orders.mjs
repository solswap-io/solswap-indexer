// Run node check-spot-orders.mjs [--live] from the Worker checkout.
// Compile only the history reader to a disposable file. No site build needed.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import bs58 from 'bs58'
import mints from './deployment/mints.json' with { type: 'json' }
import ids from './deployment/program-ids.json' with { type: 'json' }

const temp = mkdtempSync(join(tmpdir(), 'solswap-history-'))
async function reader() {
  const outfile = join(temp, 'spot.cjs')
  try {
    await build({entryPoints:['src/spotTrades.ts'], bundle:true, platform:'node', outfile})
    return createRequire(import.meta.url)(outfile)
  } finally { rmSync(temp, {recursive:true, force:true}) }
}
const {spotFills} = await reader()
const programId = '6tDpj46pPRtJz2ZmMcpqKCSf8JWs3f64rB2tz1qac87C'
const token = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const dlmm = ids['solswap-dlmm']
const market = '43PudznPwdUuCrPhoYaeiNymWdZYGGiuJSD5D5TDHLGZ'
function example(sell) {
  const [pay, receive] = sell ? [mints.ss, mints.xor] : [mints.xor, mints.ss]
  const route = ['config','status',market,'base','quote','feeBase','feeQuote','oracle','bin',token]
  const accounts = ['executor','owner','pda','walletIn','walletOut','vaultIn','vaultOut',dlmm,...route]
  const execute = { programId, accounts, data:bs58.encode(Buffer.of(1,0,4,0)), stackHeight:1 }
  const data = Buffer.alloc(52)
  data.writeBigUInt64LE(1000n, 1)
  data.writeBigUInt64LE(990n, 9)
  data[0] = 7
  data[17] = Number(sell)
  data[18] = 4
  const swap = {programId:dlmm, data:bs58.encode(data), accounts:['pda','vaultIn','vaultOut',...route], stackHeight:2}
  const transfer = (source, destination, amount, stackHeight = 3) => ({
    programId:token, stackHeight, parsed:{type:'transfer',info:{source,destination,amount}},
  })
  const instructions = [
    swap, transfer('vaultIn',sell?'base':'quote','997'), transfer('vaultIn',sell?'feeBase':'feeQuote','3'),
    transfer(sell?'quote':'base','vaultOut','995'), transfer('vaultOut','walletOut','995',2),
  ]
  const preTokenBalances = [pay,receive,pay,receive].map((mint,i) => ({
    mint, owner:i < 2 ? 'owner' : 'pda', accountIndex:i+3, uiTokenAmount:{amount:'0',decimals:9},
  }))
  return {blockTime:1798550535, transaction:{message:{accountKeys:[...accounts],instructions:[{},execute]}},
    meta:{err:null,preTokenBalances,innerInstructions:[{index:1,instructions}]}}
}

for (const sell of [true,false]) {
  const tx = example(sell)
  const [fill] = spotFills(tx)
  assert.equal(fill.wallet,'owner')
  assert.equal(fill.paid,1000n)
  assert.equal(fill.received,995n)
  assert.equal(fill.payMint,sell ? mints.ss : mints.xor)
  assert.equal(fill.receiveMint,sell ? mints.xor : mints.ss)
  for (const mutate of [
    parent => { parent.programId = 'another program' },
    parent => { parent.data = bs58.encode(Buffer.of(2)) },
    ...[1,2,3,4,5,6,7,10].map(index => parent => { parent.accounts[index] = 'wrong' }),
    (_, calls) => { calls.unshift({stackHeight:2,programId:'wrapper'}); calls[1].stackHeight = 3
      for (const transfer of calls.slice(2)) transfer.stackHeight++ },
  ]) {
    const copy = structuredClone(tx)
    mutate(copy.transaction.message.instructions[1], copy.meta.innerInstructions[0].instructions)
    assert.equal(spotFills(copy)[0].wallet,'pda')
  }
  const calls = tx.meta.innerInstructions[0].instructions
  tx.transaction.message.instructions[1] = calls.shift()
  assert.equal(spotFills(tx)[0].wallet,'pda')
}
console.log('Verified direct swaps, order buys and sells, and unrelated or mismatched parents.')

if (process.argv.includes('--live')) {
  const signature = '3ew3czy45U9rjsP2X8rqyBox6Lmp4aqpf1pctczPjU3A8qpXsx8abje4a5ZSa4zR9UWWeSK4ZQfF9X27HKQr7LsZ'
  const response = await fetch('https://api.testnet.solana.com', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0', id:1, method:'getTransaction',
      params:[signature,{commitment:'finalized',encoding:'jsonParsed',maxSupportedTransactionVersion:0}]}),
  })
  const {result} = await response.json()
  const fills = spotFills(result)
  assert.equal(fills.length,1)
  const [fill] = fills
  assert.equal(fill.position,'1.0')
  assert.equal(fill.wallet,'6dFZf4qLcfQyL4vYQX8HfdvxSq3A3zxkfbYSQ1idMCyY')
  assert.equal(fill.market.address,market)
  assert.equal(fill.payMint,mints.ss)
  assert.equal(fill.receiveMint,mints.xor)
  assert.equal(fill.paid,1000n)
  assert.equal(fill.received,995n)
  console.log('Verified finalized testnet fill', result.slot, fill.position, fill.wallet)
}
