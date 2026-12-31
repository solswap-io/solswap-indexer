import { clusterApiUrl, PublicKey } from '@solana/web3.js'
import { isIP } from 'node:net'
import { nonProductionHost, unusableMainnetKey } from './mainnetPolicy'
import { PRODUCTION_ORIGIN, PUBLIC_ORIGINS } from './solanaIdentity'

export type Config = {
  host: string
  port: number
  /** The address clients reach this deployment at, one of PUBLIC_ORIGINS. */
  publicBaseUrl: string
  rpcEndpoint: string
  batchAuctionProgramId: PublicKey | null
  dlmmProgramId: PublicKey | null
  rfqProgramId: PublicKey | null
  stableswapProgramId: PublicKey | null
  farmsProgramId: PublicKey | null
  perpsProgramId: PublicKey | null
  optionsProgramId: PublicKey | null
  primitivesProgramId: PublicKey | null
  coverProgramId: PublicKey | null
  launchpadProgramId: PublicKey | null
  /** Every Solswap market is quoted in XOR. */
  xorMint: PublicKey | null
  /** Enables finalized DLMM SS/XOR history with both quote and program configured. */
  ssMint?: PublicKey | null
  /** USD per XOR. Null leaves every USD value empty. */
  quoteUsdRate: number | null
  accountScanLimit: number
  marketScanLimit: number
  rpcBatchSize: number
  rpcBatchConcurrency: number
  cacheTtlMs: number
  cacheMaxEntries: number
  corsAllowOrigin: string
  trustedProxyCidrs: string[]
  httpBodyLimitBytes: number
  rateLimitWindowMs: number
  rateLimitMax: number
  rateLimitMaxKeys: number
  rateLimitGlobalWindowMs: number
  rateLimitGlobalMax: number
  rpcRetryAttempts: number
  rpcRetryBaseDelayMs: number
}

function envString(key: string): string | null {
  const raw = process.env[key]
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  return value.length > 0 ? value : null
}

type ParsedTrustedProxy = { value: string; family: 4 | 6; prefix: number; bytes: number[] }

function ipBytes(address: string, family: 4 | 6): number[] {
  if (family === 4) return address.split('.').map(Number)
  const [left = '', right = ''] = address.split('::')
  const leftParts = left ? left.split(':') : []
  const rightParts = right ? right.split(':') : []
  const parts = [
    ...leftParts,
    ...Array.from({ length: 8 - leftParts.length - rightParts.length }, () => '0'),
    ...rightParts,
  ]
  return parts.flatMap((part) => {
    const value = Number.parseInt(part, 16)
    return [value >>> 8, value & 0xff]
  })
}

function hasHostBits(bytes: number[], prefix: number): boolean {
  const fullBytes = Math.floor(prefix / 8)
  const remainingBits = prefix % 8
  if (remainingBits > 0 && (bytes[fullBytes] & (0xff >>> remainingBits)) !== 0) return true
  return bytes.slice(fullBytes + (remainingBits > 0 ? 1 : 0)).some((byte) => byte !== 0)
}

function parseTrustedProxy(value: string): ParsedTrustedProxy {
  const [address, prefix, ...extra] = value.split('/')
  const detectedFamily = isIP(address)
  if (extra.length > 0 || detectedFamily === 0) {
    throw new Error(`TRUSTED_PROXY_CIDRS contains invalid IP or CIDR ${JSON.stringify(value)}.`)
  }
  const family = detectedFamily as 4 | 6
  const maximum = family === 4 ? 32 : 128
  if (prefix !== undefined && !/^(0|[1-9][0-9]*)$/.test(prefix)) {
    throw new Error(`TRUSTED_PROXY_CIDRS contains invalid IP or CIDR ${JSON.stringify(value)}.`)
  }
  const parsedPrefix = prefix === undefined ? maximum : Number(prefix)
  if (!Number.isSafeInteger(parsedPrefix) || parsedPrefix > maximum) {
    throw new Error(`TRUSTED_PROXY_CIDRS contains invalid IP or CIDR ${JSON.stringify(value)}.`)
  }
  if (prefix !== undefined && parsedPrefix < (family === 4 ? 8 : 32)) {
    throw new Error(`TRUSTED_PROXY_CIDRS contains an overbroad CIDR ${JSON.stringify(value)}.`)
  }
  const canonical =
    family === 4
      ? address.split('.').map(Number).join('.')
      : new URL(`http://[${address}]/`).hostname.slice(1, -1)
  if (canonical !== address || (family === 6 && address.startsWith('::ffff:'))) {
    throw new Error(`TRUSTED_PROXY_CIDRS contains non-canonical IP or CIDR ${JSON.stringify(value)}.`)
  }
  const bytes = ipBytes(address, family)
  if (prefix !== undefined && hasHostBits(bytes, parsedPrefix)) {
    throw new Error(`TRUSTED_PROXY_CIDRS contains CIDR host bits ${JSON.stringify(value)}.`)
  }
  return { value, family, prefix: parsedPrefix, bytes }
}

