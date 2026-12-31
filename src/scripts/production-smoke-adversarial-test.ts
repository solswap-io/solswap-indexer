import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import { PublicKey } from '@solana/web3.js'
import { SOLANA_MAINNET_GENESIS_HASH } from '../solanaIdentity'
import { runProductionSmoke } from './production-smoke'
import { runSpotSmoke, spotRelease } from './spot-release'
import { spotArtifact } from './spot-fixture'

type Route = {
  status?: number
  contentType?: string
  headers?: Record<string, string>
  delayMs?: number
  body: unknown
}

type Routes = Record<string, Route>

const openApiPaths = () => ({
  '/api/indexer/v1/service-info': {},
  '/api/indexer/v1/accounts/{wallet}/balances': {},
  '/api/indexer/v1/accounts/{wallet}/assets': {},
  '/api/indexer/v1/accounts/{wallet}/state': {},
  '/api/indexer/v1/accounts/{wallet}/txs': {},
  '/api/indexer/v1/tokens/{mint}/metadata': {},
  '/api/indexer/v1/tokens/metadata': {},
  '/api/indexer/v1/accounts/{wallet}/swaps': {},
  '/api/indexer/v1/accounts/{wallet}/spot-positions': {},
  '/api/indexer/v1/accounts/{wallet}/pending-intents': {},
  '/api/indexer/v1/markets/{marketAddress}/candles': {},
  '/api/indexer/v1/markets/{marketAddress}/overview': {},
  '/api/indexer/v1/accounts/{wallet}/portfolio': {},
  '/api/indexer/v1/accounts/{wallet}/primitives': {},
  '/api/indexer/v1/accounts/{wallet}/primitives/history': {},
  '/api/indexer/v1/primitives/markets': {},
  '/api/indexer/v1/primitives/markets/{marketAddress}/overview': {},
  '/api/indexer/v1/primitives/markets/{marketAddress}/history': {},
})

const validRoutes = (): Routes => ({
  '/api/indexer/v1/health': {
    body: {
      ok: true,
      serviceId: 'si.soramitsu.io',
      ecosystem: 'solana',
      chainId: 'solana:mainnet',
      network: 'mainnet',
      genesisHash: SOLANA_MAINNET_GENESIS_HASH,
      latestSlot: 123,
      syncedAt: Math.floor(Date.now() / 1000),
      capabilities: { enabledRoutes: [] },
    },
  },
  '/api/indexer/v1/service-info': {
    body: {
      schemaVersion: 1,
      serviceId: 'si.soramitsu.io',
      ecosystem: 'solana',
      chainId: 'solana:mainnet',
      network: 'mainnet',
      publicBaseUrl: 'https://indexer.solswap.io',
      readOnly: true,
      endpoints: {
        openapi: '/api/indexer/v1/openapi.json',
      },
    },
  },
  '/api/indexer/v1/openapi.json': {
    body: {
      openapi: '3.0.3',
      info: { title: 'Solswap Indexer API' },
      paths: openApiPaths(),
    },
  },
})

const withServer = async (routes: Routes, run: (baseUrl: string) => Promise<void>) => {
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const route = routes[path]
    if (!route) {
      response.statusCode = 404
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ error: 'not_found' }))
      return
    }

    const send = () => {
      if (response.destroyed) return
      response.statusCode = route.status ?? 200
      response.setHeader('content-type', route.contentType ?? 'application/json')
      for (const [name, value] of Object.entries(route.headers ?? {})) response.setHeader(name, value)
      response.end(typeof route.body === 'string' ? route.body : JSON.stringify(route.body))
    }
    if (route.delayMs) setTimeout(send, route.delayMs)
    else send()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  try {
    await run(`http://127.0.0.1:${address.port}`)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
}

const assertSmokeRejects = async (
  routes: Routes,
  expected: RegExp,
  options: Parameters<typeof runProductionSmoke>[1] = {},
) => {
  await withServer(routes, async (baseUrl) => {
    await assert.rejects(() => runProductionSmoke(baseUrl, options), expected)
  })
}

const captureSmokeFailure = async (
  routes: Routes,
  options: Parameters<typeof runProductionSmoke>[1] = {},
): Promise<string> => {
  let message = ''
  await withServer(routes, async (baseUrl) => {
    try {
      await runProductionSmoke(baseUrl, options)
      assert.fail('production smoke unexpectedly passed')
    } catch (error) {
      message = String(error)
    }
  })
  return message
}

