import { PRODUCTION_ORIGIN, PUBLIC_ORIGINS, SOLANA_MAINNET_GENESIS_HASH } from '../solanaIdentity'

type OpenApiSpec = {
  info?: {
    title?: string
  }
  paths?: Record<string, unknown>
}

type ServiceInfo = {
  schemaVersion?: unknown
  serviceId?: unknown
  ecosystem?: unknown
  chainId?: unknown
  network?: unknown
  publicBaseUrl?: unknown
  readOnly?: unknown
  endpoints?: {
    openapi?: unknown
  }
}

type HealthInfo = {
  ok?: unknown
  serviceId?: unknown
  ecosystem?: unknown
  chainId?: unknown
  network?: unknown
  lastMasterSeqno?: unknown
  genesisHash?: unknown
  latestSlot?: unknown
  syncedAt?: unknown
  capabilities?: unknown
}

type FetchLike = (input: URL, init?: RequestInit) => Promise<Response>

export type ProductionSmokeOptions = {
  fetchImpl?: FetchLike
  timeoutMs?: number
  maxResponseBytes?: number
  maxHealthAgeSec?: number
}

const DEFAULT_BASE_URL = PRODUCTION_ORIGIN
const PRODUCTION_HOST = new URL(PRODUCTION_ORIGIN).hostname
const BODY_PREVIEW_LIMIT = 300
const DIAGNOSTIC_LIMIT = 300
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 60_000
const DEFAULT_MAX_RESPONSE_BYTES = 1_048_576
const MAX_RESPONSE_BYTES = 5_242_880
const DEFAULT_MAX_HEALTH_AGE_SEC = 120
const MAX_HEALTH_AGE_SEC = 3_600
const FUTURE_TIMESTAMP_TOLERANCE_SEC = 30
const JSON_CONTENT_TYPE = /^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;\s*[a-z0-9!#$%&'*+.^_`|~-]+\s*=\s*(?:[a-z0-9!#$%&'*+.^_`|~-]+|"[^"\r\n]*"))*\s*$/i
const SOLSWAP_HEALTH_DEPLOYMENT_HINT =
  `Production health must expose ok=true, serviceId=si.soramitsu.io, ecosystem=solana, chainId=solana:mainnet, network=mainnet, genesisHash=${SOLANA_MAINNET_GENESIS_HASH}, a positive latestSlot, a fresh syncedAt from live RPC, and the capabilities object. Deploy the current solswap-indexer image to ${PRODUCTION_HOST}.`
const serviceInfoDeploymentHint = (publicBaseUrl: string) =>
  `Production service-info must expose schemaVersion=1, serviceId=si.soramitsu.io, ecosystem=solana, chainId=solana:mainnet, network=mainnet, publicBaseUrl=${publicBaseUrl}, readOnly=true, and endpoints.openapi=/api/indexer/v1/openapi.json. Deploy the current solswap-indexer image to ${new URL(publicBaseUrl).hostname}.`
const SOLSWAP_OPENAPI_DEPLOYMENT_HINT =
  `Production OpenAPI must expose title Solswap Indexer API and required Solana wallet and Solswap web app routes at /api/indexer/v1/openapi.json. Deploy the current solswap-indexer image to ${PRODUCTION_HOST}.`

export function normalizeBaseUrl(value: string): URL {
  const url = new URL(value)
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Solswap production smoke URL must use http or https')
  }
  if (url.username || url.password) {
    throw new Error('Solswap production smoke URL must not contain credentials')
  }
  if (url.search || url.hash) {
    throw new Error('Solswap production smoke URL must not contain query strings or fragments')
  }
  const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase())
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
    throw new Error('Solswap production smoke URL must use HTTPS outside localhost smoke tests')
  }
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url
}

function baseUrlForFailureLog(value: string): string {
  try {
    return normalizeBaseUrl(value).toString()
  } catch {
    try {
      const url = new URL(value)
      url.username = ''
      url.password = ''
      url.search = ''
      url.hash = ''
      return url.toString()
    } catch {
      return '<invalid URL>'
    }
  }
}

