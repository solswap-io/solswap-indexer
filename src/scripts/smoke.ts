import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { PublicKey } from '@solana/web3.js'

import { decodeEpochState } from '../batchAuction'
import { buildApp, safeErrorLogContext, startupLogContext } from '../index'
import type { Config } from '../config'
import { IndexerService } from '../indexerService'
import { BoundedRateLimiter } from '../rateLimit'
import { PRODUCTION_ORIGIN, SOLANA_MAINNET_GENESIS_HASH, SOLANA_TESTNET_GENESIS_HASH } from '../solanaIdentity'

const VALID_WALLET = '11111111111111111111111111111111'
const VALID_MINT = 'So11111111111111111111111111111111111111112'

function testDecodeEpochState() {
  const data = new Uint8Array(98)
  new DataView(data.buffer).setBigUint64(34, 7n, true)
  data[42] = 1
  new DataView(data.buffer).setBigUint64(74, 12n, true)
  new DataView(data.buffer).setBigUint64(82, 24n, true)
  new DataView(data.buffer).setBigUint64(90, 8n, true)

  const decoded = decodeEpochState(data)
  assert.equal(decoded.epoch, 7n)
  assert.equal(decoded.cleared, true)
  assert.equal(decoded.totalTokenSupply, 12n)
  assert.equal(decoded.totalTokenDemand, 24n)
  assert.equal(decoded.totalTokenCleared, 8n)
}

function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1',
    port: 0,
    publicBaseUrl: PRODUCTION_ORIGIN,
    rpcEndpoint: 'http://127.0.0.1:8899/private/project-id?api-key=must-not-leak',
    batchAuctionProgramId: null,
    dlmmProgramId: null,
    rfqProgramId: null,
    stableswapProgramId: null,
    farmsProgramId: null,
    perpsProgramId: null,
    optionsProgramId: null,
    primitivesProgramId: null,
    coverProgramId: null,
    launchpadProgramId: null,
    xorMint: null,
    quoteUsdRate: null,
    accountScanLimit: 150,
    marketScanLimit: 250,
    rpcBatchSize: 50,
    rpcBatchConcurrency: 2,
    cacheTtlMs: 1,
    cacheMaxEntries: 512,
    corsAllowOrigin: '*',
    trustedProxyCidrs: [],
    httpBodyLimitBytes: 64 * 1024,
    rateLimitWindowMs: 60_000,
    rateLimitMax: 100,
    rateLimitMaxKeys: 20_000,
    rateLimitGlobalWindowMs: 60_000,
    rateLimitGlobalMax: 10_000,
    rpcRetryAttempts: 3,
    rpcRetryBaseDelayMs: 0,
    ...overrides,
  }
}

