import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { PublicKey } from '@solana/web3.js'

import { loadConfig } from '../config'
import { startupFailureLogContext } from '../index'
import { PRODUCTION_ORIGIN } from '../solanaIdentity'
import testnetAddresses from '../testnetAddresses.json'

const controlledKeys = [
  'HOST',
  'PORT',
  'PUBLIC_BASE_URL',
  'SOLANA_RPC_ENDPOINT',
  'BATCH_AUCTION_PROGRAM_ID',
  'DLMM_PROGRAM_ID',
  'RFQ_PROGRAM_ID',
  'STABLESWAP_PROGRAM_ID',
  'FARMS_PROGRAM_ID',
  'PERPS_PROGRAM_ID',
  'OPTIONS_PROGRAM_ID',
  'PRIMITIVES_PROGRAM_ID',
  'COVER_PROGRAM_ID',
  'LAUNCHPAD_PROGRAM_ID',
  'XOR_MINT',
  'SS_MINT',
  'QUOTE_USD_RATE',
  'ACCOUNT_SCAN_LIMIT',
  'MARKET_SCAN_LIMIT',
  'RPC_BATCH_SIZE',
  'RPC_BATCH_CONCURRENCY',
  'CACHE_TTL_MS',
  'CACHE_MAX_ENTRIES',
  'CORS_ALLOW_ORIGIN',
  'TRUSTED_PROXY_CIDRS',
  'HTTP_BODY_LIMIT_BYTES',
  'RATE_LIMIT_WINDOW_MS',
  'RATE_LIMIT_MAX',
  'RATE_LIMIT_MAX_KEYS',
  'RATE_LIMIT_GLOBAL_WINDOW_MS',
  'RATE_LIMIT_GLOBAL_MAX',
  'RPC_RETRY_ATTEMPTS',
  'RPC_RETRY_BASE_DELAY_MS',
] as const

