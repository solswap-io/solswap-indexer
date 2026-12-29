// node --test ops/test-service.mjs — no signer, external requests, or deploy.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { executorCredential, openDatabase, start } from './service.mjs'

const origin = 'https://test.solswap.io'
const advance = '/api/orders/advance'
const health = '/api/orders/health'
const post = { method: 'POST', headers: { Origin: origin } }
const pause = () => new Promise(resolve => setImmediate(resolve))

function state(t) {
  const directory = mkdtempSync(join(tmpdir(), 'solswap-state-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

async function local(t, handler, secret) {
  const events = []
  const service = await start({
    worker: { fetch: handler }, directory: state(t), port: 0, secret,
    report: event => events.push(event),
  })
  t.after(() => service.close())
  assert.equal(service.address.address, '127.0.0.1')
  const base = 'http://127.0.0.1:' + service.address.port
  return { events, get: (path, init) => fetch(base + path, init) }
}

test('migrations apply in order once, preserve state and implement the complete DB interface', async t => {
  const path = state(t)
  let db = openDatabase(path)
  const insert = db.DB.prepare(
    'INSERT INTO order_tick(singleton,next_check,turn,discovery) VALUES (1, ?, ?, ?) RETURNING turn'
  )
  assert.equal((await insert.bind(101, 3, '{}').first()).turn, 3)
  const update = db.DB.prepare('UPDATE order_tick SET discovery=? WHERE turn=?')
  assert.equal((await update.bind('updated', 3).run()).meta.changes, 1)
  assert.equal((await update.bind('wrong', 4).run()).meta.changes, 0)
  assert.equal(await db.DB.prepare('SELECT * FROM pool_history').first(), null)
  assert.deepEqual((await db.DB.prepare('SELECT * FROM program_coverage').all()).results, [])
  db.close()
  db = openDatabase(path)
  assert.equal((await db.DB.prepare('SELECT * FROM order_tick').all()).results[0].discovery, 'updated')
  db.close()
})

test('a partial migration rolls back atomically and changed SQL is rejected', async t => {
  const path = state(t)
  const schema = join(path, 'schema')
  mkdirSync(schema)
  writeFileSync(join(schema, '01.sql'), 'CREATE TABLE sample (n INTEGER);')
  writeFileSync(join(schema, '02.sql'), 'malformed')
  assert.throws(() => openDatabase(path, schema))
  writeFileSync(join(schema, '02.sql'), 'INSERT INTO sample VALUES (17);')
  const db = openDatabase(path, schema)
  assert.equal((await db.DB.prepare('SELECT n FROM sample').first()).n, 17)
  db.close()
  writeFileSync(join(schema, '02.sql'), 'INSERT INTO sample VALUES (18);')
  assert.throws(() => openDatabase(path, schema), /changed_migration/)
})

test('credential conversion checks byte range and never includes input in errors', () => {
  for (const input of ['invalid-sensitive-data', '[]', JSON.stringify(Array(64).fill(256))]) {
    const bytes = Buffer.from(input)
    assert.throws(() => executorCredential(bytes), { message: 'invalid_executor_credential' })
    assert(bytes.every(n => n === 0))
  }
  const bytes = Buffer.from(JSON.stringify(Array(64).fill(0)))
  assert.equal(executorCredential(bytes), Buffer.alloc(64).toString('base64'))
  assert(bytes.every(n => n === 0))
})

test('indexer preserves its public URL and payload, strips untrusted headers and keeps credentials private', async t => {
  let observed
  const { get } = await local(t, async (request, env) => {
    if (request.url === origin + advance) return Response.json({ status: 'idle' })
    observed = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers),
      body: await request.text(), env: Object.keys(env) }
    return Response.json({ ok: true }, { status: 202, headers: { 'x-test': 'yes' } })
  }, 'fixture')
  const path = '/api/indexer/v1/tokens/metadata?mode=a%2Fb'
  const body = JSON.stringify({ list: ['SS'] })
  const result = await get(path, { method: 'POST', body,
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': 'spoof', 'x-real-ip': '192.0.2.2' } })
  assert.equal(result.status, 202)
  assert.equal(result.headers.get('x-test'), 'yes')
  assert.deepEqual(await result.json(), { ok: true })
  assert.equal(observed.url, origin + path)
  assert.equal(observed.method, 'POST')
  assert.equal(observed.body, body)
  assert.equal(observed.headers['cf-connecting-ip'], '192.0.2.2')
  assert.deepEqual(observed.env, ['DB'])
  assert.equal((await get(path, { method: 'POST', body: 'x'.repeat(65537) })).status, 413)
  assert.equal((await get('/')).status, 404)
  assert.equal((await get('/api/other')).status, 404)
})

test('read-only mode does not schedule or submit and enforces origin, method, query and body checks', async t => {
  let calls = 0
  const { get } = await local(t, () => { calls++ })
  assert.equal((await get(advance)).status, 405)
  assert.equal((await get(health, post)).status, 405)
  assert.equal((await get(advance, { method: 'POST' })).status, 403)
  assert.equal((await get(advance, { method: 'POST', headers: { Origin: 'https://wrong.invalid' } })).status, 403)
  assert.equal((await get(advance + '?force=1', post)).status, 403)
  assert.equal((await get(advance, { ...post, body: 'anything' })).status, 403)
  assert.equal((await get(advance, post)).status, 503)
  assert.deepEqual(await (await get(health)).json(), { ready: false, lastCheck: null, lastStatus: null })
  assert.equal(calls, 0)
})

test('timer and HTTP cannot overlap, even when a scan takes longer than 30s', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let release
  const outstanding = new Promise(resolve => { release = resolve })
  let calls = 0
  const { events, get } = await local(t, async (request, env) => {
    calls++
    assert.equal(request.url, origin + advance)
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.get('origin'), origin)
    assert.equal(request.body, null)
    assert.equal(env.TESTNET_ORDER_EXECUTOR, 'test-only')
    assert.equal(typeof env.DB.prepare, 'function')
    await outstanding
    return Response.json({ status: 'idle', unexpected: 'not public' })
  }, 'test-only')
  try {
    assert.equal(calls, 1)
    t.mock.timers.tick(30_000)
    assert.deepEqual(await (await get(advance, post)).json(), { status: 'cooldown' })
    assert.equal(calls, 1)
  } finally { release() }
  await pause()
  t.mock.timers.tick(29_999)
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  await pause()
  assert.equal(calls, 2)
  const info = await get(health)
  assert.equal(info.headers.get('cache-control'), 'no-store')
  const status = await info.json()
  assert.equal(status.ready, true)
  assert.equal(status.lastStatus, 'idle')
  assert(Number.isFinite(Date.parse(status.lastCheck)))
  assert(!JSON.stringify(events).includes('test-only'))
})

test('exposes only an accepted public signature and safe statuses, and recovers after rejection', async t => {
  let calls = 0
  const signature = 'A'.repeat(88)
  const { events, get } = await local(t, async () => {
    if (++calls === 1) throw Error('server detail')
    return Response.json({ status: 'submitted', signature, metadata: 'server detail' })
  }, 'never-logged')
  await pause()
  assert.equal((await (await get(health)).json()).ready, false)
  assert.deepEqual(await (await get(advance, post)).json(), { status: 'submitted', signature })
  assert.equal((await (await get(health)).json()).lastStatus, 'submitted')
  assert.equal(events.at(-1).signature, signature)
  assert(!/never-logged|server detail/.test(JSON.stringify(events)))
})

test('real bundle serves metadata and validates method and body without external RPC', async t => {
  const localFetch = globalThis.fetch
  let external = 0
  globalThis.fetch = (input, init) => {
    if (String(input).startsWith('http://127.0.0.1:')) return localFetch(input, init)
    external++
    throw Error('unexpected_external_request')
  }
  t.after(() => { globalThis.fetch = localFetch })
  const worker = (await import('../backend/dist/server/index.js')).default
  const { get } = await local(t, (req, env) => worker.fetch(req, env))
  const info = await get('/api/indexer/v1/service-info')
  assert.equal(info.status, 200)
  const data = await info.json()
  assert.equal(data.serviceId, 'solswap-indexer-testnet')
  assert.equal(data.chainId, 'solana:testnet')
  assert.equal(data.publicBaseUrl, origin)
  assert.equal((await get('/api/indexer/v1/health', { method: 'OPTIONS' })).status, 204)
  assert.equal((await get('/api/indexer/v1/tokens/metadata', {method:'POST',body:'not-json'})).status, 415)
  assert.equal(external, 0)
})

test('real indexer appends a finalized fill to SQLite and reuses the checkpoint after restart', async t => {
  const directory = state(t)
  const pool = '43PudznPwdUuCrPhoYaeiNymWdZYGGiuJSD5D5TDHLGZ'
  const base = '8UncJXGKBCKCAsNi1eCLecZLpZZUbHV1MxXn8LsDcoZ7'
  const quote = 'rUYCMj17t7qdEpbviKCyHen7i2MBiqGTAzocF7Tgq1J'
  const dlmm = 'AXfMQ1Ghs9taiR1EFvkgBU55AQKtGj9PXtQWmwcu95Sa'
  const token = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
  const prior = 'A'.repeat(88), signature = 'B'.repeat(88)
  const db = openDatabase(directory)
  await db.DB.prepare('INSERT INTO pool_history VALUES (?, ?, ?, ?, ?, ?)')
    .bind(pool, 1, prior, 101, '[]', 1).run()
  db.close()

  const transfer = (source, destination, amount) => ({
    programId: token, stackHeight: 2, parsed: { type: 'transfer', info: { source, destination, amount } },
  })
  const trade = {
    blockTime: 1798550535, slot: 102,
    transaction: { signatures: [signature], message: {
      accountKeys: ['in', 'out'], instructions: [{
        programId: dlmm, accounts: ['wallet', 'in', 'out', 'config', 'module', pool, 'base', 'quote'],
        data: '2u5DfE71me4ZvBi2CfPS2XGLrP3iYScYsqUrksnfF9kQvz9gMPtLSVbHkQ4UaYRwdNxJyyy',
      }],
    } },
    meta: {
      err: null,
      preTokenBalances: [base, quote].map((mint, accountIndex) => ({
        accountIndex, mint, owner: 'wallet', uiTokenAmount: { amount: '0', decimals: 9 },
      })),
      innerInstructions: [{ index: 0, instructions: [
        transfer('in', 'base', '997'), transfer('in', 'fee', '3'), transfer('quote', 'out', '995'),
      ] }],
    },
  }
  const calls = []
  const handle = ({ id, method, params }) => {
    calls.push(method)
    const ok = result => ({ jsonrpc: '2.0', id, result })
    if (method === 'getGenesisHash') return ok('4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY')
    if (method === 'getSlot') return ok(103)
    if (method === 'getSignaturesForAddress') {
      assert.equal(params[0], pool)
      assert.equal(params[1].commitment, 'finalized')
      return ok([signature, prior].map((sig, i) => ({
        signature: sig, slot: 102 - i, confirmationStatus: 'finalized', err: null, memo: null, blockTime: 1798550535 - i,
      })))
    }
    assert.equal(method, 'getTransaction')
    assert.equal(params[0], signature)
    return ok(trade)
  }
  const localFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), 'https://solana-testnet-rpc.publicnode.com')
    const request = JSON.parse(init.body)
    return Response.json(Array.isArray(request) ? request.map(handle) : handle(request))
  }
  t.after(() => { globalThis.fetch = localFetch })
  const worker = (await import('../backend/dist/server/index.js')).default
  for (let i = 0; i < 2; i++) {
    const service = await start({ worker, directory, port: 0, report: () => {} })
    try {
      const response = await localFetch('http://127.0.0.1:' + service.address.port + '/api/indexer/v1/markets/' + pool + '/trades')
      const data = await response.json()
      assert.equal(response.status, 200, JSON.stringify(data))
      assert.equal(data.scanned, 2)
      assert.equal(data.trades.length, 1)
      assert.equal(data.trades[0].side, 'sell')
      assert.equal(data.trades[0].signature, signature)
      assert.equal(data.trades[0].qty, 1000 / 1e9)
    } finally { await service.close() }
  }
  assert.equal(calls.filter(method => method === 'getSignaturesForAddress').length, 1)
  const reopened = openDatabase(directory)
  const head = await reopened.DB.prepare('SELECT * FROM pool_history WHERE pool=? ORDER BY scanned DESC LIMIT 1')
    .bind(pool).first()
  assert.equal(head.signature, signature)
  assert.equal(head.slot, 102)
  assert.equal(head.scanned, 2)
  assert(head.synced_at > 1)
  reopened.close()
})

