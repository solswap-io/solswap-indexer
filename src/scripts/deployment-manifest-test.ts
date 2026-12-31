import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { nonProductionHost } from '../mainnetPolicy'
import { networks, PRODUCTION_ORIGIN } from '../solanaIdentity'

const DOCKERFILE = 'Dockerfile'
const DOCKERIGNORE = '.dockerignore'
const PRODUCTION_COMPOSE = 'docker-compose.production.yml'
const PRODUCTION_DOC = 'docs/si-production.md'
const RELEASE_CHECKLIST = 'docs/release-checklist.md'
const CI_WORKFLOW = '.github/workflows/ci.yml'
const EVIDENCE = 'scripts/production-deployment-evidence.json'
/** Everything that tells an operator where production is, or checks it. */
const ORIGIN_FILES = [
  EVIDENCE, 'scripts/audit-deployment-evidence.sh', 'scripts/generate-deployment-evidence-template.sh',
  'README.md', PRODUCTION_DOC, RELEASE_CHECKLIST, 'docs/production-cutover.md', 'docs/production-hosting.md',
  'ops/nginx-indexer.conf',
]
const DOCKERFILE_FRONTEND = 'docker/dockerfile:1@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89'
const NODE_22_IMAGE = 'node:22-bookworm-slim@sha256:53ada149d435c38b14476cb57e4a7da73c15595aba79bd6971b547ceb6d018bf'

const requiredEnv: Array<[string, string]> = [
  ['NODE_ENV', 'production'],
  ['HOST', '0.0.0.0'],
  ['PORT', '8788'],
  ['SOLANA_RPC_ENDPOINT', 'https://api.mainnet-beta.solana.com'],
  ['CORS_ALLOW_ORIGIN', '*'],
  ['HTTP_BODY_LIMIT_BYTES', '65536'],
  ['RATE_LIMIT_WINDOW_MS', '60000'],
  ['RATE_LIMIT_MAX', '120'],
  ['RATE_LIMIT_MAX_KEYS', '20000'],
  ['RATE_LIMIT_GLOBAL_WINDOW_MS', '60000'],
  ['RATE_LIMIT_GLOBAL_MAX', '10000'],
  ['RPC_RETRY_ATTEMPTS', '3'],
  ['RPC_RETRY_BASE_DELAY_MS', '500'],
  // Otherwise every start of `npm start` asks the npm registry for a newer version.
  ['NPM_CONFIG_UPDATE_NOTIFIER', 'false'],
  ['LOG_LEVEL', 'info'],
]

/** Settings that the operator chooses, which the container only sees when Compose names them. */
const operatorSettings = [
  'PUBLIC_BASE_URL',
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
]

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const readText = (root: string, relativePath: string) => readFileSync(join(root, relativePath), 'utf8')