function proxiesOverlap(left: ParsedTrustedProxy, right: ParsedTrustedProxy): boolean {
  if (left.family !== right.family) return false
  const prefix = Math.min(left.prefix, right.prefix)
  const fullBytes = Math.floor(prefix / 8)
  for (let index = 0; index < fullBytes; index += 1) {
    if (left.bytes[index] !== right.bytes[index]) return false
  }
  if (prefix % 8 === 0) return true
  const mask = (0xff << (8 - (prefix % 8))) & 0xff
  return (left.bytes[fullBytes] & mask) === (right.bytes[fullBytes] & mask)
}

function trustedProxyCidrsFromEnv(): string[] {
  const configured = process.env.TRUSTED_PROXY_CIDRS
  if (configured === undefined) return []
  const raw = configured.trim()
  if (!raw) {
    throw new Error('TRUSTED_PROXY_CIDRS must be a non-empty list of canonical, non-overlapping IPs or CIDRs.')
  }
  const values = raw.split(/[\s,]+/).filter(Boolean)
  const parsed = values.map(parseTrustedProxy)
  const seen = new Set<string>()
  for (const proxy of parsed) {
    if (seen.has(proxy.value)) {
      throw new Error(`TRUSTED_PROXY_CIDRS contains duplicate entry ${JSON.stringify(proxy.value)}.`)
    }
    seen.add(proxy.value)
  }
  for (let left = 0; left < parsed.length; left += 1) {
    for (let right = left + 1; right < parsed.length; right += 1) {
      if (proxiesOverlap(parsed[left], parsed[right])) {
        throw new Error(
          `TRUSTED_PROXY_CIDRS contains overlapping entries ${JSON.stringify(parsed[left].value)} and ${JSON.stringify(parsed[right].value)}.`,
        )
      }
    }
  }
  return parsed.map((entry) => entry.value)
}

const CANONICAL_INTEGER_PATTERN = /^(?:0|-[1-9][0-9]*|[1-9][0-9]*)$/

function envInt(key: string, fallback: number, options: { min?: number; max?: number } = {}): number {
  const configured = process.env[key]
  if (configured === undefined) return fallback
  const raw = configured.trim()
  if (!CANONICAL_INTEGER_PATTERN.test(raw)) {
    throw new Error(`${key} must be an integer.`)
  }
  const value = Number(raw)
  if (
    !Number.isSafeInteger(value) ||
    (options.min !== undefined && value < options.min) ||
    (options.max !== undefined && value > options.max)
  ) {
    const range = [
      options.min === undefined ? null : `>= ${options.min}`,
      options.max === undefined ? null : `<= ${options.max}`,
    ].filter(Boolean).join(' and ')
    throw new Error(`${key} must be an integer${range ? ` (${range})` : ''}.`)
  }
  return value
}

function envFloat(key: string, options: { min?: number; max?: number } = {}): number | null {
  const configured = process.env[key]
  if (configured === undefined) return null
  const raw = configured.trim()
  if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(raw)) {
    throw new Error(`${key} must be a finite number in decimal notation.`)
  }
  const value = Number(raw)
  if (
    !Number.isFinite(value) ||
    (options.min !== undefined && value < options.min) ||
    (options.max !== undefined && value > options.max)
  ) {
    const range = [
      options.min === undefined ? null : `>= ${options.min}`,
      options.max === undefined ? null : `<= ${options.max}`,
    ].filter(Boolean).join(' and ')
    throw new Error(`${key} must be a finite number${range ? ` (${range})` : ''}.`)
  }
  return value
}

function envPubkey(key: string): PublicKey | null {
  const raw = envString(key)
  if (!raw) return null
  let address: PublicKey
  try {
    address = new PublicKey(raw)
  } catch {
    throw new Error(`${key} must be a valid Solana public key.`)
  }
  if (address.toBase58() !== raw || unusableMainnetKey(address)) {
    throw new Error(`${key} must not be a default or known testnet address.`)
  }
  return address
}

function rpcEndpointFromEnv(): string {
  const value = envString('SOLANA_RPC_ENDPOINT') ?? clusterApiUrl('mainnet-beta')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('SOLANA_RPC_ENDPOINT must be a valid http or https URL.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('SOLANA_RPC_ENDPOINT must be a valid http or https URL.')
  }
  const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
  if (url.protocol !== 'https:' && !isLocalhost) {
    throw new Error('SOLANA_RPC_ENDPOINT must use HTTPS outside localhost.')
  }
  if (url.username || url.password) {
    throw new Error('SOLANA_RPC_ENDPOINT must not contain URL credentials.')
  }
  if (url.hash) {
    throw new Error('SOLANA_RPC_ENDPOINT must not contain a URL fragment.')
  }
  if (nonProductionHost(url)) {
    throw new Error('SOLANA_RPC_ENDPOINT must target Solana mainnet.')
  }
  return value
}

