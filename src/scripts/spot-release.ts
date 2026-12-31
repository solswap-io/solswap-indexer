import { readFileSync } from 'node:fs'
import { fetchSpotHealth, fetchSpotPage } from './production-smoke'
import { PRODUCTION_ORIGIN, SOLANA_MAINNET_GENESIS_HASH } from '../solanaIdentity'
import { PublicKey } from '@solana/web3.js'
import { isIP } from 'node:net'
import { nonProductionHost, unusableMainnetKey } from '../mainnetPolicy'
import { spotMarket } from '../spotMarket'
import { verifySpotAccounts } from './spot-accounts'

type Fields = Record<string, unknown>
function fields(value: unknown, name: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Missing or invalid ' + name)
  return value as Fields
}

const routeNames = ['batch', 'dlmm', 'rfq', 'stableswap'] as const
const moduleNames = ['farms', 'cover', 'launchpad', 'perps', 'options', 'primitives'] as const

// Keep this in sync with the public release validator.
function publicEndpoint(endpoint: unknown, indexer: boolean) {
  const invalid = new Error(indexer ? 'Expected the reviewed mainnet indexer HTTPS origin' : 'Expected the mainnet public RPC endpoint')
  if (typeof endpoint !== 'string') throw invalid
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw invalid
  }
  const host = url.hostname
  if (url.protocol !== 'https:' || url.username || url.password || endpoint.includes('?') || endpoint.includes('#') ||
      !host.includes('.') || host.endsWith('.') || isIP(host) || host.endsWith('.local') ||
      nonProductionHost(url) || /(^|[./_-])(testnet|devnet)([./_-]|$)/i.test(url.pathname) ||
      (indexer && (url.origin !== PRODUCTION_ORIGIN || (endpoint !== url.origin && endpoint !== url.origin + '/')))) throw invalid
  return indexer ? url.origin : url.href
}

const otherPrograms = ['activationGate', 'registry', 'treasury', 'riskController', 'crankRewards',
  'derivativesMatching', 'governance', 'oracleBuffer', 'referrals']
const mintNames = ['xor', 'ss', 's3', 'usdt', 'usdc', 'kusd', 's3_lp']
const stableMintPins: Record<string, string> = {
  usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  usdt: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
}

