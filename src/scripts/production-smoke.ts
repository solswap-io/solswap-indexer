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
}

const DEFAULT_BASE_URL = 'https://si.soramitsu.io'
const BODY_PREVIEW_LIMIT = 300
const SOLSWAP_HEALTH_DEPLOYMENT_HINT =
  'Production health must expose ok=true, serviceId=si.soramitsu.io, ecosystem=solana, chainId=solana:mainnet, and network=mainnet. Deploy the current solswap-indexer image to si.soramitsu.io.'
const SOLSWAP_SERVICE_INFO_DEPLOYMENT_HINT =
  'Production service-info must expose schemaVersion=1, serviceId=si.soramitsu.io, ecosystem=solana, chainId=solana:mainnet, network=mainnet, publicBaseUrl=https://si.soramitsu.io, readOnly=true, and endpoints.openapi=/api/indexer/v1/openapi.json. Deploy the current solswap-indexer image to si.soramitsu.io.'
const SOLSWAP_OPENAPI_DEPLOYMENT_HINT =
  'Production OpenAPI must expose title Solswap Indexer API and required Solana wallet routes at /api/indexer/v1/openapi.json. Deploy the current solswap-indexer image to si.soramitsu.io.'

export function normalizeBaseUrl(value: string): URL {
  const url = new URL(value)
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url
}

function endpoint(baseUrl: URL, path: string): URL {
  const url = new URL(baseUrl.toString())
  url.pathname = `${baseUrl.pathname}${path}`.replace(/\/{2,}/g, '/')
  return url
}

function bodyPreview(value: string): string {
  const compact = value.replace(/\s+/g, ' ').trim()
  if (!compact) return '<empty body>'
  return compact.length > BODY_PREVIEW_LIMIT ? `${compact.slice(0, BODY_PREVIEW_LIMIT)}...` : compact
}

function deploymentHint(path: string): string {
  if (path === '/api/indexer/v1/service-info') {
    return 'Production routing must serve the Solswap v1 wallet API; deploy the current solswap-indexer image to si.soramitsu.io and expose /api/indexer/v1/service-info.'
  }
  if (path === '/api/indexer/v1/openapi.json') {
    return 'Production routing must serve the Solswap OpenAPI contract at /api/indexer/v1/openapi.json.'
  }
  return 'Production routing must serve the Solswap indexer contract at si.soramitsu.io.'
}

async function fetchJson(baseUrl: URL, path: string): Promise<unknown> {
  const response = await fetch(endpoint(baseUrl, path), {
    headers: { accept: 'application/json' },
  })
  const rawBody = await response.text()
  if (!response.ok) {
    throw new Error(`${path} returned HTTP ${response.status}. Body preview: ${bodyPreview(rawBody)}. ${deploymentHint(path)}`)
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (!/application\/json/i.test(contentType)) {
    throw new Error(`${path} did not return JSON. Content-Type: ${contentType || '<missing>'}. Body preview: ${bodyPreview(rawBody)}. ${deploymentHint(path)}`)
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
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function assertHealthField(value: unknown, expected: string, message: string) {
  if (value !== expected) {
    throw new Error(`${message}; received ${formatValue(value)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`)
  }
}

function assertServiceInfoField(value: unknown, expected: unknown, message: string) {
  if (value !== expected) {
    throw new Error(`${message}; received ${formatValue(value)}. ${SOLSWAP_SERVICE_INFO_DEPLOYMENT_HINT}`)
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

export async function runProductionSmoke(baseUrlInput = process.env.SOLSWAP_INDEXER_BASE_URL || DEFAULT_BASE_URL) {
  const baseUrl = normalizeBaseUrl(baseUrlInput)
  const health = await fetchJson(baseUrl, '/api/indexer/v1/health') as HealthInfo
  if ('lastMasterSeqno' in health) {
    throw new Error('SI production routing points at a TON indexer contract: health contains lastMasterSeqno. Route si.soramitsu.io to the Solswap indexer deployment.')
  }
  if (health.ok !== true) {
    throw new Error(`SI production routing does not expose the Solswap health contract: expected ok=true, received keys ${objectKeys(health)}. ${SOLSWAP_HEALTH_DEPLOYMENT_HINT}`)
  }
  assertHealthField(health.serviceId, 'si.soramitsu.io', 'health serviceId must be si.soramitsu.io')
  assertHealthField(health.ecosystem, 'solana', 'health ecosystem must be solana')
  assertHealthField(health.chainId, 'solana:mainnet', 'health chainId must be solana:mainnet')
  assertHealthField(health.network, 'mainnet', 'health network must be mainnet')

  const serviceInfo = await fetchJson(baseUrl, '/api/indexer/v1/service-info') as ServiceInfo
  assertServiceInfoField(serviceInfo.serviceId, 'si.soramitsu.io', 'service-info serviceId must be si.soramitsu.io')
  assertServiceInfoField(serviceInfo.schemaVersion, 1, 'service-info schemaVersion must be 1')
  assertServiceInfoField(serviceInfo.ecosystem, 'solana', 'service-info ecosystem must be solana')
  assertServiceInfoField(serviceInfo.chainId, 'solana:mainnet', 'service-info chainId must be solana:mainnet')
  assertServiceInfoField(serviceInfo.network, 'mainnet', 'service-info network must be mainnet')
  assertServiceInfoField(
    serviceInfo.publicBaseUrl,
    'https://si.soramitsu.io',
    'service-info publicBaseUrl must be https://si.soramitsu.io',
  )
  assertServiceInfoField(serviceInfo.readOnly, true, 'service-info readOnly must be true')
  assertServiceInfoField(
    serviceInfo.endpoints?.openapi,
    '/api/indexer/v1/openapi.json',
    'service-info openapi endpoint must be /api/indexer/v1/openapi.json',
  )

  const spec = await fetchJson(baseUrl, '/api/indexer/v1/openapi.json') as OpenApiSpec
  assertOpenApiTitle(spec.info?.title)
  assertOpenApiPath(spec, '/api/indexer/v1/service-info')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/balances')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/assets')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/state')
  assertOpenApiPath(spec, '/api/indexer/v1/accounts/{wallet}/txs')
  assertOpenApiPath(spec, '/api/indexer/v1/tokens/{mint}/metadata')
  assertOpenApiPath(spec, '/api/indexer/v1/tokens/metadata')

  process.stdout.write(`solswap production smoke ok: ${baseUrl.toString()}\n`)
}

if (require.main === module) {
  const baseUrlInput = process.argv[2] || process.env.SOLSWAP_INDEXER_BASE_URL || DEFAULT_BASE_URL
  runProductionSmoke(baseUrlInput).catch((error) => {
    console.error(`solswap production smoke failed for ${normalizeBaseUrl(baseUrlInput).toString()}`)
    console.error(error)
    process.exit(1)
  })
}