function fakeService() {
  // Without programs the service answers these from its configuration alone.
  const unconfigured = new IndexerService(testConfig())
  return {
    getCapabilities: () => unconfigured.getCapabilities(),
    getPortfolio: (wallet: string) => unconfigured.getPortfolio(wallet),
    getPrimitivePositions: (wallet: string) => unconfigured.getPrimitivePositions(wallet),
    getPrimitiveMarkets: () => unconfigured.getPrimitiveMarkets(),
    getPrimitiveMarketOverview: (market: string) => unconfigured.getPrimitiveMarketOverview(market),
    getPrimitiveWalletHistory: (...page: Parameters<IndexerService['getPrimitiveWalletHistory']>) =>
      unconfigured.getPrimitiveWalletHistory(...page),
    getPrimitiveMarketHistory: (...page: Parameters<IndexerService['getPrimitiveMarketHistory']>) =>
      unconfigured.getPrimitiveMarketHistory(...page),
    async getClusterHealth() {
      return {
        genesisHash: SOLANA_MAINNET_GENESIS_HASH,
        latestSlot: 123,
        syncedAt: Math.floor(Date.now() / 1000),
      }
    },
    async getWalletBalances(wallet: string) {
      return {
        wallet,
        native: {
          type: 'native' as const,
          mint: 'SOL' as const,
          lamports: '1234567890',
          decimals: 9 as const,
          uiAmountString: '1.23456789',
        },
        tokens: [
          {
            type: 'token' as const,
            accountAddress: VALID_WALLET,
            mint: VALID_MINT,
            owner: wallet,
            program: 'spl-token' as const,
            programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
            amount: '18446744073709551616',
            decimals: 9,
            uiAmountString: '18446744073.709551616',
            state: 'initialized',
            isNative: false,
            delegatedAmount: null,
            rentExemptReserve: null,
          },
        ],
        total: 2,
        syncedAt: 1,
      }
    },
    async getWalletAssets(wallet: string) {
      const balances = await this.getWalletBalances(wallet)
      return {
        wallet,
        assets: [balances.native, ...balances.tokens],
        total: 2,
        syncedAt: 1,
      }
    },
    async getWalletState(wallet: string) {
      return {
        wallet,
        exists: false,
        lamports: '0',
        owner: null,
        executable: false,
        rentEpoch: null,
        dataLength: 0,
        syncedAt: 1,
      }
    },
    async getWalletTransactions(wallet: string, before: string | null, limit: number) {
      return {
        wallet,
        before,
        nextBefore: null,
        limit,
        total: 1,
        syncedAt: 1,
        transactions: [
          {
            signature: 'sig',
            slot: 1,
            timestamp: 1,
            status: 'success' as const,
            feeLamports: '5000',
            nativeBalanceChangeLamports: '-5000',
            tokenBalanceChanges: [
              {
                mint: VALID_MINT,
                preAmount: '0',
                postAmount: '18446744073709551616',
                amountDelta: '18446744073709551616',
                decimals: 9,
                uiAmountDeltaString: '18446744073.709551616',
              },
            ],
            programIds: [],
            solswapRoute: null,
          },
        ],
      }
    },
    async getTokenMetadata(mint: string) {
      return {
        mint,
        exists: true,
        program: 'spl-token' as const,
        programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
        extensions: [],
        transferFeeConfig: null,
        transferHook: null,
        decimals: 9,
        supply: '18446744073709551616',
        uiSupplyString: '18446744073.709551616',
        mintAuthority: null,
        freezeAuthority: null,
        isInitialized: true,
        name: null,
        symbol: null,
        uri: null,
        syncedAt: 1,
      }
    },
    async getTokenMetadataBatch(mints: string[]) {
      return {
        total: mints.length,
        syncedAt: 1,
        tokens: await Promise.all(mints.map((mint) => this.getTokenMetadata(mint))),
      }
    },
    async getWalletSwaps(wallet: string) {
      return { wallet, total: 0, syncedAt: 1, swaps: [] }
    },
    async getSpotPositions(wallet: string) {
      return { wallet, total: 0, syncedAt: 1, positions: [] }
    },
    async getPendingIntents(wallet: string, marketAddress: string | null) {
      return { wallet, marketAddress, syncedAt: 1, intents: [] }
    },
    async getMarketCandles(marketAddress: string, interval: any) {
      return { marketAddress, marketKey: 'unknown', interval, syncedAt: 1, candles: [] }
    },
    async getMarketOverview(marketAddress: string) {
      return {
        marketAddress,
        marketKey: 'unknown',
        assetMint: 'unknown',
        quoteMint: 'unknown',
        currentPriceQuote: null,
        currentPriceUsd: null,
        sessionHighQuote: null,
        sessionLowQuote: null,
        sessionChangePct: null,
        demandSkewPct: null,
        currentEpoch: null,
        epochCleared: null,
        totalTokenSupply: null,
        totalTokenDemand: null,
        totalTokenCleared: null,
        syncedAt: 1,
      }
    },
  }
}