const assertSmokeRejectsFetchFailure = async (error: Error, expected: RegExp) => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    throw error
  }) as typeof fetch
  try {
    await assert.rejects(() => runProductionSmoke('https://indexer.solswap.io'), expected)
  } finally {
    globalThis.fetch = originalFetch
  }
}

const assertSmokeRejectsBeforeFetch = async (baseUrl: string, expected: RegExp) => {
  const originalFetch = globalThis.fetch
  let called = false
  globalThis.fetch = (async () => {
    called = true
    throw new Error('fetch should not be called for invalid smoke URL')
  }) as typeof fetch
  try {
    await assert.rejects(() => runProductionSmoke(baseUrl), expected)
    assert.equal(called, false)
  } finally {
    globalThis.fetch = originalFetch
  }
}

/** The launch with six programs: the indexer may name only the DLMM, because the others do not exist yet. */
async function testSpotProgramSet() {
  const applied = spotArtifact('spot')
  const ids = applied.releaseProgramIds
  const release = spotRelease(applied)
  assert.equal(Object.keys(ids).length, 19)
  assert.throws(() => spotRelease({ ...applied, mainnetLaunch: { ...applied.mainnetLaunch, programSet: 'all' } }), /Unknown program set/)
  assert.throws(() => spotRelease({ ...applied, releaseProgramIds: { ...ids, sccp: new PublicKey(90).toBase58() } }),
    /Unexpected programs/)
  // Without the marker the same file is a full launch that lacks its bridge.
  assert.throws(() => spotRelease({ ...spotArtifact('spot'), mainnetLaunch: spotArtifact().mainnetLaunch }), /address for sccp/)
  const none = { farms: null, cover: null, launchpad: null, perps: null, options: null, primitives: null }
  const capabilities = {
    enabledRoutes: ['dlmm'],
    routePrograms: { batch: null, dlmm: ids.dlmm, rfq: null, stableswap: null } as Record<string, string | null>,
    modulePrograms: none as Record<string, string | null>,
    quoteMint: release.quoteMint,
    spotMarket: { pool: release.pool, baseMint: release.ssMint, quoteMint: release.quoteMint, commitment: 'finalized' },
  }
  const compare = (override: object) => runSpotSmoke(applied, async () => Response.json({
    ...validRoutes()['/api/indexer/v1/health'].body as object, capabilities: { ...capabilities, ...override },
  }))
  assert.equal((await compare({})).latestSlot, 123)
  await assert.rejects(compare({ enabledRoutes: ['dlmm', 'stableswap'] }), /enabled spot routes/)
  await assert.rejects(compare({ enabledRoutes: [] }), /enabled spot routes/)
  await assert.rejects(compare({ routePrograms: { ...capabilities.routePrograms, stableswap: ids.stableswap } }), /routePrograms.stableswap/)
  await assert.rejects(compare({ routePrograms: { ...capabilities.routePrograms, dlmm: ids.rfq } }), /routePrograms.dlmm/)
  await assert.rejects(compare({ modulePrograms: { ...none, farms: ids.farms } }), /modulePrograms.farms/)
}

