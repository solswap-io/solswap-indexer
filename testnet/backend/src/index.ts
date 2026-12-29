import type { HistoryDB } from './poolHistory'
import { spotMarkets } from './dlmm'
import previous from '../deployment/previous-testnet.json'
import { walletCoverage } from './coverage'
import { WorkerRouter, type FastifyReply } from './workerRouter'
import { PublicKey } from '@solana/web3.js'

import { loadConfig, type Config } from './config'
import { IndexerService } from './indexerService'
import type { CandleInterval } from './models'
import { openApiFor } from './openapi'
import { networks } from './solanaIdentity'
import { BoundedRateLimiter } from './rateLimit'

const started = Date.now()

const allowedIntervals = new Set<CandleInterval>(['1m', '5m', '15m', '1h', '4h', '1d'])

function normalizePublicKey(value: unknown, reply: FastifyReply): string | null {
  if (typeof value !== 'string') {
    reply.status(400)
    return null
  }
  try {
    return new PublicKey(value).toBase58()
  } catch {
    reply.status(400)
    return null
  }
}

function queryString(value: unknown): string | undefined | null {
  if (value == null) return undefined
  return typeof value === 'string' ? value : null
}

function normalizeSignature(value: unknown, reply: FastifyReply): string | null {
  const signature = queryString(value)
  if (signature === undefined) return null
  if (!signature || !/^[1-9A-HJ-NP-Za-km-z]{64,128}$/.test(signature)) {
    reply.status(400)
    return null
  }
  return signature
}

function parseLimit(value: unknown, fallback: number, max: number): number | null {
  const raw = queryString(value)
  if (raw === null) return null
  if (raw === undefined || raw.trim().length === 0) return fallback
  if (!/^[1-9][0-9]{0,5}$/.test(raw)) return null
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) return null
  return Math.min(parsed, max)
}

function historyPage(query: unknown, reply: FastifyReply): { before: string | null; limit: number } | { error: string } {
  const { before: rawBefore, limit: rawLimit } = query as { before?: unknown; limit?: unknown }
  const limit = parseLimit(rawLimit, 50, 250)
  if (limit == null) {
    reply.status(400)
    return errorBody('invalid_limit')
  }
  const before = normalizeSignature(rawBefore, reply)
  if (rawBefore != null && before == null) return errorBody('invalid_before')
  return { before, limit }
}

function errorBody(error: string) {
  return { error }
}

export function startupLogContext(config: Config) {
  return { host: config.host, port: config.port }
}

export function safeErrorLogContext(error: unknown) {
  const candidate = error && typeof error === 'object' ? (error as { name?: unknown; code?: unknown }) : {}
  const errorName =
    typeof candidate.name === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(candidate.name)
      ? candidate.name
      : 'Error'
  const errorCode =
    typeof candidate.code === 'string' && /^[A-Z0-9_-]{1,64}$/.test(candidate.code)
      ? candidate.code
      : undefined
  return errorCode ? { errorName, errorCode } : { errorName }
}

const config = loadConfig()
const rateLimiter = new BoundedRateLimiter({
  windowMs: config.rateLimitWindowMs,
  max: config.rateLimitMax,
  maxKeys: config.rateLimitMaxKeys,
  globalWindowMs: config.rateLimitGlobalWindowMs,
  globalMax: config.rateLimitGlobalMax,
})