export function validateDeploymentManifest(root = process.cwd()) {
  const dockerfile = readText(root, DOCKERFILE)
  const dockerignore = readText(root, DOCKERIGNORE)
  const productionCompose = readText(root, PRODUCTION_COMPOSE)
  const productionDoc = readText(root, PRODUCTION_DOC)
  const releaseChecklist = readText(root, RELEASE_CHECKLIST)
  const ciWorkflow = readText(root, CI_WORKFLOW)

  assert.match(
    dockerfile,
    new RegExp(`^# syntax=${escapeRegex(DOCKERFILE_FRONTEND)}$`, 'm'),
    'Dockerfile must pin the Dockerfile frontend by digest.',
  )
  assert.match(
    dockerfile,
    new RegExp(`^FROM ${escapeRegex(NODE_22_IMAGE)} AS deps$`, 'm'),
    'Dockerfile must pin the Node 22 dependency image by digest.',
  )
  assert.match(
    dockerfile,
    new RegExp(`^FROM ${escapeRegex(NODE_22_IMAGE)} AS runtime$`, 'm'),
    'Dockerfile must pin the Node 22 runtime image by digest.',
  )
  assert.match(dockerfile, /FROM\s+node:22[^\n]*\s+AS\s+deps/i, 'Dockerfile must pin a Node 22 dependency stage.')
  assert.match(dockerfile, /FROM\s+deps\s+AS\s+build/i, 'Dockerfile must build from the dependency stage.')
  assert.match(dockerfile, /FROM\s+node:22[^\n]*\s+AS\s+runtime/i, 'Dockerfile must use a slim Node 22 runtime stage.')
  assert.match(dockerfile, /\bRUN\s+npm\s+ci\s+--ignore-scripts\b/i, 'Dockerfile must install immutable dependencies without lifecycle scripts.')
  assert.doesNotMatch(
    dockerfile,
    /\|\|\s*npm\s+(?:install|i|ci)\b/i,
    'Dockerfile must not fall back to a mutable dependency install.',
  )
  assert.match(dockerfile, /\bRUN\s+npm\s+run\s+build\b/i, 'Dockerfile must compile TypeScript during image build.')
  assert.match(dockerfile, /\bRUN\s+npm\s+prune\s+--omit=dev\s+--ignore-scripts\b/i, 'Dockerfile must prune dev dependencies without lifecycle scripts.')
  assert.match(dockerfile, /\bUSER\s+node\b/i, 'Dockerfile must run as the bundled non-root node user.')
  assert.match(dockerfile, /\bEXPOSE\s+8788\b/, 'Dockerfile must expose port 8788.')
  assert.match(dockerfile, /HEALTHCHECK[\s\S]+\/api\/indexer\/v1\/health/i, 'Dockerfile must healthcheck the v1 health route.')
  for (const marker of [
    'body.ok!==true',
    "body.serviceId!=='si.soramitsu.io'",
    "body.ecosystem!=='solana'",
    "body.chainId!=='solana:mainnet'",
    "body.network!=='mainnet'",
    "body.genesisHash!=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'",
    '!Number.isSafeInteger(body.latestSlot)',
    'body.latestSlot<=0',
    '!Number.isSafeInteger(body.syncedAt)',
    'age < -30',
    'age > 120',
  ]) {
    assert.ok(dockerfile.includes(marker), `Dockerfile healthcheck must validate strict SI identity marker: ${marker}`)
  }
  assert.match(dockerfile, /CMD\s+\[\s*"npm"\s*,\s*"start"\s*\]/, 'Dockerfile must start with npm start.')
  assert.doesNotMatch(dockerfile, /TON_NETWORK|TON_DATASOURCE|LITESERVER_POOL/i, 'Solswap Dockerfile must not use TON runtime variables.')

  for (const [pattern, message] of [
    [/image:\s*"\$\{SOLSWAP_INDEXER_IMAGE_REPOSITORY:\?[^\n]*@sha256:\$\{SOLSWAP_INDEXER_IMAGE_DIGEST:\?/, 'Production Compose must require an immutable Solswap image reference.'],
    [/"127\.0\.0\.1:8788:8788"/, 'Production Compose must publish Solswap only on host loopback.'],
    [/read_only:\s*true/, 'Production Compose must use a read-only root filesystem.'],
    [/cap_drop:\s*\n\s*- ALL/, 'Production Compose must drop all Linux capabilities.'],
    [/no-new-privileges:true/, 'Production Compose must prevent privilege escalation.'],
    [/pids_limit:\s*128/, 'Production Compose must bound process IDs.'],
    [/^ {4}mem_limit: 512m\n {4}memswap_limit: 512m$/m, 'Production Compose must bound memory on a shared host.'],
    [/^ {4}cpus: 1\.0$/m, 'Production Compose must bound CPU on a shared host.'],
    [/max-size: 10m\n\s*max-file: "5"/, 'Production Compose must bound the container log.'],
    [/^ {8}- subnet: 172\.31\.88\.0\/29\n {10}gateway: 172\.31\.88\.1$/m, 'Production Compose must fix the address of the trusted proxy.'],
    [/\/tmp:rw,noexec,nosuid,nodev,size=16m/, 'Production Compose must use a bounded no-exec tmpfs.'],
    [/SOLANA_RPC_ENDPOINT:\s*"\$\{SOLSWAP_SOLANA_RPC_ENDPOINT:\?/, 'Production Compose must require external mainnet RPC configuration.'],
    [/TRUSTED_PROXY_CIDRS:\s*"\$\{SOLSWAP_TRUSTED_PROXY_CIDRS:\?/, 'Production Compose must require explicit trusted proxy CIDRs.'],
    [/RATE_LIMIT_GLOBAL_MAX:\s*"10000"/, 'Production Compose must configure the global rate bucket.'],
  ] as Array<[RegExp, string]>) {
    assert.match(productionCompose, pattern, message)
  }

  for (const key of operatorSettings) {
    assert.match(productionCompose, new RegExp(`^ {6}${key}:$`, 'm'), `Production Compose must pass ${key} to the container.`)
  }

  for (const [key, value] of requiredEnv) {
    assert.match(
      dockerfile,
      new RegExp(`${key}\\s*=\\s*"?${escapeRegex(value)}"?`),
      `Dockerfile must set ${key}=${value}.`,
    )
  }

  const ignored = new Set(
    dockerignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#')),
  )
  for (const pattern of ['.git', 'node_modules', 'dist', 'coverage', '.env', '.env.*']) {
    assert.ok(ignored.has(pattern), `.dockerignore must exclude ${pattern}.`)
  }

  for (const requiredText of [
    'docker build',
    'docker run',
    'docker-compose.production.yml',
    'SOLANA_RPC_ENDPOINT=https://api.mainnet-beta.solana.com',
    'si.soramitsu.io',
    '/api/indexer/v1/service-info',
    `SOLSWAP_INDEXER_BASE_URL=${PRODUCTION_ORIGIN} npm run smoke:production`,
  ]) {
    assert.match(productionDoc, new RegExp(escapeRegex(requiredText)), `Production docs must mention ${requiredText}.`)
  }

  assert.match(
    releaseChecklist,
    /docker build -t solswap-indexer:release \./,
    'Release checklist must require a production Docker image build.',
  )
  assert.match(
    releaseChecklist,
    /Docker\s+image\s+build/i,
    'Release checklist must include the Docker image build in required CI evidence.',
  )
  assert.match(
    ciWorkflow,
    /docker build -t solswap-indexer:ci \./,
    'CI must build the production Docker image.',
  )
  assert.match(
    ciWorkflow,
    /Development-only dependency leaked into runtime image/,
    'CI must reject development dependencies in the production image.',
  )
}

const writeFixture = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), 'solswap-indexer-deploy-'))
  for (const [relativePath, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, relativePath)), { recursive: true })
    writeFileSync(join(root, relativePath), content)
  }
  return root
}

