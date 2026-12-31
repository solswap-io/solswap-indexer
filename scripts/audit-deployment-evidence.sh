#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="${DEPLOYMENT_EVIDENCE_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
EVIDENCE_FILE="$ROOT_DIR/scripts/production-deployment-evidence.json"
REQUIRE_READY=false

usage() {
  cat <<'USAGE'
Usage: scripts/audit-deployment-evidence.sh [--evidence <path>] [--require-ready]

Validates production deployment evidence. The default audit allows the current
blocked state, but rejects any ready/release-enabled claim unless the deployment
manifest records a Docker image digest, successful live production smoke, and
the current release commit. Set DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT to validate
evidence for a specific release commit instead of the local repository HEAD.
USAGE
}

while (($#)); do
  case "$1" in
    --evidence)
      [[ $# -ge 2 ]] || { echo "[deployment-evidence][error] --evidence requires a path" >&2; exit 2; }
      EVIDENCE_FILE="$2"
      shift 2
      ;;
    --require-ready)
      REQUIRE_READY=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[deployment-evidence][error] Unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "[deployment-evidence][error] node is required for structured JSON validation" >&2
  exit 1
fi

node - "$EVIDENCE_FILE" "$REQUIRE_READY" "$ROOT_DIR" <<'NODE'
const fs = require('fs');
const childProcess = require('child_process');

const [evidenceFile, requireReadyRaw, rootDir] = process.argv.slice(2);
const requireReady = requireReadyRaw === 'true';
const errors = [];
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_HEALTH_AGE_MS = 120 * 1000;
const MAX_HEALTH_FUTURE_SKEW_MS = 30 * 1000;
const SOLANA_MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';

const EXPECTED_SERVICE_ID = 'si.soramitsu.io';
const contract = {
  scope: 'solswap-indexer-production-deployment-readiness',
  baseUrl: 'https://indexer.solswap.io',
  smokeCommand: 'SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production',
  dockerBuildCommand: 'docker build -t solswap-indexer:release .',
  serviceInfo: {
    schemaVersion: 1,
    serviceId: EXPECTED_SERVICE_ID,
    ecosystem: 'solana',
    chainId: 'solana:mainnet',
    network: 'mainnet',
    publicBaseUrl: 'https://indexer.solswap.io',
    readOnly: true,
    endpoints: {
      openapi: '/api/indexer/v1/openapi.json'
    }
  },
  healthInfo: {
    ok: true,
    serviceId: EXPECTED_SERVICE_ID,
    ecosystem: 'solana',
    chainId: 'solana:mainnet',
    network: 'mainnet',
    genesisHash: SOLANA_MAINNET_GENESIS_HASH
  },
  requiredBlockers: [
    'production-deployment-evidence-missing',
    'live-production-smoke-failing',
    'production-mainnet-identity-config-mismatch'
  ]
};

const requiredEvidenceFields = [
  'commit',
  'imageDigest',
  'deploymentId',
  'baseUrl',
  'smokeCommand',
  'deployedAt',
  'smokePassedAt',
  'serviceInfo',
  'healthInfo',
  'operator'
];

const requiredServiceInfoFields = [
  'schemaVersion',
  'serviceId',
  'ecosystem',
  'chainId',
  'network',
  'publicBaseUrl',
  'readOnly',
  'endpoints'
];

const requiredHealthInfoFields = [
  'serviceId',
  'ecosystem',
  'chainId',
  'network'
];

const allowedHealthInfoFields = [
  ...requiredHealthInfoFields,
  'ok',
  'lastMasterSeqno',
  'genesisHash',
  'latestSlot',
  'syncedAt'
];

const allowedManifestFields = [
  'schemaVersion',
  'scope',
  'serviceId',
  'baseUrl',
  'status',
  'releaseEnabled',
  'lastReviewed',
  'blockers',
  'smokeCommand',
  'dockerBuildCommand',
  'readyVerificationCommands',
  'requiredEvidenceFields',
  'deploymentEvidence'
];
const SECRET_VALUE_PATTERN =
  /(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})/u;

function fail(message) {
  errors.push(message);
}

function readJson(file) {
  if (!fs.existsSync(file)) {
    fail(`production deployment evidence manifest missing: ${file}`);
    return null;
  }

  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`production deployment evidence manifest must be valid JSON: ${error.message}`);
    return null;
  }
}