function endpoint(baseUrl: URL, path: string): URL {
  const url = new URL(baseUrl.toString())
  url.pathname = `${baseUrl.pathname}${path}`.replace(/\/{2,}/g, '/')
  return url
}

function redactSensitiveText(value: string): string {
  return value
    .replace(/("(?:api[-_]?key|token|password|secret|authorization|cookie|session|credential|private[-_]?key)"\s*:\s*")([^"]*)(")/gi, '$1[REDACTED]$3')
    .replace(/((?:api[-_]?key|token|password|secret|authorization|cookie|session|credential|private[-_]?key)\s*[:=]\s*)([^\s,;&}]+)/gi, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/([?&](?:api[-_]?key|token|password|secret|authorization|session|credential)=)[^&#\s]*/gi, '$1[REDACTED]')
    .replace(/\/\/[^/@\s]+@/g, '//[REDACTED]@')
}

function bodyPreview(value: string): string {
  const compact = redactSensitiveText(value).replace(/\s+/g, ' ').trim()
  if (!compact) return '<empty body>'
  return compact.length > BODY_PREVIEW_LIMIT ? `${compact.slice(0, BODY_PREVIEW_LIMIT)}...` : compact
}

function diagnosticPreview(value: unknown): string {
  const compact = redactSensitiveText(String(value ?? ''))
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!compact) return '<empty>'
  return compact.length > DIAGNOSTIC_LIMIT ? `${compact.slice(0, DIAGNOSTIC_LIMIT)}...` : compact
}

class RequestTimeoutError extends Error {}
class ResponseTooLargeError extends Error {}
class RedirectRejectedError extends Error {
  constructor(readonly status: number) {
    super(`redirect response HTTP ${status}`)
  }
}

function boundedInteger(value: unknown, name: string, fallback: number, max: number): number {
  if (value === undefined) return fallback
  const candidate = typeof value === 'string' ? value : String(value)
  if (!/^[1-9][0-9]*$/.test(candidate)) {
    throw new Error(`${name} must be an integer between 1 and ${max}`)
  }
  const parsed = Number(candidate)
  if (!Number.isSafeInteger(parsed) || parsed > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`)
  }
  return parsed
}

async function withinDeadline<T>(
  operation: () => Promise<T>,
  controller: AbortController,
  timeoutMs: number,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new RequestTimeoutError(`timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  try {
    return await Promise.race([operation(), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readBoundedBody(response: Response, maxResponseBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length')
  if (contentLength && /^(?:0|[1-9][0-9]*)$/.test(contentLength)) {
    const declared = Number(contentLength)
    if (Number.isSafeInteger(declared) && declared > maxResponseBytes) {
      throw new ResponseTooLargeError(`declared ${declared} bytes`)
    }
  }

  if (!response.body?.getReader) {
    const text = await response.text()
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > maxResponseBytes) throw new ResponseTooLargeError(`received more than ${maxResponseBytes} bytes`)
    return text
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxResponseBytes) {
        void reader.cancel().catch(() => undefined)
        throw new ResponseTooLargeError(`received more than ${maxResponseBytes} bytes`)
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    reader.releaseLock()
  }
}

function isJsonContentType(value: string): boolean {
  return JSON_CONTENT_TYPE.test(value.trim())
}

function formatFailureCause(cause: unknown, depth = 0): string {
  if (depth >= 3) return '<nested cause omitted>'
  if (cause instanceof Error) {
    const details = [diagnosticPreview(cause.message || cause.name)]
    const metadata = cause as unknown as Record<string, unknown>
    for (const key of ['code', 'errno', 'syscall', 'hostname', 'address', 'port']) {
      const value = metadata[key]
      if (value !== undefined) details.push(`${key}=${diagnosticPreview(value)}`)
    }
    if ('cause' in cause && cause.cause !== undefined) {
      details.push(`cause=${formatFailureCause(cause.cause, depth + 1)}`)
    }
    return diagnosticPreview(details.join('; '))
  }

  if (typeof cause === 'string') return diagnosticPreview(cause)
  try {
    return diagnosticPreview(JSON.stringify(cause))
  } catch {
    return diagnosticPreview(cause)
  }
}

function requestFailureReason(error: unknown): string {
  if (error instanceof Error) {
    const cause = 'cause' in error && error.cause !== undefined
      ? `; cause: ${formatFailureCause(error.cause)}`
      : ''
    return diagnosticPreview(`${error.message}${cause}`)
  }
  return diagnosticPreview(error)
}

function deploymentHint(path: string): string {
  if (path === '/api/indexer/v1/service-info') {
    return `Production routing must serve the Solswap v1 wallet API; deploy the current solswap-indexer image to ${PRODUCTION_HOST} and expose /api/indexer/v1/service-info.`
  }
  if (path === '/api/indexer/v1/openapi.json') {
    return 'Production routing must serve the Solswap OpenAPI contract at /api/indexer/v1/openapi.json.'
  }
  return `Production routing must serve the Solswap indexer contract at ${PRODUCTION_HOST}.`
}

async function fetchJson(
  baseUrl: URL,
  path: string,
  { fetchImpl, timeoutMs, maxResponseBytes }: Required<Pick<ProductionSmokeOptions, 'fetchImpl' | 'timeoutMs' | 'maxResponseBytes'>>,
): Promise<unknown> {
  const requestUrl = endpoint(baseUrl, path)
  const controller = new AbortController()
  let response: Response
  let rawBody: string
  try {
    ;({ response, rawBody } = await withinDeadline(async () => {
      const received = await fetchImpl(requestUrl, {
        headers: { accept: 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
      })
      if (received.status >= 300 && received.status < 400) {
        throw new RedirectRejectedError(received.status)
      }
      return { response: received, rawBody: await readBoundedBody(received, maxResponseBytes) }
    }, controller, timeoutMs))
  } catch (error) {
    if (error instanceof RedirectRejectedError) {
      throw new Error(`${path} refused redirect HTTP ${error.status}; production smoke redirects are forbidden. ${deploymentHint(path)}`)
    }
    if (error instanceof ResponseTooLargeError) {
      throw new Error(`${path} response exceeded the ${maxResponseBytes}-byte limit. ${deploymentHint(path)}`)
    }
    throw new Error(`${path} request to ${requestUrl.toString()} failed: ${requestFailureReason(error)}. ${deploymentHint(path)}`)
  }
  if (!response.ok) {
    throw new Error(`${path} returned HTTP ${response.status}. Body preview: ${bodyPreview(rawBody)}. ${deploymentHint(path)}`)
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (!isJsonContentType(contentType)) {
    throw new Error(`${path} did not return JSON. Content-Type: ${contentType ? diagnosticPreview(contentType) : '<missing>'}. Body preview: ${bodyPreview(rawBody)}. ${deploymentHint(path)}`)
  }

  try {
    return JSON.parse(rawBody)
  } catch {
    throw new Error(`${path} returned invalid JSON. Body preview: ${bodyPreview(rawBody)}. ${deploymentHint(path)}`)
  }
}

function objectKeys(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '<non-object>'
  return Object.keys(value as Record<string, unknown>).sort().join(',') || '<empty object>'
}

function formatValue(value: unknown): string {
  if (value === undefined) return '<missing>'
  if (typeof value === 'string') return diagnosticPreview(value)
  return diagnosticPreview(JSON.stringify(value))
}

function assertHealthField(value: unknown, expected: string, message: string) {
  if (value !== expected) {
    throw new Error(`${message}; received ${formatValue(value)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`)
  }
}

function assertServiceInfoField(value: unknown, expected: unknown, message: string, publicBaseUrl: string) {
  if (value !== expected) {
    throw new Error(`${message}; received ${formatValue(value)}. ${serviceInfoDeploymentHint(publicBaseUrl)}`)
  }
}

function assertOpenApiTitle(value: unknown) {
  if (value !== 'Solswap Indexer API') {
    throw new Error(`OpenAPI title must be Solswap Indexer API; received ${formatValue(value)}. ${SOLSWAP_OPENAPI_DEPLOYMENT_HINT}`)
  }
}

function assertOpenApiPath(spec: OpenApiSpec, path: string) {
  if (!spec.paths?.[path]) {
    throw new Error(`OpenAPI is missing ${path}. ${SOLSWAP_OPENAPI_DEPLOYMENT_HINT}`)
  }
}

export async function fetchSpotHealth(origin: string, fetchImpl: FetchLike = globalThis.fetch) {
  try {
    return await fetchJson(new URL(origin), '/api/indexer/v1/health', {
      fetchImpl, timeoutMs: DEFAULT_TIMEOUT_MS, maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    }) as HealthInfo
  } catch {
    // Avoid echoing a provider response body or suggesting an SI routing change.
    throw new Error('Unable to read bounded JSON health from the release indexer')
  }
}

export async function fetchSpotPage(origin: string, path: string, marketKey?: string,
                                    fetchImpl: FetchLike = globalThis.fetch) {
  try {
    const base = new URL(origin)
    if (marketKey) base.searchParams.set('marketKey', marketKey)
    return await fetchJson(base, path, {
      fetchImpl, timeoutMs: DEFAULT_TIMEOUT_MS, maxResponseBytes: DEFAULT_MAX_RESPONSE_BYTES,
    })
  } catch {
    throw new Error('Unable to read bounded finalized spot history from the release indexer')
  }
}

export async function runProductionSmoke(
  baseUrlInput = process.env.SOLSWAP_INDEXER_BASE_URL || DEFAULT_BASE_URL,
  options: ProductionSmokeOptions = {},
) {
  const baseUrl = normalizeBaseUrl(baseUrlInput)
  const requestOptions = {
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    timeoutMs: boundedInteger(
      options.timeoutMs ?? process.env.SOLSWAP_INDEXER_SMOKE_TIMEOUT_MS,
      'SOLSWAP_INDEXER_SMOKE_TIMEOUT_MS',
      DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
    maxResponseBytes: boundedInteger(
      options.maxResponseBytes ?? process.env.SOLSWAP_INDEXER_SMOKE_MAX_RESPONSE_BYTES,
      'SOLSWAP_INDEXER_SMOKE_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      MAX_RESPONSE_BYTES,
    ),
  }
  const maxHealthAgeSec = boundedInteger(
    options.maxHealthAgeSec ?? process.env.SOLSWAP_INDEXER_SMOKE_MAX_HEALTH_AGE_SEC,
    'SOLSWAP_INDEXER_SMOKE_MAX_HEALTH_AGE_SEC',
    DEFAULT_MAX_HEALTH_AGE_SEC,
    MAX_HEALTH_AGE_SEC,
  )
  const health = await fetchJson(baseUrl, '/api/indexer/v1/health', requestOptions) as HealthInfo
  if ('lastMasterSeqno' in health) {
    throw new Error(`Production routing points at a TON indexer contract: health contains lastMasterSeqno. Route ${PRODUCTION_HOST} to the Solswap indexer deployment.`)
  }
  if (health.ok !== true) {
    throw new Error(`Production routing does not expose the Solswap health contract: expected ok=true, received keys ${objectKeys(health)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`)
  }
  assertHealthField(health.serviceId, 'si.soramitsu.io', 'health serviceId must be si.soramitsu.io')
  assertHealthField(health.ecosystem, 'solana', 'health ecosystem must be solana')
  assertHealthField(health.chainId, 'solana:mainnet', 'health chainId must be solana:mainnet')
  assertHealthField(health.network, 'mainnet', 'health network must be mainnet')
  assertHealthField(
    health.genesisHash,
    SOLANA_MAINNET_GENESIS_HASH,
    `health genesisHash must be ${SOLANA_MAINNET_GENESIS_HASH}`,
  )
  if (!Number.isSafeInteger(health.latestSlot) || Number(health.latestSlot) <= 0) {
    throw new Error(`health latestSlot must be a positive safe integer; received ${formatValue(health.latestSlot)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`)
  }
  if (!Number.isSafeInteger(health.syncedAt)) {
    throw new Error(`health syncedAt must be a safe integer; received ${formatValue(health.syncedAt)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`)
  }
  const healthAgeSec = Math.floor(Date.now() / 1000) - Number(health.syncedAt)
  if (healthAgeSec < -FUTURE_TIMESTAMP_TOLERANCE_SEC || healthAgeSec > maxHealthAgeSec) {
    throw new Error(
      `health syncedAt must be within ${maxHealthAgeSec} seconds of the smoke clock; received ${formatValue(health.syncedAt)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`,
    )
  }

  if ('rpcEndpoint' in health) throw new Error('Public health must not expose the RPC provider URL')
  if (!health.capabilities || typeof health.capabilities !== 'object' || Array.isArray(health.capabilities)) {
    throw new Error(`health capabilities must be an object; received ${formatValue(health.capabilities)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`)
  }

  // A reviewed address must report itself. Anything else, such as a local test, reports the production address.
  const publicBaseUrl = PUBLIC_ORIGINS.includes(baseUrl.origin) ? baseUrl.origin : PRODUCTION_ORIGIN
  const serviceInfo = await fetchJson(baseUrl, '/api/indexer/v1/service-info', requestOptions) as ServiceInfo
  for (const [name, value, expected] of [
    ['serviceId', serviceInfo.serviceId, 'si.soramitsu.io'],
    ['schemaVersion', serviceInfo.schemaVersion, 1],
    ['ecosystem', serviceInfo.ecosystem, 'solana'],
    ['chainId', serviceInfo.chainId, 'solana:mainnet'],
    ['network', serviceInfo.network, 'mainnet'],
    ['publicBaseUrl', serviceInfo.publicBaseUrl, publicBaseUrl],
    ['readOnly', serviceInfo.readOnly, true],
    ['openapi endpoint', serviceInfo.endpoints?.openapi, '/api/indexer/v1/openapi.json'],
  ] as const) assertServiceInfoField(value, expected, `service-info ${name} must be ${expected}`, publicBaseUrl)

  const spec = await fetchJson(baseUrl, '/api/indexer/v1/openapi.json', requestOptions) as OpenApiSpec
  assertOpenApiTitle(spec.info?.title)
  assertOpenApiPath(spec, '/api/indexer/v1/service-info')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/balances')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/assets')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/state')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/txs')
  assertOpenApiPath(spec, '/api/indexer/v1/tokens/{mint}/metadata')
  assertOpenApiPath(spec, '/api/indexer/v1/tokens/metadata')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/swaps')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/spot-positions')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/pending-intents')
  assertOpenApiPath(spec, '/api/indexer/v1/markets/{marketAddress}/candles')
  assertOpenApiPath(spec, '/api/indexer/v1/markets/{marketAddress}/overview')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/portfolio')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/primitives')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/primitives/history')
  assertOpenApiPath(spec, '/api/indexer/v1/primitives/markets')
  assertOpenApiPath(spec, '/api/indexer/v1/primitives/markets/{marketAddress}/overview')
  assertOpenApiPath(spec, '/api/indexer/v1/primitives/markets/{marketAddress}/history')

  process.stdout.write(`solswap production smoke ok: ${baseUrl.toString()}\n`)
}

if (require.main === module) {
  const baseUrlInput = process.argv[2] || process.env.SOLSWAP_INDEXER_BASE_URL || DEFAULT_BASE_URL
  runProductionSmoke(baseUrlInput).catch((error) => {
    console.error(`solswap production smoke failed for ${baseUrlForFailureLog(baseUrlInput)}`)
    console.error(error)
    process.exit(1)
  })
}
