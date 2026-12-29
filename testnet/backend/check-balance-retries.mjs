// Run after npm run build. All upstream traffic is intercepted in this process.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const config = JSON.parse(readFileSync(new URL('./deployment/testnet.json', import.meta.url)))
const endpoint = 'https://solana-testnet-rpc.publicnode.com'
const wallet = '11111111111111111111111111111111'
const url = 'https://test.solswap.io/api/indexer/v1/accounts/' + wallet + '/balances'
const genesis = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'
const slot = 481260800
const lamports = 4235525
assert.equal(config.rpcEndpoint, endpoint)
assert.equal(config.rpcRetryAttempts, 2)

let scenario
const originalFetch = globalThis.fetch
globalThis.fetch = async (target, init) => {
  assert.equal(String(target), endpoint)
  assert.equal(init.method, 'POST')
  const { id, method, params } = JSON.parse(init.body)
  const ok = result => Response.json({jsonrpc:'2.0', id, result})
  switch (method) {
    case 'getGenesisHash': return ok(genesis)
    case 'getSlot': return ok(slot)
    case 'getMultipleAccounts':
      assert.equal(params[1].minContextSlot, slot)
      return ok({context:{slot}, value:params[0].map(() => null)})
    case 'getBalance': {
      assert.equal(params[0], wallet)
      assert.equal(params[1].commitment, 'confirmed')
      assert.equal(params[1].minContextSlot, slot)
      if (++scenario.calls <= scenario.failures) {
        const { fault } = scenario
        if (fault === 'stale' || fault === 'ahead') return ok({context:{slot:slot + (fault === 'stale' ? -1 : 65)}, value:lamports + 1})
        if (fault === 'rpc-429') return Response.json({
          jsonrpc:'2.0', id, error:{code:429, message:'Too many requests'},
        })
        if (fault === -32016) return Response.json({
          jsonrpc:'2.0', id, error:{code:fault, message:'Minimum context slot has not been reached'},
        })
        // Do not put the HTTP status in the message. Retry logic must retain it.
        return new Response(fault === 429 ? 'Too many requests' : 'Unavailable', {status:fault})
      }
      return ok({context:{slot}, value:lamports})
    }
    default: assert.fail('Unexpected RPC method ' + method)
  }
}

try {
  const { default: worker } = await import('./dist/server/index.js')
  async function check(fault, failures, calls, expected, error) {
    scenario = { fault, failures, calls:0 }
    const reply = await worker.fetch(new Request(url))
    const body = await reply.json()
    const label = String(fault) + ' with ' + failures + ' injected failures'
    assert.equal(scenario.calls, calls, label + ' native RPC calls')
    assert.equal(reply.status, expected, label + ' response status')
    if (expected === 200) {
      assert.equal(body.wallet, wallet)
      assert.equal(body.native.lamports, String(lamports))
      assert.equal(body.native.uiAmountString, '0.004235525')
      assert.deepEqual(body.tokens, [])
    } else {
      assert.deepEqual(body, {error}, label + ' must not substitute a zero balance')
      if (fault === 429 || fault === 'rpc-429') assert.equal(reply.headers.get('retry-after'), '10')
    }
  }
  await check('healthy', 0, 1, 200)
  for (const fault of [429, 'rpc-429', 408, 425, 503, -32016]) await check(fault, 1, 2, 200)
  await check(429, 2, 2, 503, 'testnet_rpc_rate_limited')
  await check('rpc-429', 2, 2, 503, 'testnet_rpc_rate_limited')
  for (const fault of [408, 425, 503]) await check(fault, 2, 2, 503, 'testnet_rpc_unavailable')
  await check(-32016, 2, 2, 503, 'index_refresh_required')
  await check(403, 1, 1, 503, 'testnet_rpc_method_unavailable')
  await check(403, 2, 1, 503, 'testnet_rpc_method_unavailable')
  for (const fault of ['stale', 'ahead']) await check(fault, 2, 1, 503, 'index_refresh_required')
  await check('healthy', 0, 1, 200)
  console.log('Verified wallet balances, transient and persistent RPC failures, denied methods and stale context')
} finally {
  globalThis.fetch = originalFetch
}