function requireArray(value, name) {
  if (!Array.isArray(value)) {
    fail(`${name} must be an array`);
    return [];
  }
  return value;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIsoUtcSecond(value) {
  return timestampMillis(value) !== null;
}

function isFutureTimestamp(value) {
  const millis = timestampMillis(value);
  return millis !== null && millis > Date.now() + MAX_CLOCK_SKEW_MS;
}

function timestampMillis(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) {
    return null;
  }
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  return new Date(millis).toISOString() === value.replace(/Z$/, '.000Z') ? millis : null;
}

function parseUtcDate(value) {
  const text = String(value || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return { ok: false, reason: 'format', millis: null };
  }

  const millis = Date.parse(`${text}T00:00:00Z`);
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== text) {
    return { ok: false, reason: 'calendar', millis: null };
  }

  return { ok: true, reason: null, millis };
}

function expectedReleaseCommitResult() {
  const configured = String(process.env.DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT || '').trim();
  if (configured.length > 0) {
    if (!/^[0-9a-f]{40}$/i.test(configured)) {
      return {
        commit: null,
        error: 'DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT must be a 40-character git commit'
      };
    }
    return { commit: configured.toLowerCase(), error: null };
  }

  try {
    const commit = childProcess.execFileSync('git', ['-C', rootDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim();
    if (!/^[0-9a-f]{40}$/i.test(commit)) {
      return {
        commit: null,
        error: `git rev-parse HEAD returned an invalid commit: ${commit}`
      };
    }
    return { commit: commit.toLowerCase(), error: null };
  } catch (error) {
    return {
      commit: null,
      error: `could not determine repository HEAD: ${error.message}`
    };
  }
}

function isRepeatedHexPlaceholder(value) {
  const hex = String(value || '').replace(/^sha256:/i, '').toLowerCase();
  return /^[0-9a-f]+$/.test(hex) && new Set(hex).size === 1;
}

function isTemplatePlaceholder(value) {
  const raw = String(value || '').trim();
  const normalized = raw.toUpperCase();
  return (
    normalized.length === 0 ||
    normalized.startsWith('TODO_') ||
    normalized.startsWith('REPLACE_WITH_') ||
    normalized.includes('PLACEHOLDER') ||
    /^(todo|tbd|placeholder|example|sample|dummy|unknown|n\/a)(?:$|[._\-\s:])/u.test(raw.toLowerCase())
  );
}

function secretLikeKeyReason(value, path = '$') {
  if (!value || typeof value !== 'object') {
    return null;
  }

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const reason = secretLikeKeyReason(value[index], `${path}[${index}]`);
      if (reason) {
        return reason;
      }
    }
    return null;
  }

  for (const [key, child] of Object.entries(value)) {
    const normalized = key.toLowerCase();
    if (
      normalized.includes('privatekey') ||
      normalized.includes('mnemonic') ||
      normalized.includes('seed') ||
      normalized.includes('secret') ||
      normalized.includes('password') ||
      normalized.includes('authorization') ||
      normalized.includes('credential') ||
      normalized.includes('clientdatajson')
    ) {
      return `${path}.${key}`;
    }

    const reason = secretLikeKeyReason(child, `${path}.${key}`);
    if (reason) {
      return reason;
    }
  }

  return null;
}

function secretLikeValueReason(value, path = '$') {
  if (typeof value === 'string') {
    return SECRET_VALUE_PATTERN.test(value) ? path : null;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const reason = secretLikeValueReason(value[index], `${path}[${index}]`);
      if (reason) {
        return reason;
      }
    }
    return null;
  }

  for (const [key, child] of Object.entries(value)) {
    const reason = secretLikeValueReason(child, `${path}.${key}`);
    if (reason) {
      return reason;
    }
  }

  return null;
}

function rejectUnsupportedKeys(value, allowedFields, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return;
  }
  const allowed = new Set(allowedFields);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail(`${path}.${key} is not supported in public deployment evidence`);
    }
  }
}