async function testWalletRoutes() {
  const config = testConfig()
  const app = buildApp(config, fakeService())

  const startupMetadata = startupLogContext(config)
  assert.deepEqual(startupMetadata, { host: '127.0.0.1', port: 0 })
  assert.equal(JSON.stringify(startupMetadata).includes('must-not-leak'), false)
  const startupFailureMetadata = safeErrorLogContext(
    Object.assign(new Error('failed at https://rpc.example.org/private?api-key=must-not-leak'), {
      name: 'https://rpc.example.org/private?api-key=must-not-leak',
      code: 'SECRET?must-not-leak',
    }),
  )
  assert.deepEqual(startupFailureMetadata, { errorName: 'Error' })
  assert.equal(JSON.stringify(startupFailureMetadata).includes('must-not-leak'), false)

  const health = await app.inject({ method: 'GET', url: '/api/indexer/v1/health' })
  assert.equal(health.statusCode, 200)
  assert.equal(health.json().ok, true)
  assert.equal(health.json().serviceId, 'si.soramitsu.io')
  assert.equal(health.json().ecosystem, 'solana')
  assert.equal(health.json().chainId, 'solana:mainnet')
  assert.equal(health.json().network, 'mainnet')
  assert.equal(health.json().genesisHash, SOLANA_MAINNET_GENESIS_HASH)
  assert.equal(health.json().latestSlot, 123)
  assert.equal(Number.isSafeInteger(health.json().syncedAt), true)
  assert.equal('rpcEndpoint' in health.json(), false)
  assert.equal(health.body.includes('must-not-leak'), false)

  const balances = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/balances` })
  assert.equal(balances.statusCode, 200)
  const balancesBody = balances.json()
  assert.equal(balancesBody.native.lamports, '1234567890')
  assert.equal(balancesBody.tokens[0].amount, '18446744073709551616')

  const assets = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/assets` })
  assert.equal(assets.statusCode, 200)
  assert.equal(assets.json().assets.length, 2)

  const txs = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/txs?limit=1` })
  assert.equal(txs.statusCode, 200)
  assert.equal(txs.json().transactions[0].tokenBalanceChanges[0].amountDelta, '18446744073709551616')

  const metadata = await app.inject({ method: 'GET', url: `/api/indexer/v1/tokens/${VALID_MINT}/metadata` })
  assert.equal(metadata.statusCode, 200)
  assert.equal(metadata.json().supply, '18446744073709551616')

  const batch = await app.inject({
    method: 'POST',
    url: '/api/indexer/v1/tokens/metadata',
    payload: { mints: [VALID_MINT] },
  })
  assert.equal(batch.statusCode, 200)
  assert.equal(batch.json().total, 1)

  const openapi = await app.inject({ method: 'GET', url: '/api/indexer/v1/openapi.json' })
  assert.equal(openapi.statusCode, 200)
  assert.ok(openapi.json().paths['/api/indexer/v1/accounts/{wallet}/balances'])
  assert.ok(openapi.json().paths['/api/indexer/v1/service-info'])

  const legacyOpenapi = await app.inject({ method: 'GET', url: '/openapi.json' })
  assert.equal(legacyOpenapi.statusCode, 200)

  const serviceInfo = await app.inject({ method: 'GET', url: '/api/indexer/v1/service-info' })
  assert.equal(serviceInfo.statusCode, 200)
  assert.equal(serviceInfo.json().serviceId, 'si.soramitsu.io')
  assert.equal(serviceInfo.json().ecosystem, 'solana')
  assert.equal(serviceInfo.json().chainId, 'solana:mainnet')
  assert.equal(serviceInfo.json().publicBaseUrl, 'https://indexer.solswap.io')
  assert.equal(serviceInfo.json().readOnly, true)
  assert.equal(serviceInfo.json().endpoints.openapi, '/api/indexer/v1/openapi.json')

  await app.close()

  // Fearless Wallet compares this address with the one it called.
  const si = buildApp(testConfig({ publicBaseUrl: 'https://si.soramitsu.io' }), fakeService())
  const siInfo = await si.inject({ method: 'GET', url: '/api/indexer/v1/service-info' })
  assert.deepEqual(siInfo.json(), { ...serviceInfo.json(), publicBaseUrl: 'https://si.soramitsu.io' })
  await si.close()
}

// The routes that the Solswap web app reads, with the fields it cannot render without.
async function testWebAppRoutes() {
  const calls: unknown[][] = []
  const service = fakeService()
  const app = buildApp(testConfig(), {
    ...service,
    getPrimitiveWalletHistory: (...page) => {
      calls.push(page)
      return service.getPrimitiveWalletHistory(...page)
    },
    getPrimitiveMarketHistory: (...page) => {
      calls.push(page)
      return service.getPrimitiveMarketHistory(...page)
    },
  })
  const get = async (url: string) => {
    const response = await app.inject({ method: 'GET', url: `/api/indexer/v1${url}` })
    return { status: response.statusCode, body: response.json() }
  }

  const { capabilities } = (await get('/health')).body
  assert.deepEqual(capabilities.enabledRoutes, [])
  assert.deepEqual(Object.keys(capabilities.modulePrograms), ['farms', 'perps', 'options', 'primitives', 'cover', 'launchpad'])
  assert.deepEqual(capabilities.features, { primitiveHistory: false })
  assert.equal(capabilities.limits.accountScanLimit, 150)

  const portfolio = await get(`/accounts/${VALID_WALLET}/portfolio`)
  assert.equal(portfolio.status, 200)
  assert.deepEqual(portfolio.body.spot, { positions: [], pendingIntents: [], recentSwaps: [] })
  assert.deepEqual(portfolio.body.primitives.recentActivity, [])
  assert.deepEqual(portfolio.body.farms, {
    status: 'unconfigured', total: 0, items: [], notices: ['farms_program_not_configured'],
  })
  assert.equal(portfolio.body.risk.farmStakeAmount, '0')

  assert.deepEqual((await get(`/accounts/${VALID_WALLET}/primitives`)).body.positions, [])
  assert.deepEqual((await get('/primitives/markets')).body.markets, [])
  assert.equal((await get(`/primitives/markets/${VALID_MINT}/overview`)).body.overview, null)

  const before = '2'.repeat(88)
  const walletHistory = await get(`/accounts/${VALID_WALLET}/primitives/history?limit=100&before=${before}&market=${VALID_MINT}`)
  assert.equal(walletHistory.status, 200)
  assert.equal(walletHistory.body.status, 'unconfigured')
  assert.equal((await get(`/primitives/markets/${VALID_MINT}/history`)).body.nextBefore, null)
  assert.deepEqual(calls, [[VALID_WALLET, before, 100, VALID_MINT], [VALID_MINT, null, 50]])

  for (const [url, error] of [
    ['/accounts/not-a-key/portfolio', 'invalid_wallet'],
    ['/accounts/not-a-key/primitives', 'invalid_wallet'],
    [`/accounts/${VALID_WALLET}/primitives/history?limit=251`, 'invalid_limit'],
    [`/accounts/${VALID_WALLET}/primitives/history?before=bad`, 'invalid_before'],
    [`/accounts/${VALID_WALLET}/primitives/history?market=bad`, 'invalid_market'],
    ['/primitives/markets/not-a-key/overview', 'invalid_market'],
    ['/primitives/markets/not-a-key/history', 'invalid_market'],
  ]) {
    assert.deepEqual(await get(url), { status: 400, body: { error } })
  }

  // Every advertised endpoint must be both served and documented.
  const paths = Object.keys((await get('/openapi.json')).body.paths)
  for (const endpoint of Object.values((await get('/service-info')).body.endpoints) as string[]) {
    assert.ok(endpoint === '/api/indexer/v1/openapi.json' || paths.includes(endpoint), `${endpoint} is not documented`)
    const routeUrl = endpoint.replace(/\{([a-zA-Z]+)\}/g, ':$1')
    const method = endpoint.endsWith('/tokens/metadata') ? 'POST' : 'GET'
    assert.ok(app.hasRoute({ method, url: routeUrl }), `${endpoint} is not served`)
  }
  await app.close()
}

async function testNegativeRoutes() {
  const app = buildApp(testConfig(), fakeService())

  const invalidWallet = await app.inject({ method: 'GET', url: '/api/indexer/v1/accounts/not-a-key/balances' })
  assert.equal(invalidWallet.statusCode, 400)
  assert.equal(invalidWallet.json().error, 'invalid_wallet')

  const invalidLimit = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/txs?limit=0` })
  assert.equal(invalidLimit.statusCode, 400)
  assert.equal(invalidLimit.json().error, 'invalid_limit')

  const oversizedLimit = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/txs?limit=999999` })
  assert.equal(oversizedLimit.statusCode, 400)
  assert.equal(oversizedLimit.json().error, 'invalid_limit')

  const invalidBefore = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/txs?before=../../../bad` })
  assert.equal(invalidBefore.statusCode, 400)
  assert.equal(invalidBefore.json().error, 'invalid_before')

  const invalidBatch = await app.inject({
    method: 'POST',
    url: '/api/indexer/v1/tokens/metadata',
    payload: { mints: [] },
  })
  assert.equal(invalidBatch.statusCode, 400)
  assert.equal(invalidBatch.json().error, 'invalid_mints')

  const nonStringMint = await app.inject({
    method: 'POST',
    url: '/api/indexer/v1/tokens/metadata',
    payload: { mints: [VALID_MINT, 123] },
  })
  assert.equal(nonStringMint.statusCode, 400)
  assert.equal(nonStringMint.json().error, 'invalid_mints')

  const tooManyMints = await app.inject({
    method: 'POST',
    url: '/api/indexer/v1/tokens/metadata',
    payload: { mints: Array.from({ length: 101 }, () => VALID_MINT) },
  })
  assert.equal(tooManyMints.statusCode, 400)
  assert.equal(tooManyMints.json().error, 'invalid_mints')

  const oversizedBody = await app.inject({
    method: 'POST',
    url: '/api/indexer/v1/tokens/metadata',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify({ mints: [VALID_MINT], padding: 'x'.repeat(70 * 1024) }),
  })
  assert.equal(oversizedBody.statusCode, 413)
  assert.equal(oversizedBody.json().error, 'payload_too_large')

  await app.close()
}