function withCleanConfigEnv<T>(overrides: Record<string, string>, callback: () => T): T {
  const previous = new Map<string, string | undefined>()
  for (const key of controlledKeys) {
    previous.set(key, process.env[key])
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(overrides)) process.env[key] = value
  try {
    return callback()
  } finally {
    for (const key of controlledKeys) {
      const value = previous.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function expectConfigFailure(overrides: Record<string, string>, expected: RegExp) {
  assert.throws(() => withCleanConfigEnv(overrides, loadConfig), expected)
}

const defaults = withCleanConfigEnv({}, loadConfig)
assert.equal(defaults.port, 8788)
assert.equal(defaults.rpcEndpoint, 'https://api.mainnet-beta.solana.com/')
assert.equal(defaults.accountScanLimit, 150)
assert.equal(defaults.batchAuctionProgramId, null)
assert.equal(defaults.quoteUsdRate, null, 'Without a rate there must be no USD values')
assert.deepEqual([defaults.rpcBatchSize, defaults.rpcBatchConcurrency, defaults.cacheMaxEntries], [50, 2, 512])

const validKey = new PublicKey(1).toBase58()
const primitivesKey = new PublicKey(4).toBase58()
const quoteMint = new PublicKey(5).toBase58()
const valid = withCleanConfigEnv(
  {
    HOST: ' 127.0.0.1 ',
    PORT: '18888',
    SOLANA_RPC_ENDPOINT: 'https://mainnet-rpc.example.org/rpc?project=public-id',
    BATCH_AUCTION_PROGRAM_ID: validKey,
    DLMM_PROGRAM_ID: new PublicKey(2).toBase58(),
    RFQ_PROGRAM_ID: new PublicKey(3).toBase58(),
    PRIMITIVES_PROGRAM_ID: primitivesKey,
    XOR_MINT: quoteMint,
    SS_MINT: new PublicKey(6).toBase58(),
    QUOTE_USD_RATE: '1.25',
    ACCOUNT_SCAN_LIMIT: '200',
    MARKET_SCAN_LIMIT: '300',
    CACHE_TTL_MS: '0',
    RATE_LIMIT_WINDOW_MS: '1000',
    RATE_LIMIT_MAX: '50',
    RATE_LIMIT_MAX_KEYS: '500',
    RATE_LIMIT_GLOBAL_WINDOW_MS: '2000',
    RATE_LIMIT_GLOBAL_MAX: '1000',
    TRUSTED_PROXY_CIDRS: '10.0.0.0/8,2001:db8::/32',
    HTTP_BODY_LIMIT_BYTES: '32768',
    RPC_RETRY_ATTEMPTS: '5',
    RPC_RETRY_BASE_DELAY_MS: '0',
  },
  loadConfig,
)
assert.equal(valid.host, '127.0.0.1')
assert.equal(valid.port, 18888)
assert.equal(valid.quoteUsdRate, 1.25)
assert.equal(valid.cacheTtlMs, 0)
assert.equal(valid.batchAuctionProgramId?.toBase58(), validKey)
assert.equal(valid.primitivesProgramId?.toBase58(), primitivesKey)
assert.equal(valid.xorMint?.toBase58(), quoteMint)
assert.equal(valid.perpsProgramId, null)
assert.deepEqual(valid.trustedProxyCidrs, ['10.0.0.0/8', '2001:db8::/32'])
assert.equal(valid.httpBodyLimitBytes, 32768)

for (const [overrides, expected] of [
  [{ PORT: '8788oops' }, /PORT must be an integer/],
  [{ PORT: '' }, /PORT must be an integer/],
  [{ PORT: '1.5' }, /PORT must be an integer/],
  [{ PORT: '08788' }, /PORT must be an integer/],
  [{ PORT: '-0' }, /PORT must be an integer/],
  [{ PORT: '0' }, /PORT must be an integer/],
  [{ PORT: '65536' }, /PORT must be an integer/],
  [{ PORT: '9007199254740993' }, /PORT must be an integer/],
  [{ QUOTE_USD_RATE: '1usd' }, /QUOTE_USD_RATE must be a finite number/],
  [{ QUOTE_USD_RATE: '0x10' }, /QUOTE_USD_RATE must be a finite number in decimal notation/],
  [{ QUOTE_USD_RATE: '1e3' }, /QUOTE_USD_RATE must be a finite number in decimal notation/],
  [{ QUOTE_USD_RATE: '01' }, /QUOTE_USD_RATE must be a finite number in decimal notation/],
  [{ QUOTE_USD_RATE: '' }, /QUOTE_USD_RATE must be a finite number/],
  [{ QUOTE_USD_RATE: '0' }, /QUOTE_USD_RATE must be a finite number/],
  [{ QUOTE_USD_RATE: '-1' }, /QUOTE_USD_RATE must be a finite number/],
  [{ QUOTE_USD_RATE: '1' }, /QUOTE_USD_RATE must not be 1, which is a placeholder/],
  [{ QUOTE_USD_RATE: '1.00' }, /QUOTE_USD_RATE must not be 1, which is a placeholder/],
  [{ ACCOUNT_SCAN_LIMIT: '0' }, /ACCOUNT_SCAN_LIMIT must be an integer/],
  [{ MARKET_SCAN_LIMIT: '-1' }, /MARKET_SCAN_LIMIT must be an integer/],
  [{ MARKET_SCAN_LIMIT: '1001' }, /MARKET_SCAN_LIMIT must be an integer/],
  [{ RPC_BATCH_SIZE: '0' }, /RPC_BATCH_SIZE must be an integer/],
  [{ RPC_BATCH_CONCURRENCY: '33' }, /RPC_BATCH_CONCURRENCY must be an integer/],
  [{ CACHE_TTL_MS: '-1' }, /CACHE_TTL_MS must be an integer/],
  [{ CACHE_MAX_ENTRIES: '0' }, /CACHE_MAX_ENTRIES must be an integer/],
  [{ SS_MINT: validKey }, /XOR_MINT must be set/],
  [{ RATE_LIMIT_WINDOW_MS: '0' }, /RATE_LIMIT_WINDOW_MS must be an integer/],
  [{ RATE_LIMIT_MAX: '0' }, /RATE_LIMIT_MAX must be an integer/],
  [{ RATE_LIMIT_MAX_KEYS: '0' }, /RATE_LIMIT_MAX_KEYS must be an integer/],
  [{ RATE_LIMIT_GLOBAL_WINDOW_MS: '0' }, /RATE_LIMIT_GLOBAL_WINDOW_MS must be an integer/],
  [{ RATE_LIMIT_GLOBAL_MAX: '0' }, /RATE_LIMIT_GLOBAL_MAX must be an integer/],
  [{ HTTP_BODY_LIMIT_BYTES: '1023' }, /HTTP_BODY_LIMIT_BYTES must be an integer/],
  [{ RPC_RETRY_ATTEMPTS: '0' }, /RPC_RETRY_ATTEMPTS must be an integer/],
  [{ RPC_RETRY_BASE_DELAY_MS: '-1' }, /RPC_RETRY_BASE_DELAY_MS must be an integer/],
] as Array<[Record<string, string>, RegExp]>) {
  expectConfigFailure(overrides, expected)
}

expectConfigFailure({ TRUSTED_PROXY_CIDRS: '' }, /must be a non-empty list/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: 'not-an-ip' }, /contains invalid IP or CIDR/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '10.0.0.1\/33' }, /contains invalid IP or CIDR/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '2001:db8::\/129' }, /contains invalid IP or CIDR/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '0.0.0.0\/0' }, /contains an overbroad CIDR/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '::\/0' }, /contains an overbroad CIDR/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '2001:DB8::\/32' }, /contains non-canonical IP or CIDR/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '::ffff:c000:201' }, /contains non-canonical IP or CIDR/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '10.1.2.3\/8' }, /contains CIDR host bits/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '10.0.0.0\/8,10.0.0.0\/8' }, /contains duplicate entry/)
expectConfigFailure({ TRUSTED_PROXY_CIDRS: '10.0.0.0\/8,10.1.0.0\/16' }, /contains overlapping entries/)