// Only the applied output from deploy_mainnet.py includes mainnetLaunch.
// The plan and testnet deployments cannot authorize this comparison.
export function spotRelease(value: unknown) {
  const artifact = fields(value, 'program-ids.json')
  const launch = fields(artifact.mainnetLaunch, 'mainnetLaunch')
  if (artifact.deployment_label !== 'mainnet-v1' || launch.cluster !== 'mainnet-beta' || 'testnetLaunch' in artifact) {
    throw new Error('Expected an applied mainnet release')
  }
  const defaults = fields(artifact.releaseDefaults, 'releaseDefaults')
  const origin = publicEndpoint(defaults.indexerHttpEndpoint, true)
  const rpc = publicEndpoint(defaults.rpcEndpoint, false)
  if (artifact.cluster !== defaults.rpcEndpoint || ('cluster' in defaults && defaults.cluster !== launch.cluster)) {
    throw new Error('Inconsistent mainnet cluster in release')
  }
  const ids = fields(artifact.releaseProgramIds, 'releaseProgramIds')
  const programs = fields(artifact.programs, 'programs')
  const seen = new Set(['So11111111111111111111111111111111111111112'])
  const address = (key: string, id: unknown, expected: unknown) => {
    const invalid = new Error('Invalid, mismatched, duplicate or testnet release address for ' + key)
    if (typeof id !== 'string' || id !== expected || seen.has(id)) throw invalid
    let value: PublicKey
    try { value = new PublicKey(id) } catch { throw invalid }
    if (value.toBase58() !== id || unusableMainnetKey(value)) throw invalid
    seen.add(id)
    return id
  }
  const readIds = (names: readonly string[]) => Object.fromEntries(names.map(name => {
    const key = name === 'batch' ? 'batchAuction' : name
    const deployed = programs['solswap-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())]
    return [name, address(name, ids[key], deployed)]
  }))
  const routePrograms = readIds(routeNames)
  const modulePrograms = readIds(moduleNames)
  const other = readIds(otherPrograms)
  // The deployed risk engine has no entry in the generated web manifest.
  const engine = programs['solswap-risk-engine']
  address('riskEngine', engine, 'riskEngine' in ids ? ids.riskEngine : engine)
  // `deploy_mainnet.py --program-set spot` deploys six programs. The other 14 addresses are reserved, and there is no bridge.
  if ('programSet' in launch && launch.programSet !== 'spot') throw new Error('Unknown program set in release')
  const spotSet = launch.programSet === 'spot'
  const bridge = spotSet ? [] : ['sccp', 'sccpVerifier']
  for (const key of bridge) address(key, ids[key], ids[key])
  if (Object.keys(programs).length !== 20 || Object.keys(ids).length !== 19 + bridge.length + Number('riskEngine' in ids)) {
    throw new Error('Unexpected programs in release')
  }
  // The indexer refuses to start with a program that does not exist, so a spot launch gives it only the DLMM.
  const expectedCapabilities = {
    routePrograms: Object.fromEntries(routeNames.map(name => [name, spotSet && name !== 'dlmm' ? null : routePrograms[name]])),
    modulePrograms: Object.fromEntries(moduleNames.map(name => [name, spotSet ? null : modulePrograms[name]])),
  }
  const payer = address('payer', artifact.payer, artifact.payer)
  const book = fields(launch.mints, 'mainnetLaunch.mints')
  const mints = Object.fromEntries(mintNames.map(name => {
    const field = name === 's3_lp' ? 's3LpMint' : name + 'Mint'
    const mirrored = ['xor', 'ss', 's3'].includes(name) || field in defaults
    const mint = address(name, book[name], mirrored ? defaults[field] : book[name])
    if (stableMintPins[name] && stableMintPins[name] !== mint) throw new Error('Invalid pinned mint for ' + name)
    return [name, mint]
  }))
  if (Object.keys(book).length !== mintNames.length) throw new Error('Unexpected mint in release')
  const { xor: quoteMint, ss: ssMint, s3: s3Mint } = mints
  const market = spotMarket({ dlmmProgramId: new PublicKey(routePrograms.dlmm),
    ssMint: new PublicKey(ssMint), xorMint: new PublicKey(quoteMint) })!
  return { origin, rpc, payer, spotSet, routePrograms, modulePrograms, expectedCapabilities, other, quoteMint, ssMint, s3Mint, mints, pool: market.address }
}

function checkSpotCapabilities(value: unknown, expected: ReturnType<typeof spotRelease>) {
  const actual = fields(value, 'health capabilities')
  const enabled = actual.enabledRoutes
  const routes = routeNames.filter(name => expected.expectedCapabilities.routePrograms[name])
  if (!Array.isArray(enabled) || enabled.length !== routes.length || !routes.every(name => enabled.includes(name))) {
    throw new Error('Missing or unexpected enabled spot routes')
  }
  for (const group of ['routePrograms', 'modulePrograms'] as const) {
    const ids = fields(actual[group], group)
    const wanted = expected.expectedCapabilities[group]
    if (Object.keys(ids).length !== Object.keys(wanted).length) {
      throw new Error('Unexpected count of ' + group)
    }
    for (const [name, address] of Object.entries(wanted)) {
      if (ids[name] !== address) throw new Error('Mainnet release mismatch in ' + group + '.' + name)
    }
  }
  if (actual.quoteMint !== expected.quoteMint) throw new Error('Mainnet release mismatch in quoteMint')
  const spot = fields(actual.spotMarket, 'spotMarket')
  if (spot.pool !== expected.pool || spot.baseMint !== expected.ssMint || spot.quoteMint !== expected.quoteMint ||
      spot.commitment !== 'finalized') throw new Error('Expected finalized mainnet SS/XOR market')
}

// Compare the web release's actual indexer with the applied mainnet records.
// SI's deployment identity and evidence gate remain a separate check.
export async function runSpotSmoke(artifact: unknown, fetchImpl?: Parameters<typeof fetchSpotHealth>[1]) {
  const expected = spotRelease(artifact)
  const health = await fetchSpotHealth(expected.origin, fetchImpl)
  if (!health || health.ok !== true || health.serviceId !== 'si.soramitsu.io' || health.ecosystem !== 'solana' || health.chainId !== 'solana:mainnet' ||
      health.network !== 'mainnet' || health.genesisHash !== SOLANA_MAINNET_GENESIS_HASH ||
      'rpcEndpoint' in health || 'lastMasterSeqno' in health) {
    throw new Error('Expected mainnet health and genesis hash from the release indexer')
  }
  const healthAgeSec = Math.floor(Date.now() / 1000) - Number(health.syncedAt)
  if (!Number.isSafeInteger(health.latestSlot) || Number(health.latestSlot) <= 0 ||
      !Number.isSafeInteger(health.syncedAt) || healthAgeSec < -30 ||
      healthAgeSec > 120) throw new Error('Expected a positive slot and fresh mainnet health')
  checkSpotCapabilities(health.capabilities, expected)
  return { origin: expected.origin, latestSlot: health.latestSlot, syncedAt: health.syncedAt }
}

// A successful identity check alone cannot establish that the application can
// read history. Exercise each public route with one known public wallet.
export async function verifySpotPages(expected: ReturnType<typeof spotRelease>,
                                      chain: Pick<Awaited<ReturnType<typeof verifySpotAccounts>>, 'baseDecimals' | 'quoteDecimals'>,
                                      fetchImpl?: Parameters<typeof fetchSpotHealth>[1]) {
  const key = expected.ssMint + '::' + expected.quoteMint
  const observed = []
  for (const wallet of [null, expected.payer]) {
    const prefix = wallet ? 'accounts/' + wallet : 'markets/' + expected.pool
    for (const kind of ['liquidity', 'swaps']) {
      const path = '/api/indexer/v1/' + prefix + '/' + kind
      const page = fields(await fetchSpotPage(expected.origin, path, wallet && kind === 'swaps' ? key : undefined, fetchImpl), kind)
      const age = Math.floor(Date.now() / 1000) - Number(page.syncedAt)
      const rows = kind === 'swaps' ? page.swaps : page.events
      if (page.marketAddress !== expected.pool || page.marketKey !== key || page.commitment !== 'finalized' ||
          page.baseMint !== expected.ssMint || page.quoteMint !== expected.quoteMint || page.wallet !== wallet ||
          page.baseDecimals !== chain.baseDecimals || page.quoteDecimals !== chain.quoteDecimals ||
          !Number.isSafeInteger(page.slot) || Number(page.slot) <= 0 ||
          !Number.isSafeInteger(page.syncedAt) || age < -30 || age > 120 ||
          !Array.isArray(rows) || rows.length !== page.total || rows.some(row => wallet && row.wallet !== wallet) ||
          (kind === 'liquidity' && (!Array.isArray(page.positions) || !page.pool))) {
        throw new Error('Invalid finalized SS/XOR ' + kind + ' history')
      }
      observed.push({ path, slot: page.slot, records: rows.length })
    }
  }
  return observed
}

if (require.main === module) {
  const main = async () => {
    const args = process.argv.slice(2)
    const mode = args.length === 2 ? args.shift() : '--with-pool'
    if (args.length !== 1 || !['--artifact-only', '--indexer-only', '--with-pool'].includes(mode ?? '')) {
      throw new Error('Expected [--artifact-only|--indexer-only|--with-pool] followed by the applied mainnet program-ids.json')
    }
    let artifact: unknown
    try {
      artifact = JSON.parse(readFileSync(args[0], 'utf8'))
    } catch {
      throw new Error('Could not read the mainnet release artifact as JSON')
    }
    const release = spotRelease(artifact)
    const indexer = mode === '--artifact-only' ? null : await runSpotSmoke(artifact)
    const chain = mode === '--with-pool' ? await verifySpotAccounts(release) : null
    const history = chain ? await verifySpotPages(release, chain) : null
    console.log(JSON.stringify({ mode, indexer, chain, history }, null, 2))
  }
  main().catch((error) => {
    console.error('Solswap spot indexer release comparison failed')
    console.error(error)
    process.exitCode = 1
  })
}