async function testSpotRelease() {
  const applied = spotArtifact()
  const ids = applied.releaseProgramIds
  const xor = applied.releaseDefaults.xorMint
  assert.throws(() => spotRelease({ ...applied, mainnetLaunch: undefined }), /mainnetLaunch/)
  assert.throws(() => spotRelease({ ...applied, testnetLaunch: {} }), /applied mainnet release/)
  assert.throws(() => spotRelease({ ...applied, mainnetLaunch: { cluster: 'testnet' } }), /applied mainnet release/)
  for (const indexerHttpEndpoint of [
    'https://test.solswap.io', 'https://TEST.SOLSWAP.IO:443', 'https://%74est.solswap.io',
    'https://test.solswap.io.', 'https://indexer.test.solswap.io', 'https://preview.chatgpt.site',
    undefined, 'https://si.soramitsu.io', 'https://fixture.invalid', 'https://solswap-indexer.sora', 'https://solswap-indexer.sora.mon.taira.sora.net',
    'https://taira.sora.org', 'https://si.soramitsu.io./', 'https://CHANGE_ME_SORACLOUD_ROUTE_HOST',
    'http://indexer.solswap.io', 'https://indexer.solswap.io/sorafs/', 'https://indexer.solswap.io?key=secret',
    'https://token@indexer.solswap.io', 'https://127.0.0.1', 'https://testnet.invalid',
  ]) {
    assert.throws(() => spotRelease({ ...applied, releaseDefaults: { ...applied.releaseDefaults, indexerHttpEndpoint } }),
      /reviewed mainnet indexer HTTPS origin/)
  }
  assert.throws(() => spotRelease({ ...applied, programs: {} }), /address for batch/)
  for (const other of [ids.dlmm, 'rUYCMj17t7qdEpbviKCyHen7i2MBiqGTAzocF7Tgq1J', PublicKey.default.toBase58()]) {
    assert.throws(() => spotRelease({
      ...applied, releaseDefaults: { ...applied.releaseDefaults, xorMint: other },
      mainnetLaunch: { ...applied.mainnetLaunch, mints: { xor: other } },
    }), /address for xor/)
  }
  for (const rpcEndpoint of ['https://test.solswap.io', 'https://api.testnet.solana.com/',
    'https://solana-testnet-rpc.publicnode.com', 'https://rpc.invalid/devnet', 'https://rpc.invalid/#token',
    'https://rpc.invalid/?a=1', 'https://rpc.invalid/?']) {
    assert.throws(() => spotRelease({ ...applied, cluster: rpcEndpoint, releaseDefaults: { ...applied.releaseDefaults, rpcEndpoint } }),
      /mainnet public RPC/)
  }
  assert.throws(() => spotRelease({ ...applied, cluster: 'https://api.devnet.solana.com' }), /Inconsistent mainnet/)
  const testId = '6tDpj46pPRtJz2ZmMcpqKCSf8JWs3f64rB2tz1qac87C'
  assert.throws(() => spotRelease({ ...applied, payer: testId }), /address for payer/)
  assert.throws(() => spotRelease({ ...applied, programs: { ...applied.programs, 'solswap-risk-engine': testId } }),
    /address for riskEngine/)
  assert.throws(() => spotRelease({ ...applied, releaseProgramIds: { ...ids, sccpVerifier: ids.riskController } }),
    /address for sccpVerifier/)
  assert.throws(() => spotRelease({ ...applied, releaseDefaults: { ...applied.releaseDefaults, ssMint: xor } }), /address for ss/)
  assert.throws(() => spotRelease({ ...applied,
    mainnetLaunch: { ...applied.mainnetLaunch, mints: { ...applied.mainnetLaunch.mints, usdc: testId } } }), /address for usdc/)
  assert.throws(() => spotRelease({ ...applied, programs: { ...applied.programs, 'solswap-registry': ids.dlmm } }),
    /address for registry/)
  for (const name of Object.keys(applied.mainnetLaunch.mints)) {
    const mints: Record<string, string> = { ...applied.mainnetLaunch.mints }
    delete mints[name]
    assert.throws(() => spotRelease({ ...applied, mainnetLaunch: { ...applied.mainnetLaunch, mints } }),
      new RegExp('address for ' + name))
  }
  for (const name of ['usdc', 'usdt']) {
    const mints = { ...applied.mainnetLaunch.mints, [name]: new PublicKey(88).toBase58() }
    assert.throws(() => spotRelease({ ...applied, mainnetLaunch: { ...applied.mainnetLaunch, mints } }), /pinned mint/)
  }
  await testSpotProgramSet()
  const capabilities = {
    enabledRoutes: ['batch', 'dlmm', 'rfq', 'stableswap'],
    routePrograms: { batch: ids.batchAuction, dlmm: ids.dlmm, rfq: ids.rfq, stableswap: ids.stableswap },
    modulePrograms: Object.fromEntries(['farms', 'cover', 'launchpad', 'perps', 'options', 'primitives']
      .map(name => [name, ids[name]])),
    quoteMint: xor,
    spotMarket: { pool: spotRelease(applied).pool, baseMint: applied.releaseDefaults.ssMint, quoteMint: xor, commitment: 'finalized' },
  }
  const compare = (override: object, health: object = {}) => runSpotSmoke(applied, async (url, options) => {
    assert.equal(url.href, 'https://indexer.solswap.io/api/indexer/v1/health')
    assert.equal(options?.redirect, 'manual')
    return Response.json({
      ...validRoutes()['/api/indexer/v1/health'].body as object, ...health,
      capabilities: { ...capabilities, ...override },
    })
  })
  assert.equal((await compare({})).latestSlot, 123)
  await assert.rejects(compare({}, { serviceId: 'solswap-indexer-testnet' }), /mainnet health and genesis/)
  await assert.rejects(compare({ enabledRoutes: [...capabilities.enabledRoutes, 'options'] }), /enabled spot routes/)
  await assert.rejects(compare({ routePrograms: { ...capabilities.routePrograms, perps: ids.perps } }), /count of routePrograms/)
  await assert.rejects(compare({}, { genesisHash: 'wrong' }), /mainnet health and genesis/)
  await assert.rejects(compare({}, { syncedAt: 1 }), /fresh mainnet health/)
  await assert.rejects(compare({ enabledRoutes: [] }), /enabled spot routes/)
  await assert.rejects(compare({ quoteMint: ids.farms }), /mismatch in quoteMint/)
  await assert.rejects(compare({ spotMarket: undefined }), /spotMarket/)
  await assert.rejects(compare({ spotMarket: { ...capabilities.spotMarket, pool: testId } }), /SS\/XOR/)
  await assert.rejects(compare({ spotMarket: { ...capabilities.spotMarket, commitment: 'confirmed' } }), /SS\/XOR/)
  await assert.rejects(compare({ routePrograms: { ...capabilities.routePrograms, batch: ids.rfq } }), /routePrograms.batch/)
  await assert.rejects(compare({ modulePrograms: { ...capabilities.modulePrograms, farms: null } }), /modulePrograms.farms/)
}