for (const key of controlledKeys.filter((name) => name.endsWith('_PROGRAM_ID') || name.endsWith('_MINT'))) {
  expectConfigFailure({ [key]: 'not-a-public-key' }, new RegExp(`${key} must be a valid Solana public key`))
  expectConfigFailure({ [key]: PublicKey.default.toBase58() }, /default or known testnet/)
  for (const address of testnetAddresses) {
    expectConfigFailure({ [key]: address }, /default or known testnet/)
  }
}
assert.ok(testnetAddresses.includes('rUYCMj17t7qdEpbviKCyHen7i2MBiqGTAzocF7Tgq1J'))
assert.ok(testnetAddresses.includes('F8fHvHoHk43gV1wz6AscpqMQV6sgHVcn7TpfwrJ4rFuh'))
expectConfigFailure({ SS_MINT: validKey, XOR_MINT: quoteMint }, /DLMM_PROGRAM_ID must be set/)
expectConfigFailure({ DLMM_PROGRAM_ID: validKey, SS_MINT: quoteMint, XOR_MINT: quoteMint }, /distinct/)
expectConfigFailure({ DLMM_PROGRAM_ID: validKey, XOR_MINT: validKey }, /distinct/)
expectConfigFailure({ FARMS_PROGRAM_ID: validKey, RFQ_PROGRAM_ID: validKey }, /distinct/)
for (const host of [
  'API.TESTNET.SOLANA.COM.', 'api.devnet.solana.com', 'solana-testnet-rpc.publicnode.com',
  'test.solswap.io', 'TEST.SOLSWAP.IO.:443', '%74est.solswap.io', 'rpc.test.solswap.io', 'solswap-indexer.sora',
  'si.soramitsu.io', 'solswap-indexer.sora.mon.taira.sora.net', 'other.taira.sora.org',
]) expectConfigFailure({ SOLANA_RPC_ENDPOINT: 'https://' + host + '/rpc' }, /must target Solana mainnet/)
assert.ok(testnetAddresses.includes('6tDpj46pPRtJz2ZmMcpqKCSf8JWs3f64rB2tz1qac87C'))
assert.ok(testnetAddresses.includes('6dFZf4qLcfQyL4vYQX8HfdvxSq3A3zxkfbYSQ1idMCyY'))