function publicBaseUrlFromEnv(): string {
  const value = envString('PUBLIC_BASE_URL') ?? PRODUCTION_ORIGIN
  if (!PUBLIC_ORIGINS.includes(value)) throw new Error(`PUBLIC_BASE_URL must be one of ${PUBLIC_ORIGINS.join(', ')}.`)
  return value
}

function quoteUsdRateFromEnv(): number | null {
  const rate = envFloat('QUOTE_USD_RATE', { min: Number.MIN_VALUE })
  // The Solswap deploy script writes 1, which would show every XOR amount as the same number of dollars.
  if (rate === 1) {
    throw new Error('QUOTE_USD_RATE must not be 1, which is a placeholder: remove it, or set the reviewed USD price of one XOR.')
  }
  return rate
}

export function loadConfig(): Config {
  const config = {
    host: envString('HOST') ?? '0.0.0.0',
    port: envInt('PORT', 8788, { min: 1, max: 65_535 }),
    publicBaseUrl: publicBaseUrlFromEnv(),
    rpcEndpoint: rpcEndpointFromEnv(),
    batchAuctionProgramId: envPubkey('BATCH_AUCTION_PROGRAM_ID'),
    dlmmProgramId: envPubkey('DLMM_PROGRAM_ID'),
    rfqProgramId: envPubkey('RFQ_PROGRAM_ID'),
    stableswapProgramId: envPubkey('STABLESWAP_PROGRAM_ID'),
    farmsProgramId: envPubkey('FARMS_PROGRAM_ID'),
    perpsProgramId: envPubkey('PERPS_PROGRAM_ID'),
    optionsProgramId: envPubkey('OPTIONS_PROGRAM_ID'),
    primitivesProgramId: envPubkey('PRIMITIVES_PROGRAM_ID'),
    coverProgramId: envPubkey('COVER_PROGRAM_ID'),
    launchpadProgramId: envPubkey('LAUNCHPAD_PROGRAM_ID'),
    xorMint: envPubkey('XOR_MINT'),
    ssMint: envPubkey('SS_MINT'),
    quoteUsdRate: quoteUsdRateFromEnv(),
    // One getSignaturesForAddress call returns at most 1000 signatures.
    accountScanLimit: envInt('ACCOUNT_SCAN_LIMIT', 150, { min: 1, max: 1000 }),
    marketScanLimit: envInt('MARKET_SCAN_LIMIT', 250, { min: 1, max: 1000 }),
    rpcBatchSize: envInt('RPC_BATCH_SIZE', 50, { min: 1, max: 1000 }),
    rpcBatchConcurrency: envInt('RPC_BATCH_CONCURRENCY', 2, { min: 1, max: 32 }),
    cacheTtlMs: envInt('CACHE_TTL_MS', 15_000, { min: 0 }),
    cacheMaxEntries: envInt('CACHE_MAX_ENTRIES', 512, { min: 1, max: 100_000 }),
    corsAllowOrigin: envString('CORS_ALLOW_ORIGIN') ?? '*',
    trustedProxyCidrs: trustedProxyCidrsFromEnv(),
    httpBodyLimitBytes: envInt('HTTP_BODY_LIMIT_BYTES', 64 * 1024, { min: 1024, max: 1024 * 1024 }),
    rateLimitWindowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000, { min: 1 }),
    rateLimitMax: envInt('RATE_LIMIT_MAX', 120, { min: 1 }),
    rateLimitMaxKeys: envInt('RATE_LIMIT_MAX_KEYS', 20_000, { min: 1, max: 1_000_000 }),
    rateLimitGlobalWindowMs: envInt('RATE_LIMIT_GLOBAL_WINDOW_MS', 60_000, { min: 1 }),
    rateLimitGlobalMax: envInt('RATE_LIMIT_GLOBAL_MAX', 10_000, { min: 1 }),
    rpcRetryAttempts: envInt('RPC_RETRY_ATTEMPTS', 3, { min: 1 }),
    rpcRetryBaseDelayMs: envInt('RPC_RETRY_BASE_DELAY_MS', 500, { min: 0 }),
  }
  if (config.ssMint && !config.xorMint) throw new Error('XOR_MINT must be set for SS/XOR.')
  if (config.ssMint && !config.dlmmProgramId) throw new Error('DLMM_PROGRAM_ID must be set for SS/XOR.')
  const seen = new Set<string>()
  for (const value of Object.values(config)) {
    if (!(value instanceof PublicKey)) continue
    const id = value.toBase58()
    if (seen.has(id)) throw new Error('Solswap program IDs and mints must be distinct.')
    seen.add(id)
  }
  return config
}