export function buildApp(db?: HistoryDB) {
  // Only the limiter is shared. I/O and in-flight promises belong to this request.
  const service = new IndexerService(config, 'testnet', db)
  const network = service.network
  const identity = networks[network]
  const { serviceId, ecosystem, chainId, publicBaseUrl } = identity
  const serviceIdentity = { serviceId, ecosystem, chainId, network }
  const openApiSpec = openApiFor(identity)
  const app = new WorkerRouter(config.httpBodyLimitBytes, service)
  const serviceInfo = {
    schemaVersion: 1,
    ...serviceIdentity,
    serviceName: 'Solswap Indexer',
    publicBaseUrl,
    readOnly: true,
    walletCoverage,
    spotMarkets: [...spotMarkets.values()].map(({symbol,address,key}) =>
      ({symbol, poolAddress:address, marketKey:key})),
    previousTestnet: {
      syncedAt: previous.syncedAt, dlmmProgram: previous.dlmmProgram, batchProgram: previous.batchProgram,
      markets: previous.markets.map(({symbol,poolAddress,marketKey,batchAddress}) =>
        ({symbol,poolAddress,marketKey,batchAddress})),
    },
    capabilities: [
      'wallet-balances',
      'wallet-assets',
      'wallet-state',
      'wallet-transactions',
      'token-metadata',
      'token-metadata-batch',
      'token-2022-extension-metadata',
      'solswap-swaps',
      'spot-positions',
      'pending-intents',
      'market-swaps',
      'market-trades',
      'dlmm-liquidity',
      'market-candles',
      'market-overview',
      'portfolio',
      'primitive-positions',
      'primitive-markets',
      'primitive-history',
    ],
    endpoints: {
      health: '/api/indexer/v1/health',
      openapi: '/api/indexer/v1/openapi.json',
      balances: '/api/indexer/v1/accounts/{wallet}/balances',
      assets: '/api/indexer/v1/accounts/{wallet}/assets',
      state: '/api/indexer/v1/accounts/{wallet}/state',
      transactions: '/api/indexer/v1/accounts/{wallet}/txs',
      tokenMetadata: '/api/indexer/v1/tokens/{mint}/metadata',
      tokenMetadataBatch: '/api/indexer/v1/tokens/metadata',
      swaps: '/api/indexer/v1/accounts/{wallet}/swaps',
      spotPositions: '/api/indexer/v1/accounts/{wallet}/spot-positions',
      pendingIntents: '/api/indexer/v1/accounts/{wallet}/pending-intents',
      liquidity: '/api/indexer/v1/markets/{marketAddress}/liquidity',
      walletLiquidity: '/api/indexer/v1/accounts/{wallet}/liquidity',
      marketTrades: '/api/indexer/v1/markets/{marketAddress}/trades',
      marketSwaps: '/api/indexer/v1/markets/{marketAddress}/swaps',
      marketCandles: '/api/indexer/v1/markets/{marketAddress}/candles',
      marketOverview: '/api/indexer/v1/markets/{marketAddress}/overview',
      portfolio: '/api/indexer/v1/accounts/{wallet}/portfolio',
      primitivePositions: '/api/indexer/v1/accounts/{wallet}/primitives',
      primitiveWalletHistory: '/api/indexer/v1/accounts/{wallet}/primitives/history',
      primitiveMarkets: '/api/indexer/v1/primitives/markets',
      primitiveMarketOverview: '/api/indexer/v1/primitives/markets/{marketAddress}/overview',
      primitiveMarketHistory: '/api/indexer/v1/primitives/markets/{marketAddress}/history',
    },
  }

  app.addHook('onRequest', async (request, reply) => {
    reply.header('access-control-allow-origin', config.corsAllowOrigin)
    reply.header('access-control-allow-methods', 'GET,POST,OPTIONS')
    reply.header('access-control-allow-headers', 'content-type')

    if (request.method === 'OPTIONS') {
      return reply.status(204).send()
    }

    const now = Date.now()
    const key = request.ip ?? 'unknown'
    const result = rateLimiter.check(key, now)
    reply.header('x-ratelimit-limit', result.limit.toString())
    reply.header('x-ratelimit-remaining', result.remaining.toString())
    reply.header('x-ratelimit-reset', Math.ceil(result.resetAt / 1000).toString())

    if (!result.allowed) {
      reply.header('retry-after', Math.max(1, Math.ceil((result.resetAt - now) / 1000)).toString())
      return reply.status(429).send(errorBody('rate_limit_exceeded'))
    }
  })

  app.setErrorHandler((error, _request, reply) => {
    const statusCode =
      error && typeof error === 'object' && 'statusCode' in error
        ? (error as { statusCode?: unknown }).statusCode
        : undefined
    if (statusCode === 413) {
      return reply.status(413).send(errorBody('payload_too_large'))
    }
    if (statusCode === 415) {
      return reply.status(415).send(errorBody('unsupported_media_type'))
    }
    if (statusCode === 400) {
      return reply.status(400).send(errorBody('invalid_request'))
    }
    const cause = error instanceof Error && error.cause ? error.cause : error
    const upstream = (cause as { status?: number } | null)?.status
    const rpcCode = (cause as { code?: unknown } | null)?.code
    if (cause instanceof Error && cause.message === 'incomplete_liquidity_history') {
      return reply.status(503).send(errorBody('incomplete_liquidity_history'))
    }
    if (cause instanceof Error && cause.message === 'incomplete_trade_history') {
      return reply.status(503).send(errorBody('incomplete_trade_history'))
    }
    if (rpcCode === -32016 || (cause instanceof Error && cause.message === 'index_refresh_required')) {
      return reply.status(503).send(errorBody('index_refresh_required'))
    }
    if (upstream === 403 || upstream === 401) {
      return reply.status(503).send(errorBody('testnet_rpc_method_unavailable'))
    }
    if (upstream === 429 || rpcCode === 429) {
      return reply.status(503).header('retry-after', '10').send(errorBody('testnet_rpc_rate_limited'))
    }
    if (upstream === 408 || upstream === 425 || (typeof upstream === 'number' && upstream >= 500)) {
      return reply.status(503).send(errorBody('testnet_rpc_unavailable'))
    }
    console.error(safeErrorLogContext(error), 'request failed')
    reply.status(500).send(errorBody('internal_error'))
  })

  app.get('/api/indexer/v1/health', async () => ({
    ok: true,
    ...serviceIdentity,
    ...(await service.getClusterHealth()),
    capabilities: service.getCapabilities(),
  }))

  app.get('/api/indexer/v1/service-info', async () => serviceInfo)

  app.get('/api/indexer/v1/accounts/:wallet/balances', async (request, reply) => {
    const params = request.params as { wallet: string }
    const wallet = normalizePublicKey(params.wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    return service.getWalletBalances(wallet)
  })

  app.get('/api/indexer/v1/accounts/:wallet/assets', async (request, reply) => {
    const params = request.params as { wallet: string }
    const wallet = normalizePublicKey(params.wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    return service.getWalletAssets(wallet)
  })

  app.get('/api/indexer/v1/accounts/:wallet/state', async (request, reply) => {
    const params = request.params as { wallet: string }
    const wallet = normalizePublicKey(params.wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    return service.getWalletState(wallet)
  })

  app.get('/api/indexer/v1/accounts/:wallet/txs', async (request, reply) => {
    const params = request.params as { wallet: string }
    const query = request.query as { before?: unknown; limit?: unknown }
    const wallet = normalizePublicKey(params.wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    const limit = parseLimit(query.limit, Math.min(50,config.accountScanLimit), Math.min(config.accountScanLimit, 250))
    if (limit == null) {
      reply.status(400)
      return errorBody('invalid_limit')
    }
    const before = normalizeSignature(query.before, reply)
    if (query.before != null && before == null) return errorBody('invalid_before')
    return service.getWalletTransactions(wallet, before, limit)
  })

  app.get('/api/indexer/v1/tokens/:mint/metadata', async (request, reply) => {
    const params = request.params as { mint: string }
    const mint = normalizePublicKey(params.mint, reply)
    if (!mint) return errorBody('invalid_mint')
    return service.getTokenMetadata(mint)
  })

  app.post('/api/indexer/v1/tokens/metadata', async (request, reply) => {
    const body = request.body as { mints?: unknown } | undefined
    if (!Array.isArray(body?.mints) || body.mints.length === 0 || body.mints.length > 100) {
      reply.status(400)
      return errorBody('invalid_mints')
    }

    const mints: string[] = []
    for (const mintValue of body.mints) {
      if (typeof mintValue !== 'string') {
        reply.status(400)
        return errorBody('invalid_mints')
      }
      const mint = normalizePublicKey(mintValue, reply)
      if (!mint) return errorBody('invalid_mint')
      mints.push(mint)
    }

    return service.getTokenMetadataBatch(mints)
  })

  app.get('/api/indexer/v1/accounts/:wallet/swaps', async (request, reply) => {
    const params = request.params as { wallet: string }
    const query = request.query as { marketKey?: string }
    const wallet = normalizePublicKey(params.wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    return service.getWalletSwaps(wallet, query.marketKey ?? null)
  })

  app.get('/api/indexer/v1/accounts/:wallet/spot-positions', async (request, reply) => {
    const params = request.params as { wallet: string }
    const wallet = normalizePublicKey(params.wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    return service.getSpotPositions(wallet)
  })

  app.get('/api/indexer/v1/accounts/:wallet/pending-intents', async (request, reply) => {
    const params = request.params as { wallet: string }
    const query = request.query as { marketAddress?: string }
    const wallet = normalizePublicKey(params.wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    if (query.marketAddress && !normalizePublicKey(query.marketAddress, reply)) {
      return errorBody('invalid_market')
    }
    return service.getPendingIntents(wallet, query.marketAddress || null)
  })

  app.get('/api/indexer/v1/accounts/:wallet/portfolio', async (request, reply) => {
    const wallet = normalizePublicKey((request.params as { wallet: string }).wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    return service.getPortfolio(wallet)
  })

  app.get('/api/indexer/v1/accounts/:wallet/primitives', async (request, reply) => {
    const wallet = normalizePublicKey((request.params as { wallet: string }).wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    return service.getPrimitivePositions(wallet)
  })

  app.get('/api/indexer/v1/accounts/:wallet/primitives/history', async (request, reply) => {
    const wallet = normalizePublicKey((request.params as { wallet: string }).wallet, reply)
    if (!wallet) return errorBody('invalid_wallet')
    const page = historyPage(request.query, reply)
    if ('error' in page) return page
    const { market } = request.query as { market?: unknown }
    const marketAddress = market == null ? null : normalizePublicKey(market, reply)
    if (market != null && !marketAddress) return errorBody('invalid_market')
    return service.getPrimitiveWalletHistory(wallet, page.before, page.limit, marketAddress)
  })

  app.get('/api/indexer/v1/primitives/markets', async () => service.getPrimitiveMarkets())

  app.get('/api/indexer/v1/primitives/markets/:marketAddress/overview', async (request, reply) => {
    const market = normalizePublicKey((request.params as { marketAddress: string }).marketAddress, reply)
    if (!market) return errorBody('invalid_market')
    return service.getPrimitiveMarketOverview(market)
  })

  app.get('/api/indexer/v1/primitives/markets/:marketAddress/history', async (request, reply) => {
    const market = normalizePublicKey((request.params as { marketAddress: string }).marketAddress, reply)
    if (!market) return errorBody('invalid_market')
    const page = historyPage(request.query, reply)
    if ('error' in page) return page
    return service.getPrimitiveMarketHistory(market, page.before, page.limit)
  })

  app.get('/api/indexer/v1/markets/:marketAddress/liquidity', async (request, reply) => {
    const market = normalizePublicKey(request.params.marketAddress,reply)
    if (!market) return errorBody('invalid_market')
    const spot = spotMarkets.get(market)
    if (!spot) return reply.status(404).send(errorBody('unsupported_market'))
    const before = normalizeSignature(request.query.before,reply)
    if (request.query.before != null && !before) return errorBody('invalid_before')
    return service.getLiquidity(before,null,spot)
  })

  app.get('/api/indexer/v1/accounts/:wallet/liquidity', async (request, reply) => {
    const wallet = normalizePublicKey(request.params.wallet,reply)
    if (!wallet) return errorBody('invalid_wallet')
    const before = normalizeSignature(request.query.before,reply)
    if (request.query.before != null && !before) return errorBody('invalid_before')
    return service.getLiquidity(before,wallet)
  })

  app.get('/api/indexer/v1/markets/:marketAddress/trades', async (request,reply) => {
    const market = normalizePublicKey(request.params.marketAddress,reply)
    if (!market) return errorBody('invalid_market')
    // Earlier testnet markets use distinct programs and mints. Only the history
    // endpoint exposes the finalized archive, never prices or executable routes.
    const archive = previous.markets.find(row => row.poolAddress === market)
    if (archive) return {
      ...archive, marketAddress:market, serviceId, genesisHash:previous.genesisHash,
      archived:true, complete:true, commitment:'finalized', syncedAt:previous.syncedAt,
    }
    const spot = spotMarkets.get(market)
    if (!spot) return reply.status(404).send(errorBody('unsupported_market'))
    if (!db) return reply.status(503).send(errorBody('index_not_bound'))
    const history = await service.getIndexedTrades(db,spot)
    if ('pending' in history) return reply.status(202).header('retry-after','1').send(history)
    return history
  })

  app.get('/api/indexer/v1/markets/:marketAddress/swaps', async (request, reply) => {
    const market = normalizePublicKey(request.params.marketAddress, reply)
    if (!market) return errorBody('invalid_market')
    const spot = spotMarkets.get(market)
    if (!spot) return reply.status(404).send(errorBody('unsupported_market'))
    const before = normalizeSignature(request.query.before, reply)
    if (request.query.before != null && !before) return errorBody('invalid_before')
    return service.getSpotTrades(spot,before)
  })

  app.get('/api/indexer/v1/markets/:marketAddress/candles', async (request, reply) => {
    const params = request.params as { marketAddress: string }
    const query = request.query as { interval?: CandleInterval; limit?: unknown }
    const marketAddress = normalizePublicKey(params.marketAddress, reply)
    if (!marketAddress) return errorBody('invalid_market')
    const interval = query.interval && allowedIntervals.has(query.interval) ? query.interval : '1h'
    const limit = parseLimit(query.limit, 120, 500)
    if (limit == null) {
      reply.status(400)
      return errorBody('invalid_limit')
    }
    return service.getMarketCandles(marketAddress, interval, limit)
  })

  app.get('/api/indexer/v1/markets/:marketAddress/overview', async (request, reply) => {
    const params = request.params as { marketAddress: string }
    const marketAddress = normalizePublicKey(params.marketAddress, reply)
    if (!marketAddress) return errorBody('invalid_market')
    return service.getMarketOverview(marketAddress)
  })

  app.get('/api/indexer/v1/metrics', async (_request, reply) => {
    reply.header('content-type', 'text/plain; version=0.0.4')
    return [
      '# HELP solswap_indexer_uptime_seconds Process uptime in seconds.',
      '# TYPE solswap_indexer_uptime_seconds gauge',
      `solswap_indexer_uptime_seconds ${Math.floor((Date.now() - started) / 1000)}`,
      '',
    ].join('\n')
  })

  app.get('/api/indexer/v1/openapi.json', async () => openApiSpec)
  app.get('/openapi.json', async () => openApiSpec)
  app.get('/docs', async (_request, reply) => {
    reply.header('content-type', 'text/html; charset=utf-8')
    return '<!doctype html><html><head><title>Solswap Indexer API</title></head><body><h1>Solswap Indexer API</h1><p>OpenAPI: <a href="/api/indexer/v1/openapi.json">/api/indexer/v1/openapi.json</a></p></body></html>'
  })

  return app
}