// The deployment reports the Solswap address unless the operator picks the other reviewed one.
assert.equal(withCleanConfigEnv({}, loadConfig).publicBaseUrl, PRODUCTION_ORIGIN)
assert.equal(withCleanConfigEnv({ PUBLIC_BASE_URL: 'https://si.soramitsu.io' }, loadConfig).publicBaseUrl, 'https://si.soramitsu.io')
for (const PUBLIC_BASE_URL of ['https://test.solswap.io', PRODUCTION_ORIGIN + '/', 'http://indexer.solswap.io', 'https://example.org']) {
  expectConfigFailure({ PUBLIC_BASE_URL }, /PUBLIC_BASE_URL must be one of/)
}

expectConfigFailure({ SOLANA_RPC_ENDPOINT: 'not a URL' }, /must be a valid http or https URL/)
expectConfigFailure({ SOLANA_RPC_ENDPOINT: 'ftp://rpc.example.org' }, /must be a valid http or https URL/)
expectConfigFailure({ SOLANA_RPC_ENDPOINT: 'http://rpc.example.org' }, /must use HTTPS outside localhost/)
assert.equal(
  withCleanConfigEnv({ SOLANA_RPC_ENDPOINT: 'http://127.0.0.1:8899' }, loadConfig).rpcEndpoint,
  'http://127.0.0.1:8899',
)
expectConfigFailure({ SOLANA_RPC_ENDPOINT: 'https://operator:secret@rpc.example.org' }, /must not contain URL credentials/)
expectConfigFailure({ SOLANA_RPC_ENDPOINT: 'https://rpc.example.org/path#api-key' }, /must not contain a URL fragment/)
expectConfigFailure({ SOLANA_RPC_ENDPOINT: 'https://%6fperator:secret@rpc.example.org' }, /must not contain URL credentials/)
assert.equal(
  withCleanConfigEnv(
    { SOLANA_RPC_ENDPOINT: 'https://rpc.example.org/private/project-id?api-key=sensitive-value' },
    loadConfig,
  ).rpcEndpoint,
  'https://rpc.example.org/private/project-id?api-key=sensitive-value',
)
expectConfigFailure(
  { SOLANA_RPC_ENDPOINT: 'https://api.testnet.solana.com' },
  /must target Solana mainnet/,
)
expectConfigFailure(
  { SOLANA_RPC_ENDPOINT: 'https://api.devnet.solana.com' },
  /must target Solana mainnet/,
)

// The operator must learn which variable is wrong, without the provider URL in the log.
const refusedStart = spawnSync(process.execPath, [...process.execArgv, join(__dirname, '..', 'index.ts')], {
  encoding: 'utf8',
  env: {
    ...process.env,
    SOLANA_RPC_ENDPOINT: 'https://rpc.example.org/private/project-id?api-key=sensitive-value',
    PERPS_PROGRAM_ID: 'CHANGE_ME_PERPS_PROGRAM_ID',
  },
})
assert.equal(refusedStart.status, 1)
assert.match(refusedStart.stdout, /"reason":"PERPS_PROGRAM_ID must be a valid Solana public key\."/)
assert.doesNotMatch(refusedStart.stdout + refusedStart.stderr, /project-id|sensitive-value/)

// The same holds for a start that the chain refuses: say which check failed, and nothing about the provider.
const unreachable = spawnSync(process.execPath, [...process.execArgv, join(__dirname, '..', 'index.ts')], {
  encoding: 'utf8',
  env: {
    ...process.env,
    SOLANA_RPC_ENDPOINT: 'http://127.0.0.1:1/private/project-id?api-key=sensitive-value',
    RPC_RETRY_ATTEMPTS: '1',
  },
})
assert.equal(unreachable.status, 1)
assert.match(unreachable.stdout, /"reason":"get(GenesisHash|Slot)_failed_after_1_attempts"/)
assert.doesNotMatch(unreachable.stdout + unreachable.stderr, /project-id|sensitive-value/)
assert.deepEqual(startupFailureLogContext(new Error('invalid_mainnet_program')), { errorName: 'Error', reason: 'invalid_mainnet_program' })
for (const message of ['fetch failed for https://rpc.example.org/?api-key=x', 'c0ffee00c0ffee00', 'a_b c', '']) {
  assert.deepEqual(startupFailureLogContext(new Error(message)), { errorName: 'Error' })
}

process.stdout.write('solswap config fail-closed tests passed\n')