async function testRateLimit() {
  const app = buildApp(testConfig({ rateLimitMax: 1 }), fakeService())
  const first = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/state` })
  assert.equal(first.statusCode, 200)
  const second = await app.inject({ method: 'GET', url: `/api/indexer/v1/accounts/${VALID_WALLET}/state` })
  assert.equal(second.statusCode, 429)
  assert.equal(second.json().error, 'rate_limit_exceeded')
  await app.close()

  const spoofSafe = buildApp(testConfig({ rateLimitMax: 1 }), fakeService())
  const spoofFirst = await spoofSafe.inject({
    method: 'GET',
    url: `/api/indexer/v1/accounts/${VALID_WALLET}/state`,
    remoteAddress: '203.0.113.10',
    headers: { 'x-forwarded-for': '198.51.100.1' },
  })
  assert.equal(spoofFirst.statusCode, 200)
  const spoofSecond = await spoofSafe.inject({
    method: 'GET',
    url: `/api/indexer/v1/accounts/${VALID_WALLET}/state`,
    remoteAddress: '203.0.113.10',
    headers: { 'x-forwarded-for': '198.51.100.2' },
  })
  assert.equal(spoofSecond.statusCode, 429)
  await spoofSafe.close()

  const trustedProxy = buildApp(
    testConfig({ rateLimitMax: 1, trustedProxyCidrs: ['127.0.0.1'] }),
    fakeService(),
  )
  const forwardedFirst = await trustedProxy.inject({
    method: 'GET',
    url: `/api/indexer/v1/accounts/${VALID_WALLET}/state`,
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-for': '198.51.100.1' },
  })
  const forwardedSecond = await trustedProxy.inject({
    method: 'GET',
    url: `/api/indexer/v1/accounts/${VALID_WALLET}/state`,
    remoteAddress: '127.0.0.1',
    headers: { 'x-forwarded-for': '198.51.100.2' },
  })
  assert.equal(forwardedFirst.statusCode, 200)
  assert.equal(forwardedSecond.statusCode, 200)
  await trustedProxy.close()

  const bounded = new BoundedRateLimiter({
    windowMs: 1000,
    max: 100,
    maxKeys: 2,
    globalWindowMs: 1000,
    globalMax: 100,
  })
  assert.equal(bounded.check('a', 1).allowed, true)
  assert.equal(bounded.check('b', 1).allowed, true)
  assert.equal(bounded.check('c', 1).scope, 'capacity')
  assert.equal(bounded.trackedKeyCount, 2)

  const global = new BoundedRateLimiter({
    windowMs: 1000,
    max: 100,
    maxKeys: 10,
    globalWindowMs: 1000,
    globalMax: 2,
  })
  assert.equal(global.check('a', 1).allowed, true)
  assert.equal(global.check('b', 1).allowed, true)
  assert.equal(global.check('c', 1).scope, 'global')
  assert.equal(global.trackedKeyCount, 2)
}

async function testRpcRetry() {
  const service = new IndexerService(testConfig({ rpcRetryAttempts: 3, rpcRetryBaseDelayMs: 0 }))
  let attempts = 0
  ;(service as any).connection = {
    async getAccountInfo() {
      attempts += 1
      if (attempts < 3) {
        const error = new Error('temporarily unavailable')
        ;(error as any).status = 503
        throw error
      }
      return null
    },
  }

  const response = await service.getWalletState(VALID_WALLET)
  assert.equal(response.exists, false)
  assert.equal(attempts, 3)
}

async function testClusterIdentityAndCoalescing() {
  const service = new IndexerService(testConfig({ cacheTtlMs: 60_000 }))
  let genesisCalls = 0
  let slotCalls = 0
  let releaseGenesis!: () => void
  const genesisReleased = new Promise<void>((resolve) => {
    releaseGenesis = resolve
  })
  ;(service as any).connection = {
    async getGenesisHash() {
      genesisCalls += 1
      await genesisReleased
      return SOLANA_MAINNET_GENESIS_HASH
    },
    async getSlot() {
      slotCalls += 1
      return 123
    },
  }

  const first = service.getClusterHealth()
  const second = service.getClusterHealth()
  releaseGenesis()
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.deepEqual(firstResult, secondResult)
  assert.equal(firstResult.genesisHash, SOLANA_MAINNET_GENESIS_HASH)
  assert.equal(firstResult.latestSlot, 123)
  assert.equal(genesisCalls, 1)
  assert.equal(slotCalls, 1)

  const originalDateNow = Date.now
  const firstObservedAt = originalDateNow()
  Date.now = () => firstObservedAt + 5_001
  try {
    await service.getClusterHealth()
  } finally {
    Date.now = originalDateNow
  }
  assert.equal(genesisCalls, 2, 'cluster identity cache must never outlive the five-second health cap')
  assert.equal(slotCalls, 2, 'cluster liveness cache must never outlive the five-second health cap')

  const wrongCluster = new IndexerService(testConfig())
  ;(wrongCluster as any).connection = {
    async getGenesisHash() {
      return 'GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC'
    },
    async getSlot() {
      return 123
    },
  }
  await assert.rejects(() => wrongCluster.getClusterHealth(), /unexpected_solana_genesis_hash/)

  const invalidSlot = new IndexerService(testConfig())
  ;(invalidSlot as any).connection = {
    async getGenesisHash() {
      return SOLANA_MAINNET_GENESIS_HASH
    },
    async getSlot() {
      return 0
    },
  }
  await assert.rejects(() => invalidSlot.getClusterHealth(), /invalid_solana_latest_slot/)
}

async function testDeploymentPreflight() {
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111')
  const token = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
  const dlmm = new PublicKey(7)
  const xor = new PublicKey(8)
  const program = { executable: true, owner: loader, data: Buffer.alloc(36) }
  program.data.writeUInt32LE(2)
  PublicKey.findProgramAddressSync([dlmm.toBuffer()], loader)[0].toBuffer().copy(program.data, 4)
  const mint = { executable: false, owner: token, data: Buffer.alloc(82) }
  mint.data[45] = 1
  const verify = async (accounts: unknown[], slot = 42) => {
    const service = new IndexerService(testConfig({ dlmmProgramId: dlmm, xorMint: xor }))
    Object.assign(service, { connection: {
      getGenesisHash: async () => SOLANA_MAINNET_GENESIS_HASH,
      getSlot: async () => 42,
      getMultipleAccountsInfoAndContext: async (ids: PublicKey[], options: unknown) => {
        assert.deepEqual(ids.map(id => id.toBase58()), [dlmm.toBase58(), xor.toBase58()])
        assert.deepEqual(options, { commitment: 'confirmed', minContextSlot: 42 })
        return { context: { slot }, value: accounts }
      },
    } })
    await service.verifyMainnetDeployment()
  }
  await verify([program, mint])
  await assert.rejects(verify([program, mint], 41), /incomplete_mainnet_deployment/)
  await assert.rejects(verify([program]), /incomplete_mainnet_deployment/)
  for (const invalid of [
    null, { ...program, owner: token }, { ...program, executable: false },
    { ...program, data: Buffer.alloc(35) }, { ...program, data: Buffer.alloc(36) },
    { ...program, data: Buffer.from(program.data).fill(1, 4) },
  ]) {
    await assert.rejects(verify([invalid, mint]), /invalid_mainnet_program/)
  }
  for (const invalid of [
    null, { ...mint, executable: true }, { ...mint, owner: loader },
    { ...mint, data: Buffer.alloc(83) }, { ...mint, data: Buffer.alloc(82) },
    { ...mint, data: Buffer.from(mint.data).fill(2, 0, 4) },
    { ...mint, data: Buffer.from(mint.data).fill(2, 46, 50) },
  ]) {
    await assert.rejects(verify([program, invalid]), /invalid_mainnet_xor_mint/)
  }
}

async function testClusterIsolation() {
  const config = testConfig({ cacheTtlMs: 0 })
  const service = new IndexerService(config)
  let genesis = SOLANA_TESTNET_GENESIS_HASH
  let walletReads = 0
  Object.assign(service, { connection: {
    getGenesisHash: async () => genesis,
    getSlot: async () => 42,
    getAccountInfo: async () => { walletReads++; return null },
  } })
  await assert.rejects(service.verifyMainnetDeployment(), /unexpected_solana_genesis_hash/)
  genesis = SOLANA_MAINNET_GENESIS_HASH
  await service.verifyMainnetDeployment()
  const app = buildApp(config, service)
  try {
    const wallet = '/api/indexer/v1/accounts/' + VALID_WALLET
    assert.equal((await app.inject(wallet + '/state')).statusCode, 200)
    genesis = SOLANA_TESTNET_GENESIS_HASH
    for (const url of [wallet + '/state', wallet + '/txs', wallet + '/portfolio',
      '/api/indexer/v1/health?probe=true', '/api/indexer/v1/service-info', '/api/indexer/v1/markets/' + VALID_MINT + '/overview']) {
      const response = await app.inject(url)
      assert.equal(response.statusCode, 503, url)
      assert.deepEqual(response.json(), { error: 'cluster_unavailable' })
    }
    const batch = await app.inject({ url: '/api/indexer/v1/tokens/metadata', method: 'POST', payload: { mints: [VALID_MINT] } })
    assert.equal(batch.statusCode, 503)
    assert.equal(walletReads, 1, 'RPC must receive no wallet lookups on a mismatched cluster')
    assert.equal((await app.inject('/api/indexer/v1/metrics')).statusCode, 200)
    genesis = SOLANA_MAINNET_GENESIS_HASH
    assert.equal((await app.inject(wallet + '/state')).statusCode, 200)
    assert.equal(walletReads, 2)
  } finally {
    await app.close()
  }
}

async function testOccupiedPortFailsClosed() {
  const blocker = createServer()
  await new Promise<void>((resolve, reject) => {
    blocker.once('error', reject)
    blocker.listen(0, '127.0.0.1', resolve)
  })
  const address = blocker.address()
  assert.ok(address && typeof address === 'object')

  const app = buildApp(testConfig({ host: '127.0.0.1', port: address.port }), fakeService())
  try {
    await assert.rejects(
      () => app.listen({ host: '127.0.0.1', port: address.port }),
      (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE',
    )
  } finally {
    await app.close().catch(() => undefined)
    await new Promise<void>((resolve, reject) => blocker.close((error) => (error ? reject(error) : resolve())))
  }
}

async function main() {
  testDecodeEpochState()
  await testWalletRoutes()
  await testWebAppRoutes()
  await testNegativeRoutes()
  await testRateLimit()
  await testRpcRetry()
  await testClusterIdentityAndCoalescing()
  await testDeploymentPreflight()
  await testClusterIsolation()
  await testOccupiedPortFailsClosed()
  process.stdout.write('solswap-indexer smoke tests passed\n')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