function validatePublicOperator(value, path) {
  if (typeof value !== 'string') return;
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    fail(`${path}: operator must be a single-line public value`);
  }
  if (SECRET_VALUE_PATTERN.test(value)) {
    fail(`${path}: operator must not contain secret-like token`);
  }
  if (isTemplatePlaceholder(value)) {
    fail(`${path}: operator must not be a placeholder operator`);
  }
}

function validateServiceInfo(value, contract, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${path} must be an object`);
    return;
  }

  rejectUnsupportedKeys(value, requiredServiceInfoFields, path);
  for (const field of ['schemaVersion', 'serviceId', 'ecosystem', 'chainId', 'network', 'publicBaseUrl']) {
    if (value[field] !== contract.serviceInfo[field]) {
      fail(`${path}.${field} must be ${contract.serviceInfo[field]}`);
    }
  }

  if (value.readOnly !== contract.serviceInfo.readOnly) {
    fail(`${path}.readOnly must be ${contract.serviceInfo.readOnly}`);
  }

  if (!value.endpoints || typeof value.endpoints !== 'object' || Array.isArray(value.endpoints)) {
    fail(`${path}.endpoints must be an object`);
    return;
  }

  rejectUnsupportedKeys(value.endpoints, Object.keys(contract.serviceInfo.endpoints), `${path}.endpoints`);
  for (const [name, expected] of Object.entries(contract.serviceInfo.endpoints)) {
    if (value.endpoints[name] !== expected) {
      fail(`${path}.endpoints.${name} must be ${expected}`);
    }
  }
}

function validateHealthInfo(value, contract, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${path} must be an object`);
    return;
  }

  rejectUnsupportedKeys(value, allowedHealthInfoFields, path);
  for (const field of requiredHealthInfoFields) {
    if (value[field] !== contract.healthInfo[field]) {
      fail(`${path}.${field} must be ${contract.healthInfo[field]}`);
    }
  }

  if (value.ok !== true) {
    fail(`${path}.ok must be true`);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'lastMasterSeqno')) {
    fail(`${path}.lastMasterSeqno is not supported in public deployment evidence`);
  }
  if (value.genesisHash !== contract.healthInfo.genesisHash) {
    fail(`${path}.genesisHash must be ${contract.healthInfo.genesisHash}`);
  }
  if (!Number.isSafeInteger(value.latestSlot) || value.latestSlot <= 0) {
    fail(`${path}.latestSlot must be a positive safe integer`);
  }
  if (!Number.isSafeInteger(value.syncedAt) || value.syncedAt <= 0) {
    fail(`${path}.syncedAt must be a positive Unix timestamp in seconds`);
  }
}

const manifest = readJson(evidenceFile);
const expectedReleaseCommit = expectedReleaseCommitResult();

