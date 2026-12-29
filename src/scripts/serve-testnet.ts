import { Connection } from '@solana/web3.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { loadConfig } from '../config'
import { createHttpServer } from '../index'
import { deploymentPairs, TestnetIndexer, verifyTestnet, type Pair } from '../testnetIndexer'

const MAX_CACHED_JSON_BYTES = 2 * 1024 * 1024
type History = Awaited<ReturnType<TestnetIndexer['history']>>
type Encoded = { history: History; body: Buffer; tradesOffset: number }

function encodeHistory(history: History, cache: WeakMap<History['trades'], Encoded>): Buffer {
  const previous = cache.get(history.trades)
  if (previous?.history === history) return previous.body

  // A new timestamp or stale flag needs a fresh header. Only the immutable
  // array can reuse its old JSON. Keep a single body under the size limit.
  const { trades, ...header } = history
  const prefix = JSON.stringify(header).slice(0, -1) + ',"trades":'
  const body = previous
    ? Buffer.concat([Buffer.from(prefix), previous.body.subarray(previous.tradesOffset)])
    : Buffer.from(prefix + JSON.stringify(trades) + '}')
  if (!history.stale && body.length <= MAX_CACHED_JSON_BYTES) {
    cache.set(trades, { history, body, tradesOffset: Buffer.byteLength(prefix) })
  }
  return body
}

export function testnetApp(connection: Connection, pairs: Pair[], warm = false) {
  const config = loadConfig()
  const app = createHttpServer({ ...config, trustedProxyCidrs: [] })
  const indexer = new TestnetIndexer(connection, config.cacheTtlMs)
  const markets = new Map(pairs.map(pair => [pair.batch.address.toBase58(), pair]))
  const encoded = new WeakMap<History['trades'], Encoded>()
  const capabilities = {
    routePrograms: { batch: pairs[0].batch.program.toBase58(), dlmm: pairs[0].dlmm.program.toBase58() },
    quoteMint: pairs[0].batch.quote.toBase58(),
  }
  app.get('/api/indexer/v1/health', async () => ({
    ok: true,
    serviceId: 'solswap-indexer-testnet',
    network: 'testnet',
    ...await indexer.verify(),
    syncedAt: Math.floor(Date.now() / 1000),
    capabilities,
  }))
  app.get<{ Params: { marketAddress: string } }>('/api/indexer/v1/markets/:marketAddress/trades', async (request, reply) => {
    const pair = markets.get(request.params.marketAddress)
    if (!pair) return reply.status(404).send({ error: 'unknown_testnet_market' })
    const history = await indexer.history(pair)
    return reply.type('application/json; charset=utf-8').send(encodeHistory(history, encoded))
  })
  if (warm) {
    app.addHook('onListen', async () => {
      for (const pair of pairs) {
        void indexer.history(pair).then(
          data => console.log(data.marketAddress, data.trades.length, 'trades', data.complete ? 'complete' : 'partial'),
          () => console.warn('Initial backfill failed. Will retry on demand for', pair.batch.address.toBase58()),
        )
      }
    })
  }
  return app
}

async function start() {
  const directory = process.argv[2] ?? '../solswap/scripts'
  const read = (name: string) => JSON.parse(readFileSync(join(directory, name), 'utf8'))
  const connection = new Connection('https://api.testnet.solana.com', 'finalized')
  await verifyTestnet(connection)
  const pairs = await deploymentPairs(connection, read('testnet_programs.json'), read('testnet_mints.json'))
  const app = testnetApp(connection, pairs, true)
  console.log('Testnet indexer listening on', await app.listen({ host: '127.0.0.1', port: 18789 }))
}

if (require.main === module) {
  start().catch(error => {
    console.error('Unable to start the testnet indexer', error.message)
    process.exitCode = 1
  })
}