const assertRejectsFixture = (files: Record<string, string>, expected: RegExp) => {
  const root = writeFixture(files)
  try {
    assert.throws(() => validateDeploymentManifest(root), expected)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * The evidence once named a host that the release policy refuses, so no evidence could
 * ever have matched a release. Every file must name the one origin the policy accepts.
 */
function validateProductionOrigin() {
  const { protocol, hostname, origin } = new URL(PRODUCTION_ORIGIN)
  assert.equal(origin, PRODUCTION_ORIGIN)
  assert.equal(protocol, 'https:')
  assert.equal(nonProductionHost(new URL(PRODUCTION_ORIGIN)), false, 'The release policy must accept the production origin.')
  assert.equal(networks.mainnet.publicBaseUrl, PRODUCTION_ORIGIN)
  const evidence = JSON.parse(readText(process.cwd(), EVIDENCE)) as Record<string, unknown>
  assert.equal(evidence.baseUrl, PRODUCTION_ORIGIN)
  assert.equal(evidence.smokeCommand, `SOLSWAP_INDEXER_BASE_URL=${PRODUCTION_ORIGIN} npm run smoke:production`)
  for (const file of ORIGIN_FILES) {
    const text = readText(process.cwd(), file)
    assert.ok(text.includes(hostname), `${file} must name ${hostname}.`)
    assert.doesNotMatch(text, /SOLSWAP_INDEXER_BASE_URL=https:\/\/(?!indexer\.solswap\.io)/, `${file} must not check another host.`)
  }
}

const main = () => {
  validateDeploymentManifest()
  validateProductionOrigin()

  const actualFiles = {
    [DOCKERFILE]: readText(process.cwd(), DOCKERFILE),
    [DOCKERIGNORE]: readText(process.cwd(), DOCKERIGNORE),
    [PRODUCTION_COMPOSE]: readText(process.cwd(), PRODUCTION_COMPOSE),
    [PRODUCTION_DOC]: readText(process.cwd(), PRODUCTION_DOC),
    [RELEASE_CHECKLIST]: readText(process.cwd(), RELEASE_CHECKLIST),
    [CI_WORKFLOW]: readText(process.cwd(), CI_WORKFLOW),
  }

  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace(`@sha256:87999aa3d42bdc6bea60565083ee17e86d1f3339802f543c0d03998580f9cb89`, ''),
    },
    /Dockerfile must pin the Dockerfile frontend by digest/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replaceAll(`@sha256:53ada149d435c38b14476cb57e4a7da73c15595aba79bd6971b547ceb6d018bf`, ''),
    },
    /Dockerfile must pin the Node 22 dependency image by digest/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replaceAll('node:22-bookworm-slim', 'node:20-bookworm-slim'),
    },
    /Dockerfile must pin the Node 22 dependency image by digest/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace(
        `FROM ${NODE_22_IMAGE} AS runtime`,
        'FROM node:20-bookworm-slim AS runtime',
      ),
    },
    /Dockerfile must pin the Node 22 runtime image by digest/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace('npm ci --ignore-scripts', 'npm install'),
    },
    /Dockerfile must install immutable dependencies without lifecycle scripts/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace(
        'npm ci --ignore-scripts',
        'npm ci --ignore-scripts || npm install',
      ),
    },
    /Dockerfile must not fall back to a mutable dependency install/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace(
        'npm prune --omit=dev --ignore-scripts',
        'npm prune --omit=dev',
      ),
    },
    /Dockerfile must prune dev dependencies without lifecycle scripts/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace('USER node', 'USER root'),
    },
    /Dockerfile must run as the bundled non-root node user/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('127.0.0.1:8788:8788', '0.0.0.0:8788:8788'),
    },
    /must publish Solswap only on host loopback/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('read_only: true', 'read_only: false'),
    },
    /must use a read-only root filesystem/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('      - ALL\n', ''),
    },
    /must drop all Linux capabilities/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('      - no-new-privileges:true\n', ''),
    },
    /must prevent privilege escalation/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('    pids_limit: 128\n', ''),
    },
    /must bound process IDs/,
  )
  for (const [line, message] of [
    ['    mem_limit: 512m\n', /must bound memory on a shared host/],
    ['    cpus: 1.0\n', /must bound CPU on a shared host/],
    ['        max-size: 10m\n', /must bound the container log/],
    ['          gateway: 172.31.88.1\n', /must fix the address of the trusted proxy/],
  ] as const) {
    assertRejectsFixture({
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace(line, ''),
    }, message)
  }
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('${SOLSWAP_TRUSTED_PROXY_CIDRS:?', '${SOLSWAP_TRUSTED_PROXY_CIDRS-'),
    },
    /must require explicit trusted proxy CIDRs/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('${SOLSWAP_INDEXER_IMAGE_DIGEST:?', '${SOLSWAP_INDEXER_IMAGE_DIGEST-'),
    },
    /must require an immutable Solswap image reference/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('${SOLSWAP_SOLANA_RPC_ENDPOINT:?', '${SOLSWAP_SOLANA_RPC_ENDPOINT-'),
    },
    /must require external mainnet RPC configuration/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('      - /tmp:rw,noexec,nosuid,nodev,size=16m\n', ''),
    },
    /must use a bounded no-exec tmpfs/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('      RATE_LIMIT_GLOBAL_MAX: "10000"\n', ''),
    },
    /must configure the global rate bucket/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_COMPOSE]: actualFiles[PRODUCTION_COMPOSE].replace('      PERPS_PROGRAM_ID:\n', ''),
    },
    /must pass PERPS_PROGRAM_ID to the container/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace('EXPOSE 8788', 'EXPOSE 8787'),
    },
    /Dockerfile must expose port 8788/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace(
        'SOLANA_RPC_ENDPOINT=https://api.mainnet-beta.solana.com',
        'SOLANA_RPC_ENDPOINT=https://example.invalid',
      ),
    },
    /Dockerfile must set SOLANA_RPC_ENDPOINT=https:\/\/api\.mainnet-beta\.solana\.com/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: `${actualFiles[DOCKERFILE]}\nENV TON_NETWORK=mainnet\n`,
    },
    /Solswap Dockerfile must not use TON runtime variables/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace(/^HEALTHCHECK .*$/m, ''),
    },
    /Dockerfile must healthcheck/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace("body.serviceId!=='si.soramitsu.io'", 'false'),
    },
    /Dockerfile healthcheck must validate strict SI identity marker/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace('age > 120', 'false'),
    },
    /Dockerfile healthcheck must validate strict SI identity marker/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERFILE]: actualFiles[DOCKERFILE].replace(
        "body.genesisHash!=='5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'",
        'false',
      ),
    },
    /Dockerfile healthcheck must validate strict SI identity marker/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [DOCKERIGNORE]: actualFiles[DOCKERIGNORE].replace(/^node_modules\n/m, ''),
    },
    /\.dockerignore must exclude node_modules/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [PRODUCTION_DOC]: actualFiles[PRODUCTION_DOC].replace(
        `SOLSWAP_INDEXER_BASE_URL=${PRODUCTION_ORIGIN} npm run smoke:production`,
        'npm run smoke:production',
      ),
    },
    /Production docs must mention SOLSWAP_INDEXER_BASE_URL=https:\/\/indexer\.solswap\.io npm run smoke:production/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [RELEASE_CHECKLIST]: actualFiles[RELEASE_CHECKLIST].replace(
        'docker build -t solswap-indexer:release .',
        'npm run build',
      ),
    },
    /Release checklist must require a production Docker image build/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [CI_WORKFLOW]: actualFiles[CI_WORKFLOW].replace('docker build -t solswap-indexer:ci .', 'npm run build'),
    },
    /CI must build the production Docker image/,
  )
  assertRejectsFixture(
    {
      ...actualFiles,
      [CI_WORKFLOW]: actualFiles[CI_WORKFLOW].replace(
        'Development-only dependency leaked into runtime image',
        'runtime dependency surface accepted',
      ),
    },
    /CI must reject development dependencies in the production image/,
  )

  process.stdout.write('solswap deployment manifest tests passed\n')
}

main()