if (manifest) {
  const secretLikePath = secretLikeKeyReason(manifest);
  if (secretLikePath) {
    fail(`${secretLikePath} must not be included in public deployment evidence`);
  }
  const secretLikeValuePath = secretLikeValueReason(manifest);
  if (secretLikeValuePath) {
    fail(`${secretLikeValuePath} must not contain secret-like token`);
  }
  rejectUnsupportedKeys(manifest, allowedManifestFields, 'deployment evidence');

  if (manifest.schemaVersion !== 1) {
    fail('schemaVersion must be 1');
  }

  const manifestBlockers = requireArray(manifest.blockers, 'blockers');

  if (manifest.serviceId !== EXPECTED_SERVICE_ID) {
    fail(`serviceId must be ${EXPECTED_SERVICE_ID}`);
  } else {
    if (manifest.scope !== contract.scope) {
      fail(`scope must be ${contract.scope}`);
    }
    if (manifest.baseUrl !== contract.baseUrl) {
      fail(`baseUrl must be ${contract.baseUrl}`);
    }
    if (manifest.smokeCommand !== contract.smokeCommand) {
      fail(`smokeCommand must be ${contract.smokeCommand}`);
    }
    if (manifest.dockerBuildCommand !== contract.dockerBuildCommand) {
      fail(`dockerBuildCommand must be ${contract.dockerBuildCommand}`);
    }

    const commandList = requireArray(manifest.readyVerificationCommands, 'readyVerificationCommands');
    const commands = commandList.join('\n');
    if (new Set(commandList).size !== commandList.length) {
      fail('duplicate deployment evidence verification command');
    }
    for (const marker of [
      'npm run test:deployment-evidence-template',
      'npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json',
      'npm run test:deployment-evidence-audit',
      'npm run audit:deployment-evidence -- --require-ready',
      contract.dockerBuildCommand,
      contract.smokeCommand
    ]) {
      if (!commands.includes(marker)) {
        fail(`readyVerificationCommands missing ${marker}`);
      }
    }

    if (manifest.status === 'blocked') {
      const blockers = new Set(manifestBlockers);
      if (blockers.size !== manifestBlockers.length) {
        fail('duplicate deployment evidence blocker');
      }
      for (const blocker of contract.requiredBlockers) {
        if (!blockers.has(blocker)) {
          fail(`blocked deployment evidence missing blocker ${blocker}`);
        }
      }
      for (const blocker of manifestBlockers) {
        if (!contract.requiredBlockers.includes(blocker)) {
          fail(`unsupported deployment evidence blocker: ${blocker}`);
        }
      }
    }
  }

  if (!['blocked', 'ready'].includes(manifest.status)) {
    fail('status must be blocked or ready');
  }

  if (typeof manifest.releaseEnabled !== 'boolean') {
    fail('releaseEnabled must be a boolean');
  }

  if (manifest.status === 'blocked' && manifest.releaseEnabled) {
    fail('releaseEnabled must remain false while deployment evidence is blocked');
  }

  const lastReviewed = parseUtcDate(manifest.lastReviewed);
  if (!lastReviewed.ok) {
    fail(lastReviewed.reason === 'format' ? 'lastReviewed must be YYYY-MM-DD' : 'lastReviewed must be a valid YYYY-MM-DD date');
  } else if (lastReviewed.millis > Date.now() + MAX_CLOCK_SKEW_MS) {
    fail('lastReviewed must not be in the future');
  }

  if (requireReady && manifest.status !== 'ready') {
    fail('status must be ready when --require-ready is used');
  }

  const declaredFieldList = requireArray(manifest.requiredEvidenceFields, 'requiredEvidenceFields');
  const declaredFields = new Set(declaredFieldList);
  if (declaredFields.size !== declaredFieldList.length) {
    fail('duplicate deployment evidence required field');
  }
  for (const field of requiredEvidenceFields) {
    if (!declaredFields.has(field)) {
      fail(`requiredEvidenceFields missing ${field}`);
    }
  }
  for (const field of declaredFieldList) {
    if (!requiredEvidenceFields.includes(field)) {
      fail(`unsupported deployment evidence field in manifest: ${field}`);
    }
  }

  const evidence = requireArray(manifest.deploymentEvidence, 'deploymentEvidence');
  const readyClaimed = manifest.status === 'ready' || manifest.releaseEnabled || requireReady;
  if (readyClaimed) {
    if (!manifest.releaseEnabled) {
      fail('releaseEnabled must be true when deployment evidence is ready');
    }
    if (manifestBlockers.length > 0) {
      fail('blockers must be empty when deployment evidence is ready');
    }
    if (evidence.length === 0) {
      fail('ready deployment evidence requires at least one successful live production smoke record');
    }
  }

  const seenDeployments = new Set();
  evidence.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      fail(`deploymentEvidence[${index}] must be an object`);
      return;
    }
    rejectUnsupportedKeys(entry, requiredEvidenceFields, `deploymentEvidence[${index}]`);

    for (const field of requiredEvidenceFields) {
      if (field === 'serviceInfo' || field === 'healthInfo') {
        continue;
      }
      if (!nonEmptyString(entry[field])) {
        fail(`deploymentEvidence[${index}].${field} must not be blank`);
      }
    }

    if (!/^[0-9a-f]{40}$/i.test(String(entry.commit || ''))) {
      fail(`deploymentEvidence[${index}].commit must be a 40-character git commit`);
    }
    if (isRepeatedHexPlaceholder(entry.commit)) {
      fail(`deploymentEvidence[${index}].commit must not be a placeholder git commit`);
    }
    if (readyClaimed) {
      if (expectedReleaseCommit.error) {
        fail(`expected release commit ${expectedReleaseCommit.error}`);
      } else if (String(entry.commit || '').toLowerCase() !== expectedReleaseCommit.commit) {
        fail(`deploymentEvidence[${index}].commit must match expected release commit ${expectedReleaseCommit.commit}`);
      }
    }

    if (!/^sha256:[0-9a-f]{64}$/i.test(String(entry.imageDigest || ''))) {
      fail(`deploymentEvidence[${index}].imageDigest must be a sha256 image digest`);
    }
    if (isRepeatedHexPlaceholder(entry.imageDigest)) {
      fail(`deploymentEvidence[${index}].imageDigest must not be a placeholder image digest`);
    }

    if (contract && entry.baseUrl !== contract.baseUrl) {
      fail(`deploymentEvidence[${index}].baseUrl must be ${contract.baseUrl}`);
    }

    if (contract && entry.smokeCommand !== contract.smokeCommand) {
      fail(`deploymentEvidence[${index}].smokeCommand must be ${contract.smokeCommand}`);
    }

    if (contract) {
      validateServiceInfo(entry.serviceInfo, contract, `deploymentEvidence[${index}].serviceInfo`);
      validateHealthInfo(entry.healthInfo, contract, `deploymentEvidence[${index}].healthInfo`);
    }

    if (!isIsoUtcSecond(entry.deployedAt)) {
      fail(`deploymentEvidence[${index}].deployedAt must be an ISO-8601 UTC second timestamp`);
    } else if (isFutureTimestamp(entry.deployedAt)) {
      fail(`deploymentEvidence[${index}].deployedAt must not be in the future`);
    }

    if (!isIsoUtcSecond(entry.smokePassedAt)) {
      fail(`deploymentEvidence[${index}].smokePassedAt must be an ISO-8601 UTC second timestamp`);
    } else if (isFutureTimestamp(entry.smokePassedAt)) {
      fail(`deploymentEvidence[${index}].smokePassedAt must not be in the future`);
    } else if (isIsoUtcSecond(entry.deployedAt) && timestampMillis(entry.smokePassedAt) < timestampMillis(entry.deployedAt)) {
      fail(`deploymentEvidence[${index}].smokePassedAt must be at or after deployedAt`);
    }
    if (
      lastReviewed.ok &&
      isIsoUtcSecond(entry.smokePassedAt) &&
      manifest.lastReviewed < entry.smokePassedAt.slice(0, 10)
    ) {
      fail(`lastReviewed must be on or after deploymentEvidence[${index}].smokePassedAt UTC date`);
    }
    if (
      contract?.healthInfo.ok === true &&
      Number.isSafeInteger(entry.healthInfo?.syncedAt) &&
      isIsoUtcSecond(entry.smokePassedAt)
    ) {
      const healthMillis = entry.healthInfo.syncedAt * 1000;
      const smokeMillis = timestampMillis(entry.smokePassedAt);
      if (healthMillis > smokeMillis + MAX_HEALTH_FUTURE_SKEW_MS) {
        fail(`deploymentEvidence[${index}].healthInfo.syncedAt must not be more than 30 seconds after smokePassedAt`);
      } else if (smokeMillis - healthMillis > MAX_HEALTH_AGE_MS) {
        fail(`deploymentEvidence[${index}].healthInfo.syncedAt must be within 120 seconds before smokePassedAt`);
      }
    }

    const deploymentId = String(entry.deploymentId || '').trim();
    if (isTemplatePlaceholder(deploymentId)) {
      fail(`deploymentEvidence[${index}].deploymentId must not be a placeholder deployment id`);
    }
    validatePublicOperator(entry.operator, `deploymentEvidence[${index}].operator`);
    if (seenDeployments.has(deploymentId)) {
      fail(`duplicate deployment evidence id: ${deploymentId}`);
    }
    seenDeployments.add(deploymentId);
  });
}

if (errors.length > 0) {
  for (const error of errors) {
    console.error(`[deployment-evidence][error] ${error}`);
  }
  process.exit(1);
}

console.log(`[deployment-evidence] serviceId=${manifest.serviceId} status=${manifest.status} releaseEnabled=${manifest.releaseEnabled} evidence=${manifest.deploymentEvidence.length}`);
NODE
