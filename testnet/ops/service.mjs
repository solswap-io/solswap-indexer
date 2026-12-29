// Native Node 24 adapter for the Solswap testnet Worker API.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const origin = 'https://test.solswap.io'
const advancePath = '/api/orders/advance'
const migrations = fileURLToPath(new URL('../backend/drizzle/', import.meta.url))
const interval = 30_000

// The migration ledger and DDL commit together so restarting after a failure
// cannot apply the order_tick ALTER TABLE a second time.
export function openDatabase(directory, schema = migrations) {
  const db = new DatabaseSync(join(directory, 'indexer.sqlite'))
  try {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS service_migrations(name TEXT PRIMARY KEY, digest TEXT NOT NULL);`)
    const files = readdirSync(schema).filter(name => name.endsWith('.sql')).sort()
    if (!files.length) throw Error('missing_migrations')
    const applied = db.prepare('SELECT name,digest FROM service_migrations ORDER BY name').all()
    if (applied.length > files.length) throw Error('unknown_migration')
    for (const [index, name] of files.entries()) {
      const sql = readFileSync(join(schema, name), 'utf8')
      const digest = createHash('sha256').update(sql).digest('hex')
      if (index < applied.length) {
        if (applied[index].name !== name || applied[index].digest !== digest) throw Error('changed_migration')
      } else {
        db.exec(sql)
        db.prepare('INSERT INTO service_migrations VALUES (?, ?)').run(name, digest)
      }
    }
    db.exec('COMMIT')
  } catch (error) {
    db.close()
    throw error
  }
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql)
      const bind = (...values) => ({
        bind,
        async first() { return statement.get(...values) ?? null },
        async all() { return { results: statement.all(...values) } },
        async run() { return { meta: { changes: statement.run(...values).changes } } },
      })
      return bind()
    },
  }
  return { DB, close: () => db.close() }
}

export function executorCredential(bytes) {
  let values
  try {
    values = JSON.parse(bytes.toString('utf8'))
    if (!Array.isArray(values) || values.length !== 64 ||
        !values.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) throw Error()
    const raw = Buffer.from(values)
    try { return raw.toString('base64') } finally { raw.fill(0) }
  } catch {
    // Parsing errors can contain the input itself.
    throw Error('invalid_executor_credential')
  } finally {
    bytes.fill(0)
    if (Array.isArray(values)) values.fill(0)
  }
}

function json(value, status = 200) {
  return Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
}

function log(event) {
  console.info(JSON.stringify({ time: new Date().toISOString(), ...event }))
}

// Only this fixed request ever receives the credential. No client-supplied
// values, headers, or URL components are passed to the executor.
function scheduler(worker, DB, secret, report) {
  let pending, timer
  let lastCheck = null, lastStatus = null
  async function check() {
    let result
    try {
      const request = new Request(origin + advancePath, { method: 'POST', headers: { Origin: origin } })
      const response = await worker.fetch(request, { DB, TESTNET_ORDER_EXECUTOR: secret })
      const { status, signature } = await response.json()
      if (!response.ok || !['cooldown', 'idle', 'waiting', 'submitted'].includes(status)) throw Error()
      if (status === 'submitted') {
        if (typeof signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) throw Error()
        result = { status, signature }
      } else {
        result = { status }
      }
    } catch {
      result = { status: 'unavailable' }
    }
    // A cooldown did not actually scan the chain.
    if (result.status !== 'cooldown' || !lastCheck) {
      lastCheck = new Date().toISOString()
      lastStatus = result.status
      report({ event: 'orders', ...result })
    }
    return result
  }
  function advance() {
    if (!secret) return Promise.resolve({ status: 'unconfigured' })
    if (pending) return Promise.resolve({ status: 'cooldown' })
    pending = check().finally(() => { pending = undefined })
    return pending
  }
  return {
    advance,
    start() {
      if (!secret) return
      void advance()
      timer = setInterval(advance, interval)
    },
    async stop() {
      clearInterval(timer)
      await pending
    },
    health() {
      return { ready: !!secret && !!lastCheck && lastStatus !== 'unavailable' &&
        Date.now() - Date.parse(lastCheck) < 3 * interval, lastCheck, lastStatus }
    },
  }
}

async function route(req, worker, DB, orders) {
  if (!req.url.startsWith('/api/') || req.url.includes('#') || req.url.includes('\\') ||
      req.url.length > 4096) return json({ error: 'not_found' }, 404)
  const url = new URL(origin + req.url)
  if (url.pathname === '/api/orders/health') {
    return req.method === 'GET' ? json(orders.health()) : json({ error: 'method' }, 405)
  }
  if (url.pathname === advancePath) {
    if (req.method !== 'POST') return json({ error: 'method' }, 405)
    if (req.url !== advancePath || req.headers.origin !== origin || req.headers['transfer-encoding'] ||
        (req.headers['content-length'] ?? '0') !== '0') return json({ error: 'forbidden' }, 403)
    const result = await orders.advance()
    return json(result, ['unavailable', 'unconfigured'].includes(result.status) ? 503 : 200)
  }
  if (!url.pathname.startsWith('/api/indexer/')) return json({ error: 'not_found' }, 404)
  if (!['GET', 'POST', 'OPTIONS'].includes(req.method)) return json({ error: 'method' }, 405)

  // The loopback proxy overwrites X-Real-IP. Never trust a client-supplied
  // CF-Connecting-IP or an arbitrary forwarding chain for the Worker limiter.
  const ip = req.headers['x-real-ip']
  const headers = new Headers({ 'cf-connecting-ip': isIP(ip) ? ip : req.socket.remoteAddress })
  if (req.headers['content-type']) headers.set('content-type', req.headers['content-type'])
  let body
  if (req.method === 'POST') {
    const chunks = []
    let length = 0
    if (Number(req.headers['content-length']) > 65536) return json({ error: 'payload_too_large' }, 413)
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      length += chunk.length
      if (length > 65536) return json({ error: 'payload_too_large' }, 413)
      chunks.push(chunk)
    }
    if (length) body = Buffer.concat(chunks, length)
  }
  return worker.fetch(new Request(url, { method: req.method, headers, body }), { DB })
}

export async function start({ worker, directory, secret, port = 28967, socketFD, report = log }) {
  const db = openDatabase(directory)
  const orders = scheduler(worker, db.DB, secret, report)
  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    try {
      const response = await route(req, worker, db.DB, orders)
      req.resume()
      const bytes = Buffer.from(await response.arrayBuffer())
      res.writeHead(response.status, Object.fromEntries(response.headers))
      res.end(bytes)
    } catch {
      req.resume()
      report({ event: 'request', status: 'unavailable' })
      res.writeHead(503, { 'cache-control': 'no-store', 'content-type': 'application/json' })
      res.end('{"error":"unavailable"}')
    }
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      if (socketFD !== undefined) server.listen({ fd: socketFD }, resolve)
      else server.listen(port, '127.0.0.1', resolve)
    })
  } catch (error) {
    db.close()
    throw error
  }
  orders.start()
  report({ event: 'listening', status: secret ? 'active' : 'read-only' })
  return {
    address: server.address(),
    async close() {
      await Promise.all([orders.stop(), new Promise(resolve => server.close(resolve))])
      db.close()
    },
  }
}

async function main() {
  const { STATE_DIRECTORY, CREDENTIALS_DIRECTORY } = process.env
  const readOnly = process.argv.length === 3 && process.argv[2] === '--read-only'
  if (!STATE_DIRECTORY || (!readOnly && (process.argv.length !== 2 || !CREDENTIALS_DIRECTORY))) {
    throw Error('invalid_configuration')
  }
  const worker = (await import('../backend/dist/server/index.js')).default
  if (typeof worker?.fetch !== 'function') throw Error('invalid_backend')
  const secret = readOnly ? undefined : executorCredential(readFileSync(join(CREDENTIALS_DIRECTORY, 'executor')))
  // systemd creates the socket and grants access only to Nginx and root.
  const socketFD = process.env.LISTEN_PID === String(process.pid) && process.env.LISTEN_FDS === '1' ? 3 : undefined
  if (!readOnly && socketFD === undefined) throw Error('missing_systemd_socket')
  const service = await start({ worker, directory: STATE_DIRECTORY, secret, socketFD })
  let stopping = false
  async function stop() {
    if (stopping) return
    stopping = true
    await service.close()
    log({ event: 'shutdown', status: 'closed' })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

if (import.meta.main) {
  main().catch(() => {
    log({ event: 'startup', status: 'failed' })
    process.exitCode = 1
  })
}