test('secondary markets verify the archive chain and a finalized matching cursor', async t => {
  const pool = 'EPm7oqrKMW2FBu7kdBu676Lwmmm5tpnEACCYzkThSKn2'
  const signature = 'B'.repeat(88)
  const genesis = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'
  const archive = 'https://api.testnet.solana.com'
  const worker = (await import('../backend/dist/server/index.js')).default
  const db = openDatabase(state(t))
  const orig = globalThis.fetch
  t.after(() => { globalThis.fetch=orig; db.close() })
  await db.DB.prepare('INSERT INTO pool_history VALUES (?, ?, ?, ?, ?, ?)')
    .bind(pool, 7, signature, 481193067, '[]', 0).run()
  let wrongNetwork = true
  const queries = []
  globalThis.fetch = async (url, {body}) => {
    const {id,method,params} = JSON.parse(body)
    const respond = result => Response.json({jsonrpc:'2.0',id,result})
    if (method === 'getGenesisHash') return respond(url === archive && wrongNetwork ? 'another-network' : genesis)
    if (method === 'getSlot') return respond(482000001)
    queries.push([url,method,params[0],params[1].commitment])
    return respond([{signature, slot:481193067, blockTime:1798330753, confirmationStatus:'finalized', err:null, memo:null}])
  }
  const read = () => worker.fetch(new Request(origin+'/api/indexer/v1/markets/'+pool+'/trades'), {DB:db.DB})
  assert.ok(!(await read()).ok)
  assert.equal(queries.length, 0)
  wrongNetwork=false
  const response=await read()
  assert.equal(response.status,200)
  assert.equal((await response.json()).scanned,7)
  assert.deepEqual(queries,[[archive,'getSignaturesForAddress',pool,'finalized']])
})