const main = async () => {
  await testSpotRelease()
  await withServer(validRoutes(), async (baseUrl) => {
    await runProductionSmoke(baseUrl)
  })

  await assertSmokeRejectsBeforeFetch(
    'https://operator:secret@indexer.solswap.io',
    /Solswap production smoke URL must not contain credentials/
  )
  await assertSmokeRejectsBeforeFetch(
    'file:///tmp/solswap-indexer.json',
    /Solswap production smoke URL must use http or https/
  )
  await assertSmokeRejectsBeforeFetch(
    'https://indexer.solswap.io?token=secret#fragment',
    /Solswap production smoke URL must not contain query strings or fragments/
  )
  await assertSmokeRejectsBeforeFetch(
    'http://indexer.solswap.io',
    /Solswap production smoke URL must use HTTPS outside localhost smoke tests/
  )

  for (const [input, forbidden] of [
    ['https://operator:must-not-leak@indexer.solswap.io', 'operator:must-not-leak'],
    ['https://indexer.solswap.io?token=must-not-leak#must-not-leak-fragment', 'must-not-leak'],
  ]) {
    const result = spawnSync(
      resolve(process.cwd(), 'node_modules/.bin/tsx'),
      ['src/scripts/production-smoke.ts', input],
      { cwd: process.cwd(), encoding: 'utf8' },
    )
    const output = `${result.stdout}${result.stderr}`
    assert.notEqual(result.status, 0)
    assert.match(output, /solswap production smoke failed for https:\/\/indexer\.solswap\.io\//)
    assert.doesNotMatch(output, new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }

  const redirect = validRoutes()
  redirect['/api/indexer/v1/health'] = {
    status: 307,
    headers: { location: '/redirect-target?secret=must-not-leak' },
    body: 'redirecting',
  }
  redirect['/redirect-target'] = validRoutes()['/api/indexer/v1/health']
  await assertSmokeRejects(
    redirect,
    /refused redirect HTTP 307; production smoke redirects are forbidden/,
  )

  const slowHealth = validRoutes()
  slowHealth['/api/indexer/v1/health'].delayMs = 200
  await assertSmokeRejects(
    slowHealth,
    /request .*timed out after 25ms.*Production routing must serve the Solswap indexer contract/,
    { timeoutMs: 25 },
  )

  const startedAt = Date.now()
  await assert.rejects(
    () => runProductionSmoke('https://indexer.solswap.io', {
      timeoutMs: 25,
      fetchImpl: async () => new Promise<Response>(() => undefined),
    }),
    /timed out after 25ms/,
  )
  assert.ok(Date.now() - startedAt < 500, 'a non-cooperative fetch must still be deadline-bounded')

  const oversizedHealth = validRoutes()
  oversizedHealth['/api/indexer/v1/health'].body = {
    ...(oversizedHealth['/api/indexer/v1/health'].body as Record<string, unknown>),
    padding: 'x'.repeat(512),
  }
  await assertSmokeRejects(
    oversizedHealth,
    /response exceeded the 128-byte limit/,
    { maxResponseBytes: 128 },
  )

  for (const contentType of [
    'text/application/json',
    'application/jsonp',
    'application/json, text/html',
  ]) {
    const misleadingContentType = validRoutes()
    misleadingContentType['/api/indexer/v1/health'].contentType = contentType
    await assertSmokeRejects(misleadingContentType, /did not return JSON\. Content-Type:/)
  }

  const structuredJson = validRoutes()
  structuredJson['/api/indexer/v1/health'].contentType = 'application/health+json; charset="utf-8"'
  await withServer(structuredJson, async (baseUrl) => runProductionSmoke(baseUrl))

  const tonHealth = validRoutes()
  tonHealth['/api/indexer/v1/health'].body = { lastMasterSeqno: 123 }
  await assertSmokeRejects(tonHealth, /Production routing points at a TON indexer contract/)

  const genericHealth = validRoutes()
  genericHealth['/api/indexer/v1/health'].body = { status: 'ok' }
  await assertSmokeRejects(genericHealth, /Production routing does not expose the Solswap health contract/)

  const networkError = new TypeError('fetch failed', {
    cause: Object.assign(new Error('getaddrinfo ENOTFOUND indexer.solswap.io'), {
      code: 'ENOTFOUND',
      syscall: 'getaddrinfo',
      hostname: 'indexer.solswap.io',
    }),
  })
  await assertSmokeRejectsFetchFailure(
    networkError,
    /\/api\/indexer\/v1\/health request to https:\/\/indexer\.solswap\.io\/api\/indexer\/v1\/health failed: fetch failed; cause: getaddrinfo ENOTFOUND indexer\.solswap\.io; code=ENOTFOUND; syscall=getaddrinfo; hostname=indexer\.solswap\.io.*Production routing must serve the Solswap indexer contract at indexer\.solswap\.io/
  )

  const secretTransportError = new TypeError(
    'fetch failed token=must-not-leak https://operator:password@rpc.invalid/?api-key=must-not-leak',
  )
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    throw secretTransportError
  }) as typeof fetch
  try {
    let message = ''
    await runProductionSmoke('https://indexer.solswap.io').catch((error) => {
      message = String(error)
    })
    assert.match(message, /token=\[REDACTED\]/)
    assert.match(message, /api-key=\[REDACTED\]/)
    assert.doesNotMatch(message, /must-not-leak|operator:password/)
  } finally {
    globalThis.fetch = originalFetch
  }

  const oldDeployedHealth = validRoutes()
  oldDeployedHealth['/api/indexer/v1/health'].body = {
    ok: true,
  }
  await assertSmokeRejects(
    oldDeployedHealth,
    /health serviceId must be si\.soramitsu\.io; received <missing>.*Deploy the current solswap-indexer image to indexer\.solswap\.io/
  )

  const wrongHealthIdentity = validRoutes()
  wrongHealthIdentity['/api/indexer/v1/health'].body = {
    ok: true,
    serviceId: 'ti.soramitsu.io',
    ecosystem: 'ton',
    chainId: 'ton:mainnet',
    network: 'mainnet',
  }
  await assertSmokeRejects(wrongHealthIdentity, /health serviceId must be si\.soramitsu\.io/)

  const wrongGenesis = validRoutes()
  ;(wrongGenesis['/api/indexer/v1/health'].body as Record<string, unknown>).genesisHash =
    'GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC'
  await assertSmokeRejects(
    wrongGenesis,
    new RegExp(`health genesisHash must be ${SOLANA_MAINNET_GENESIS_HASH}`),
  )

  const invalidLatestSlot = validRoutes()
  ;(invalidLatestSlot['/api/indexer/v1/health'].body as Record<string, unknown>).latestSlot = 0
  await assertSmokeRejects(invalidLatestSlot, /health latestSlot must be a positive safe integer/)

  const staleHealth = validRoutes()
  ;(staleHealth['/api/indexer/v1/health'].body as Record<string, unknown>).syncedAt =
    Math.floor(Date.now() / 1000) - 121
  await assertSmokeRejects(staleHealth, /health syncedAt must be within 120 seconds/)

  const futureHealth = validRoutes()
  ;(futureHealth['/api/indexer/v1/health'].body as Record<string, unknown>).syncedAt =
    Math.floor(Date.now() / 1000) + 31
  await assertSmokeRejects(futureHealth, /health syncedAt must be within 120 seconds/)

  const missingCapabilities = validRoutes()
  delete (missingCapabilities['/api/indexer/v1/health'].body as Record<string, unknown>).capabilities
  await assertSmokeRejects(missingCapabilities, /health capabilities must be an object; received <missing>/)

  const malformedCapabilities = validRoutes()
  Object.assign(malformedCapabilities['/api/indexer/v1/health'].body as object, { capabilities: [] })
  await assertSmokeRejects(malformedCapabilities, /health capabilities must be an object/)
  const leakedProvider = validRoutes()
  Object.assign(leakedProvider['/api/indexer/v1/health'].body as object, { rpcEndpoint: 'must-not-leak' })
  const rejection = await captureSmokeFailure(leakedProvider)
  assert.match(rejection, /must not expose/)
  assert.doesNotMatch(rejection, /must-not-leak/)
  const missingSpot = validRoutes()
  delete (missingSpot['/api/indexer/v1/openapi.json'].body as { paths: Record<string, unknown> })
    .paths['/api/indexer/v1/accounts/{wallet}/swaps']
  await assertSmokeRejects(missingSpot, /OpenAPI is missing .*swaps/)

  const missingWebAppRoute = validRoutes()
  delete (missingWebAppRoute['/api/indexer/v1/openapi.json'].body as { paths: Record<string, unknown> })
    .paths['/api/indexer/v1/accounts/{wallet}/portfolio']
  await assertSmokeRejects(missingWebAppRoute, /OpenAPI is missing \/api\/indexer\/v1\/accounts\/\{wallet\}\/portfolio/)

  const missingServiceInfo = validRoutes()
  delete missingServiceInfo['/api/indexer/v1/service-info']
  await assertSmokeRejects(missingServiceInfo, /deploy the current solswap-indexer image to indexer\.solswap\.io/)

  const serviceInfoDeploying = validRoutes()
  serviceInfoDeploying['/api/indexer/v1/service-info'] = {
    status: 503,
    contentType: 'text/plain; charset=utf-8',
    body: 'deploy in progress',
  }
  await assertSmokeRejects(
    serviceInfoDeploying,
    /\/api\/indexer\/v1\/service-info returned HTTP 503\. Body preview: deploy in progress\..*deploy the current solswap-indexer image to indexer\.solswap\.io/
  )

  const secretErrorBody = validRoutes()
  secretErrorBody['/api/indexer/v1/service-info'] = {
    status: 503,
    body: {
      error: 'unavailable',
      token: 'must-not-leak',
      password: 'must-not-leak',
      authorization: 'Bearer must-not-leak',
    },
  }
  const secretBodyMessage = await captureSmokeFailure(secretErrorBody)
  assert.match(secretBodyMessage, /"token":"\[REDACTED\]"/)
  assert.match(secretBodyMessage, /"password":"\[REDACTED\]"/)
  assert.doesNotMatch(secretBodyMessage, /must-not-leak/)

  const missingSchemaVersion = validRoutes()
  delete (missingSchemaVersion['/api/indexer/v1/service-info'].body as Record<string, unknown>).schemaVersion
  await assertSmokeRejects(
    missingSchemaVersion,
    /service-info schemaVersion must be 1; received <missing>.*Production service-info must expose schemaVersion=1, serviceId=si\.soramitsu\.io.*Deploy the current solswap-indexer image to indexer\.solswap\.io/
  )

  const wrongIdentity = validRoutes()
  wrongIdentity['/api/indexer/v1/service-info'].body = {
    serviceId: 'ti.soramitsu.io',
    ecosystem: 'ton',
    chainId: 'ton:mainnet',
    publicBaseUrl: 'https://ti.soramitsu.io',
    readOnly: true,
    endpoints: {
      openapi: '/api/indexer/v1/openapi.json',
    },
  }
  await assertSmokeRejects(
    wrongIdentity,
    /service-info serviceId must be si\.soramitsu\.io; received ti\.soramitsu\.io.*Production service-info must expose schemaVersion=1, serviceId=si\.soramitsu\.io.*Deploy the current solswap-indexer image to indexer\.solswap\.io/
  )

  const wrongNetwork = validRoutes()
  wrongNetwork['/api/indexer/v1/service-info'].body = {
    ...(wrongNetwork['/api/indexer/v1/service-info'].body as Record<string, unknown>),
    network: 'testnet',
  }
  await assertSmokeRejects(
    wrongNetwork,
    /service-info network must be mainnet; received testnet.*Production service-info must expose schemaVersion=1, serviceId=si\.soramitsu\.io/
  )

  // Each reviewed address must report itself, so a deployment made for one cannot pass behind the other.
  for (const [checked, reported, accepted] of [
    ['https://indexer.solswap.io', 'https://indexer.solswap.io', true],
    ['https://indexer.solswap.io', 'https://si.soramitsu.io', false],
    ['https://si.soramitsu.io', 'https://si.soramitsu.io', true],
    ['https://si.soramitsu.io', 'https://indexer.solswap.io', false],
  ] as const) {
    const routes = validRoutes()
    Object.assign(routes['/api/indexer/v1/service-info'].body as object, { publicBaseUrl: reported })
    const smoke = runProductionSmoke(checked, {
      fetchImpl: async (url) => Response.json(routes[url.pathname].body),
    })
    if (accepted) await smoke
    else await assert.rejects(smoke, new RegExp(`publicBaseUrl must be ${checked}; received ${reported}`))
  }

  const nonJson = validRoutes()
  nonJson['/api/indexer/v1/health'] = {
    contentType: 'text/plain; charset=utf-8',
    body: 'ok',
  }
  await assertSmokeRejects(nonJson, /\/api\/indexer\/v1\/health did not return JSON\..*Body preview: ok/)

  const invalidOpenApiJson = validRoutes()
  invalidOpenApiJson['/api/indexer/v1/openapi.json'] = {
    contentType: 'application/json',
    body: '{"openapi":',
  }
  await assertSmokeRejects(
    invalidOpenApiJson,
    /\/api\/indexer\/v1\/openapi\.json returned invalid JSON\. Body preview: \{"openapi":\..*Solswap OpenAPI contract/
  )

  const missingOpenApiPath = validRoutes()
  const spec = missingOpenApiPath['/api/indexer/v1/openapi.json'].body as { paths: Record<string, unknown> }
  delete spec.paths['/api/indexer/v1/tokens/metadata']
  await assertSmokeRejects(
    missingOpenApiPath,
    /OpenAPI is missing \/api\/indexer\/v1\/tokens\/metadata.*Production OpenAPI must expose title Solswap Indexer API.*Deploy the current solswap-indexer image to indexer\.solswap\.io/
  )

  const missingTitle = validRoutes()
  missingTitle['/api/indexer/v1/openapi.json'].body = {
    openapi: '3.0.3',
    paths: openApiPaths(),
  }
  await assertSmokeRejects(
    missingTitle,
    /OpenAPI title must be Solswap Indexer API; received <missing>.*Production OpenAPI must expose title Solswap Indexer API.*Deploy the current solswap-indexer image to indexer\.solswap\.io/
  )

  const wrongTitle = validRoutes()
  wrongTitle['/api/indexer/v1/openapi.json'].body = {
    openapi: '3.0.3',
    info: { title: 'TONSWAP Indexer API' },
    paths: openApiPaths(),
  }
  await assertSmokeRejects(
    wrongTitle,
    /OpenAPI title must be Solswap Indexer API; received TONSWAP Indexer API.*Production OpenAPI must expose title Solswap Indexer API.*Deploy the current solswap-indexer image to indexer\.solswap\.io/
  )

  process.stdout.write('solswap production smoke adversarial tests passed\n')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
