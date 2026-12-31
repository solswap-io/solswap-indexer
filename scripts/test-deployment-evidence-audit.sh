#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
AUDIT_SCRIPT="$SCRIPT_DIR/audit-deployment-evidence.sh"
FIXTURE_RELEASE_COMMIT="0123456789abcdef0123456789abcdef01234567"

fail() {
  echo "[deployment-evidence-test][error] $*" >&2
  exit 1
}

write_blocked_manifest() {
  local file="$1"
  cat >"$file" <<'JSON'
{
  "schemaVersion": 1,
  "scope": "solswap-indexer-production-deployment-readiness",
  "serviceId": "si.soramitsu.io",
  "baseUrl": "https://indexer.solswap.io",
  "status": "blocked",
  "releaseEnabled": false,
  "lastReviewed": "2026-07-10",
  "blockers": [
    "production-deployment-evidence-missing",
    "live-production-smoke-failing",
    "production-mainnet-identity-config-mismatch"
  ],
  "smokeCommand": "SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production",
  "dockerBuildCommand": "docker build -t solswap-indexer:release .",
  "readyVerificationCommands": [
    "npm run test:deployment-evidence-template",
    "npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json",
    "npm run test:deployment-evidence-audit",
    "npm run audit:deployment-evidence -- --require-ready",
    "docker build -t solswap-indexer:release .",
    "SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production"
  ],
  "requiredEvidenceFields": [
    "commit",
    "imageDigest",
    "deploymentId",
    "baseUrl",
    "smokeCommand",
    "deployedAt",
    "smokePassedAt",
    "serviceInfo",
    "healthInfo",
    "operator"
  ],
  "deploymentEvidence": []
}
JSON
}

write_ready_manifest() {
  local file="$1"
  cat >"$file" <<'JSON'
{
  "schemaVersion": 1,
  "scope": "solswap-indexer-production-deployment-readiness",
  "serviceId": "si.soramitsu.io",
  "baseUrl": "https://indexer.solswap.io",
  "status": "ready",
  "releaseEnabled": true,
  "lastReviewed": "2026-07-10",
  "blockers": [],
  "smokeCommand": "SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production",
  "dockerBuildCommand": "docker build -t solswap-indexer:release .",
  "readyVerificationCommands": [
    "npm run test:deployment-evidence-template",
    "npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json",
    "npm run test:deployment-evidence-audit",
    "npm run audit:deployment-evidence -- --require-ready",
    "docker build -t solswap-indexer:release .",
    "SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production"
  ],
  "requiredEvidenceFields": [
    "commit",
    "imageDigest",
    "deploymentId",
    "baseUrl",
    "smokeCommand",
    "deployedAt",
    "smokePassedAt",
    "serviceInfo",
    "healthInfo",
    "operator"
  ],
  "deploymentEvidence": [
    {
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "imageDigest": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "deploymentId": "si-release-20260626",
      "baseUrl": "https://indexer.solswap.io",
      "smokeCommand": "SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production",
      "deployedAt": "2026-06-26T00:00:00Z",
      "smokePassedAt": "2026-06-26T00:00:00Z",
      "serviceInfo": {
        "schemaVersion": 1,
        "serviceId": "si.soramitsu.io",
        "ecosystem": "solana",
        "chainId": "solana:mainnet",
        "network": "mainnet",
        "publicBaseUrl": "https://indexer.solswap.io",
        "readOnly": true,
        "endpoints": {
          "openapi": "/api/indexer/v1/openapi.json"
        }
      },
      "healthInfo": {
        "ok": true,
        "serviceId": "si.soramitsu.io",
        "ecosystem": "solana",
        "chainId": "solana:mainnet",
        "network": "mainnet",
        "genesisHash": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
        "latestSlot": 123,
        "syncedAt": 1782432000
      },
      "operator": "release"
    }
  ]
}
JSON
}

run_audit() {
  local manifest="$1"
  shift
  local expected_commit="${DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT:-$FIXTURE_RELEASE_COMMIT}"
  DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT="$expected_commit" bash "$AUDIT_SCRIPT" --evidence "$manifest" "$@"
}

expect_failure() {
  local name="$1"
  local expected="$2"
  shift 2
  local output

  set +e
  output="$("$@" 2>&1)"
  local status=$?
  set -e

  if [[ "$status" -eq 0 ]]; then
    echo "$output" >&2
    fail "$name unexpectedly passed"
  fi

  if [[ "$output" != *"$expected"* ]]; then
    echo "$output" >&2
    fail "$name did not report expected text: $expected"
  fi
}

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

blocked="$tmp_dir/blocked.json"
ready="$tmp_dir/ready.json"
write_blocked_manifest "$blocked"
write_ready_manifest "$ready"

run_audit "$blocked" >/dev/null
run_audit "$ready" --require-ready >/dev/null

stale_release_commit="$tmp_dir/stale-release-commit.json"
cp "$ready" "$stale_release_commit"
expect_failure \
  "stale release commit evidence" \
  "commit must match expected release commit fedcba9876543210fedcba9876543210fedcba98" \
  env DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT=fedcba9876543210fedcba9876543210fedcba98 bash "$AUDIT_SCRIPT" --evidence "$stale_release_commit" --require-ready

expect_failure \
  "malformed expected release commit" \
  "DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT must be a 40-character git commit" \
  env DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT=not-a-commit bash "$AUDIT_SCRIPT" --evidence "$stale_release_commit" --require-ready

expect_failure "missing deployment evidence manifest" "production deployment evidence manifest missing" run_audit "$tmp_dir/missing.json"

bad_json="$tmp_dir/bad-json.json"
printf '{' >"$bad_json"
expect_failure "invalid deployment evidence JSON" "must be valid JSON" run_audit "$bad_json"

bad_schema="$tmp_dir/bad-schema.json"
cp "$blocked" "$bad_schema"
perl -0pi -e 's/"schemaVersion": 1/"schemaVersion": 2/' "$bad_schema"
expect_failure "bad schema" "schemaVersion must be 1" run_audit "$bad_schema"

cross_service_swap="$tmp_dir/ti-manifest-substitution.json"
cp "$blocked" "$cross_service_swap"
node - "$cross_service_swap" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
Object.assign(manifest, {
  scope: 'ton-indexer-production-deployment-readiness',
  serviceId: 'ti.soramitsu.io',
  baseUrl: 'https://ti.soramitsu.io',
  blockers: [
    'production-deployment-evidence-missing',
    'live-production-smoke-failing',
    'mainnet-registry-placeholders-remain',
  ],
  smokeCommand: 'TON_INDEXER_BASE_URL=https://ti.soramitsu.io npm run smoke:production',
  dockerBuildCommand: 'docker build -t ton-indexer:release .',
  readyVerificationCommands: [
    'npm run test:deployment-evidence-template',
    'npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json',
    'npm run test:deployment-evidence-audit',
    'npm run audit:deployment-evidence -- --require-ready',
    'docker build -t ton-indexer:release .',
    'TON_INDEXER_BASE_URL=https://ti.soramitsu.io npm run smoke:production',
  ],
});
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure \
  "cross-service TI manifest substitution" \
  "serviceId must be si.soramitsu.io" \
  run_audit "$cross_service_swap"

bad_last_reviewed="$tmp_dir/bad-last-reviewed.json"
cp "$blocked" "$bad_last_reviewed"
perl -0pi -e 's/"lastReviewed": "2026-07-10"/"lastReviewed": "today"/' "$bad_last_reviewed"
expect_failure "bad lastReviewed date" "lastReviewed must be YYYY-MM-DD" run_audit "$bad_last_reviewed"

invalid_calendar_last_reviewed="$tmp_dir/invalid-calendar-last-reviewed.json"
cp "$blocked" "$invalid_calendar_last_reviewed"
perl -0pi -e 's/"lastReviewed": "2026-07-10"/"lastReviewed": "2026-02-31"/' "$invalid_calendar_last_reviewed"
expect_failure "invalid calendar lastReviewed date" "lastReviewed must be a valid YYYY-MM-DD date" run_audit "$invalid_calendar_last_reviewed"

future_last_reviewed="$tmp_dir/future-last-reviewed.json"
cp "$blocked" "$future_last_reviewed"
perl -0pi -e 's/"lastReviewed": "2026-07-10"/"lastReviewed": "2999-01-01"/' "$future_last_reviewed"
expect_failure "future lastReviewed date" "lastReviewed must not be in the future" run_audit "$future_last_reviewed"

stale_multi_record_review="$tmp_dir/stale-multi-record-review.json"
cp "$ready" "$stale_multi_record_review"
node - "$stale_multi_record_review" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
const second = structuredClone(manifest.deploymentEvidence[0]);
second.deploymentId = 'si-release-20260711';
second.deployedAt = '2026-07-11T00:00:00Z';
second.smokePassedAt = '2026-07-11T00:00:30Z';
second.healthInfo.syncedAt = Math.floor(Date.parse(second.smokePassedAt) / 1000);
manifest.deploymentEvidence.push(second);
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure \
  "lastReviewed predates later smoke in multiple deployment records" \
  "lastReviewed must be on or after deploymentEvidence[1].smokePassedAt UTC date" \
  run_audit "$stale_multi_record_review" --require-ready

release_enabled_blocked="$tmp_dir/release-enabled-blocked.json"
cp "$blocked" "$release_enabled_blocked"
perl -0pi -e 's/"releaseEnabled": false/"releaseEnabled": true/' "$release_enabled_blocked"
expect_failure "release enabled while blocked" "releaseEnabled must remain false while deployment evidence is blocked" run_audit "$release_enabled_blocked"

missing_blocker="$tmp_dir/missing-blocker.json"
cp "$blocked" "$missing_blocker"
perl -0pi -e 's/,\n    "production-mainnet-identity-config-mismatch"//' "$missing_blocker"
expect_failure "blocked evidence missing mainnet identity/config blocker" "blocked deployment evidence missing blocker production-mainnet-identity-config-mismatch" run_audit "$missing_blocker"

stale_routing_blocker="$tmp_dir/stale-routing-blocker.json"
cp "$blocked" "$stale_routing_blocker"
perl -0pi -e 's/production-mainnet-identity-config-mismatch/production-routing-mismatch/' "$stale_routing_blocker"
expect_failure "stale routing blocker" "blocked deployment evidence missing blocker production-mainnet-identity-config-mismatch" run_audit "$stale_routing_blocker"

unsupported_blocker="$tmp_dir/unsupported-blocker.json"
cp "$blocked" "$unsupported_blocker"
node - "$unsupported_blocker" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.blockers.push('manual-approval-pending');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported deployment evidence blocker" "unsupported deployment evidence blocker: manual-approval-pending" run_audit "$unsupported_blocker"

duplicate_blocker="$tmp_dir/duplicate-blocker.json"
cp "$blocked" "$duplicate_blocker"
node - "$duplicate_blocker" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.blockers.push('production-mainnet-identity-config-mismatch');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "duplicate deployment evidence blocker" "duplicate deployment evidence blocker" run_audit "$duplicate_blocker"

missing_ready_command="$tmp_dir/missing-ready-command.json"
cp "$blocked" "$missing_ready_command"
perl -0pi -e 's/npm run audit:deployment-evidence -- --require-ready/npm run audit:deployment-evidence/' "$missing_ready_command"
expect_failure "missing require-ready command" "readyVerificationCommands missing npm run audit:deployment-evidence -- --require-ready" run_audit "$missing_ready_command"

missing_template_test_command="$tmp_dir/missing-template-test-command.json"
cp "$blocked" "$missing_template_test_command"
perl -0pi -e 's/"npm run test:deployment-evidence-template",\n//' "$missing_template_test_command"
expect_failure "missing template self-test command" "readyVerificationCommands missing npm run test:deployment-evidence-template" run_audit "$missing_template_test_command"

missing_template_generator_command="$tmp_dir/missing-template-generator-command.json"
cp "$blocked" "$missing_template_generator_command"
perl -0pi -e 's/"npm run generate:deployment-evidence-template -- --output build\/reports\/production-deployment-evidence-template.json",\n//' "$missing_template_generator_command"
expect_failure "missing template generator command" "readyVerificationCommands missing npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json" run_audit "$missing_template_generator_command"

duplicate_verification_command="$tmp_dir/duplicate-verification-command.json"
cp "$blocked" "$duplicate_verification_command"
node - "$duplicate_verification_command" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.readyVerificationCommands.push('npm run test:deployment-evidence-audit');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "duplicate deployment evidence verification command" "duplicate deployment evidence verification command" run_audit "$duplicate_verification_command"

missing_field="$tmp_dir/missing-field.json"
cp "$blocked" "$missing_field"
perl -0pi -e 's/"imageDigest",\n//' "$missing_field"
expect_failure "missing image digest field" "requiredEvidenceFields missing imageDigest" run_audit "$missing_field"

missing_health_info_field="$tmp_dir/missing-health-info-field.json"
cp "$blocked" "$missing_health_info_field"
node - "$missing_health_info_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields = manifest.requiredEvidenceFields.filter((field) => field !== 'healthInfo');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing health info field" "requiredEvidenceFields missing healthInfo" run_audit "$missing_health_info_field"

duplicate_required_field="$tmp_dir/duplicate-required-field.json"
cp "$blocked" "$duplicate_required_field"
node - "$duplicate_required_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields.push('imageDigest');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "duplicate deployment evidence required field" "duplicate deployment evidence required field" run_audit "$duplicate_required_field"

unsupported_required_field="$tmp_dir/unsupported-required-field.json"
cp "$blocked" "$unsupported_required_field"
node - "$unsupported_required_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.requiredEvidenceFields.push('region');
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported required evidence field" "unsupported deployment evidence field in manifest: region" run_audit "$unsupported_required_field"

ready_no_evidence="$tmp_dir/ready-no-evidence.json"
cp "$ready" "$ready_no_evidence"
perl -0pi -e 's/"deploymentEvidence": \[[\s\S]*?\n  \]/"deploymentEvidence": []/' "$ready_no_evidence"
expect_failure "ready evidence without live smoke" "ready deployment evidence requires at least one successful live production smoke record" run_audit "$ready_no_evidence" --require-ready

ready_with_blocker="$tmp_dir/ready-with-blocker.json"
cp "$ready" "$ready_with_blocker"
perl -0pi -e 's/"blockers": \[\]/"blockers": ["production-mainnet-identity-config-mismatch"]/' "$ready_with_blocker"
expect_failure "ready evidence carries blockers" "blockers must be empty when deployment evidence is ready" run_audit "$ready_with_blocker" --require-ready

bad_commit="$tmp_dir/bad-commit.json"
cp "$ready" "$bad_commit"
perl -0pi -e 's/0123456789abcdef0123456789abcdef01234567/1111/' "$bad_commit"
expect_failure "bad commit evidence" "commit must be a 40-character git commit" run_audit "$bad_commit" --require-ready

bad_digest="$tmp_dir/bad-digest.json"
cp "$ready" "$bad_digest"
perl -0pi -e 's/sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/2222/' "$bad_digest"
expect_failure "bad image digest evidence" "imageDigest must be a sha256 image digest" run_audit "$bad_digest" --require-ready

placeholder_commit="$tmp_dir/placeholder-commit.json"
cp "$ready" "$placeholder_commit"
perl -0pi -e 's/0123456789abcdef0123456789abcdef01234567/1111111111111111111111111111111111111111/' "$placeholder_commit"
expect_failure "placeholder commit evidence" "commit must not be a placeholder git commit" run_audit "$placeholder_commit" --require-ready

placeholder_digest="$tmp_dir/placeholder-digest.json"
cp "$ready" "$placeholder_digest"
perl -0pi -e 's/sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/sha256:2222222222222222222222222222222222222222222222222222222222222222/' "$placeholder_digest"
expect_failure "placeholder image digest evidence" "imageDigest must not be a placeholder image digest" run_audit "$placeholder_digest" --require-ready

placeholder_deployment_id="$tmp_dir/placeholder-deployment-id.json"
cp "$ready" "$placeholder_deployment_id"
perl -0pi -e 's/si-release-20260626/TODO_PRODUCTION_DEPLOYMENT_ID/' "$placeholder_deployment_id"
expect_failure "placeholder deployment id evidence" "deploymentId must not be a placeholder deployment id" run_audit "$placeholder_deployment_id" --require-ready

sample_deployment_id="$tmp_dir/sample-deployment-id.json"
cp "$ready" "$sample_deployment_id"
perl -0pi -e 's/si-release-20260626/sample-deployment/' "$sample_deployment_id"
expect_failure "sample deployment id evidence" "deploymentId must not be a placeholder deployment id" run_audit "$sample_deployment_id" --require-ready

placeholder_operator="$tmp_dir/placeholder-operator.json"
cp "$ready" "$placeholder_operator"
perl -0pi -e 's/"operator": "release"/"operator": "TODO_RELEASE_OPERATOR"/' "$placeholder_operator"
expect_failure "placeholder operator evidence" "operator must not be a placeholder operator" run_audit "$placeholder_operator" --require-ready

dummy_operator="$tmp_dir/dummy-operator.json"
cp "$ready" "$dummy_operator"
perl -0pi -e 's/"operator": "release"/"operator": "dummy operator"/' "$dummy_operator"
expect_failure "dummy operator evidence" "operator must not be a placeholder operator" run_audit "$dummy_operator" --require-ready

multiline_operator="$tmp_dir/multiline-operator.json"
cp "$ready" "$multiline_operator"
node - "$multiline_operator" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].operator = 'release\noperator';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "multiline operator evidence" "operator must be a single-line public value" run_audit "$multiline_operator" --require-ready

secret_operator="$tmp_dir/secret-operator.json"
cp "$ready" "$secret_operator"
node - "$secret_operator" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].operator = 'ghp_1234567890abcdefghijklmnop';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "secret-like operator evidence" "operator must not contain secret-like token" run_audit "$secret_operator" --require-ready

secret_value="$tmp_dir/secret-value.json"
cp "$ready" "$secret_value"
node - "$secret_value" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].deploymentId = 'si-ghp_1234567890abcdefghijklmnop';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "secret-like deployment evidence value" "deploymentId must not contain secret-like token" run_audit "$secret_value" --require-ready

duplicate_deployment="$tmp_dir/duplicate-deployment.json"
cp "$ready" "$duplicate_deployment"
node - "$duplicate_deployment" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence.push({
  ...manifest.deploymentEvidence[0],
  commit: 'fedcba9876543210fedcba9876543210fedcba98',
  imageDigest: 'sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
  smokePassedAt: '2026-06-26T00:05:00Z',
});
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "duplicate deployment id evidence" "duplicate deployment evidence id: si-release-20260626" run_audit "$duplicate_deployment" --require-ready

wrong_base="$tmp_dir/wrong-base.json"
cp "$ready" "$wrong_base"
perl -0pi -e 's#https://indexer.solswap.io#https://wrong.example#g' "$wrong_base"
expect_failure "wrong production base URL evidence" "baseUrl must be https://indexer.solswap.io" run_audit "$wrong_base" --require-ready

# The release policy refuses this host, so evidence for it must not count.
old_base="$tmp_dir/old-base.json"
cp "$ready" "$old_base"
perl -0pi -e 's#https://indexer\.solswap\.io#https://si.soramitsu.io#g' "$old_base"
expect_failure "evidence for the testnet host" "baseUrl must be https://indexer.solswap.io" run_audit "$old_base" --require-ready

unsupported_top_level="$tmp_dir/unsupported-top-level.json"
cp "$ready" "$unsupported_top_level"
node - "$unsupported_top_level" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.region = 'eu-central-1';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported top-level deployment evidence field" "deployment evidence.region is not supported in public deployment evidence" run_audit "$unsupported_top_level" --require-ready

unsupported_record_field="$tmp_dir/unsupported-record-field.json"
cp "$ready" "$unsupported_record_field"
node - "$unsupported_record_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].region = 'eu-central-1';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported deployment evidence record field" "deploymentEvidence[0].region is not supported in public deployment evidence" run_audit "$unsupported_record_field" --require-ready

wrong_smoke="$tmp_dir/wrong-smoke.json"
cp "$ready" "$wrong_smoke"
perl -0pi -e 's/SOLSWAP_INDEXER_BASE_URL=https:\/\/indexer\.solswap\.io npm run smoke:production/npm run smoke:production/g' "$wrong_smoke"
expect_failure "wrong production smoke command evidence" "smokeCommand must be SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production" run_audit "$wrong_smoke" --require-ready

missing_service_info="$tmp_dir/missing-service-info.json"
cp "$ready" "$missing_service_info"
node - "$missing_service_info" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
delete manifest.deploymentEvidence[0].serviceInfo;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing service info evidence" "serviceInfo must be an object" run_audit "$missing_service_info" --require-ready

wrong_service_info_schema_version="$tmp_dir/wrong-service-info-schema-version.json"
cp "$ready" "$wrong_service_info_schema_version"
node - "$wrong_service_info_schema_version" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].serviceInfo.schemaVersion = 2;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong service info schema version evidence" "serviceInfo.schemaVersion must be 1" run_audit "$wrong_service_info_schema_version" --require-ready

wrong_service_info_id="$tmp_dir/wrong-service-info-id.json"
cp "$ready" "$wrong_service_info_id"
node - "$wrong_service_info_id" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].serviceInfo.serviceId = 'ti.soramitsu.io';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong service info service id evidence" "serviceInfo.serviceId must be si.soramitsu.io" run_audit "$wrong_service_info_id" --require-ready

wrong_service_info_network="$tmp_dir/wrong-service-info-network.json"
cp "$ready" "$wrong_service_info_network"
node - "$wrong_service_info_network" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].serviceInfo.network = 'testnet';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong service info network evidence" "serviceInfo.network must be mainnet" run_audit "$wrong_service_info_network" --require-ready

wrong_service_info_endpoint="$tmp_dir/wrong-service-info-endpoint.json"
cp "$ready" "$wrong_service_info_endpoint"
node - "$wrong_service_info_endpoint" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].serviceInfo.endpoints.openapi = '/openapi.json';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong service info endpoint evidence" "serviceInfo.endpoints.openapi must be /api/indexer/v1/openapi.json" run_audit "$wrong_service_info_endpoint" --require-ready

unsupported_service_info_field="$tmp_dir/unsupported-service-info-field.json"
cp "$ready" "$unsupported_service_info_field"
node - "$unsupported_service_info_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].serviceInfo.adminUrl = 'https://internal.example';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported service info evidence field" "deploymentEvidence[0].serviceInfo.adminUrl is not supported in public deployment evidence" run_audit "$unsupported_service_info_field" --require-ready

missing_health_info="$tmp_dir/missing-health-info.json"
cp "$ready" "$missing_health_info"
node - "$missing_health_info" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
delete manifest.deploymentEvidence[0].healthInfo;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing health info evidence" "healthInfo must be an object" run_audit "$missing_health_info" --require-ready

wrong_health_info_id="$tmp_dir/wrong-health-info-id.json"
cp "$ready" "$wrong_health_info_id"
node - "$wrong_health_info_id" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.serviceId = 'ti.soramitsu.io';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong health info service id evidence" "healthInfo.serviceId must be si.soramitsu.io" run_audit "$wrong_health_info_id" --require-ready

wrong_health_info_network="$tmp_dir/wrong-health-info-network.json"
cp "$ready" "$wrong_health_info_network"
node - "$wrong_health_info_network" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.network = 'testnet';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong health info network evidence" "healthInfo.network must be mainnet" run_audit "$wrong_health_info_network" --require-ready

missing_health_ok="$tmp_dir/missing-health-ok.json"
cp "$ready" "$missing_health_ok"
node - "$missing_health_ok" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
delete manifest.deploymentEvidence[0].healthInfo.ok;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "missing health ok evidence" "healthInfo.ok must be true" run_audit "$missing_health_ok" --require-ready

wrong_health_genesis="$tmp_dir/wrong-health-genesis.json"
cp "$ready" "$wrong_health_genesis"
node - "$wrong_health_genesis" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.genesisHash = 'GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "wrong health genesis evidence" "healthInfo.genesisHash must be 5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" run_audit "$wrong_health_genesis" --require-ready

invalid_health_slot="$tmp_dir/invalid-health-slot.json"
cp "$ready" "$invalid_health_slot"
node - "$invalid_health_slot" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.latestSlot = 0;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "invalid health latest slot evidence" "healthInfo.latestSlot must be a positive safe integer" run_audit "$invalid_health_slot" --require-ready

unsafe_health_slot="$tmp_dir/unsafe-health-slot.json"
cp "$ready" "$unsafe_health_slot"
node - "$unsafe_health_slot" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.latestSlot = Number.MAX_SAFE_INTEGER + 1;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsafe health latest slot evidence" "healthInfo.latestSlot must be a positive safe integer" run_audit "$unsafe_health_slot" --require-ready

string_health_sync="$tmp_dir/string-health-sync.json"
cp "$ready" "$string_health_sync"
node - "$string_health_sync" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.syncedAt = '1782432000';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "string health sync evidence" "healthInfo.syncedAt must be a positive Unix timestamp in seconds" run_audit "$string_health_sync" --require-ready

stale_health_sync="$tmp_dir/stale-health-sync.json"
cp "$ready" "$stale_health_sync"
node - "$stale_health_sync" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.syncedAt = 1782431879;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "stale health sync evidence" "healthInfo.syncedAt must be within 120 seconds before smokePassedAt" run_audit "$stale_health_sync" --require-ready

future_health_sync="$tmp_dir/future-health-sync.json"
cp "$ready" "$future_health_sync"
node - "$future_health_sync" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.syncedAt = 1782432031;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "future health sync evidence" "healthInfo.syncedAt must not be more than 30 seconds after smokePassedAt" run_audit "$future_health_sync" --require-ready

health_sync_boundaries="$tmp_dir/health-sync-boundaries.json"
cp "$ready" "$health_sync_boundaries"
node - "$health_sync_boundaries" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
const second = structuredClone(manifest.deploymentEvidence[0]);
manifest.deploymentEvidence[0].deploymentId = 'si-release-health-old-boundary';
manifest.deploymentEvidence[0].healthInfo.syncedAt = 1782431880;
second.deploymentId = 'si-release-health-future-boundary';
second.healthInfo.syncedAt = 1782432030;
manifest.deploymentEvidence.push(second);
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
run_audit "$health_sync_boundaries" --require-ready >/dev/null

ton_health_field="$tmp_dir/ton-health-field.json"
cp "$ready" "$ton_health_field"
node - "$ton_health_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.lastMasterSeqno = 123;
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "ton health field in solana evidence" "healthInfo.lastMasterSeqno is not supported in public deployment evidence" run_audit "$ton_health_field" --require-ready

unsupported_health_info_field="$tmp_dir/unsupported-health-info-field.json"
cp "$ready" "$unsupported_health_info_field"
node - "$unsupported_health_info_field" <<'NODE'
const fs = require('fs');
const file = process.argv[2];
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.deploymentEvidence[0].healthInfo.adminUrl = 'https://internal.example';
fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
NODE
expect_failure "unsupported health info evidence field" "deploymentEvidence[0].healthInfo.adminUrl is not supported in public deployment evidence" run_audit "$unsupported_health_info_field" --require-ready

bad_timestamp="$tmp_dir/bad-timestamp.json"
cp "$ready" "$bad_timestamp"
perl -0pi -e 's/"smokePassedAt": "2026-06-26T00:00:00Z"/"smokePassedAt": "2026-06-26"/' "$bad_timestamp"
expect_failure "bad smoke timestamp evidence" "smokePassedAt must be an ISO-8601 UTC second timestamp" run_audit "$bad_timestamp" --require-ready

bad_deployed_timestamp="$tmp_dir/bad-deployed-timestamp.json"
cp "$ready" "$bad_deployed_timestamp"
perl -0pi -e 's/"deployedAt": "2026-06-26T00:00:00Z"/"deployedAt": "2026-06-26"/' "$bad_deployed_timestamp"
expect_failure "bad deployed timestamp evidence" "deployedAt must be an ISO-8601 UTC second timestamp" run_audit "$bad_deployed_timestamp" --require-ready

impossible_deployed_date="$tmp_dir/impossible-deployed-date.json"
cp "$ready" "$impossible_deployed_date"
perl -0pi -e 's/"deployedAt": "2026-06-26T00:00:00Z"/"deployedAt": "2026-02-30T00:00:00Z"/' "$impossible_deployed_date"
expect_failure "impossible deployed calendar date" "deployedAt must be an ISO-8601 UTC second timestamp" run_audit "$impossible_deployed_date" --require-ready

non_leap_smoke_date="$tmp_dir/non-leap-smoke-date.json"
cp "$ready" "$non_leap_smoke_date"
perl -0pi -e 's/"smokePassedAt": "2026-06-26T00:00:00Z"/"smokePassedAt": "2025-02-29T00:05:00Z"/' "$non_leap_smoke_date"
expect_failure "non-leap-day smoke timestamp" "smokePassedAt must be an ISO-8601 UTC second timestamp" run_audit "$non_leap_smoke_date" --require-ready

hour_24_smoke="$tmp_dir/hour-24-smoke.json"
cp "$ready" "$hour_24_smoke"
perl -0pi -e 's/"smokePassedAt": "2026-06-26T00:00:00Z"/"smokePassedAt": "2026-06-26T24:00:00Z"/' "$hour_24_smoke"
expect_failure "hour-24 smoke timestamp" "smokePassedAt must be an ISO-8601 UTC second timestamp" run_audit "$hour_24_smoke" --require-ready

valid_leap_day="$tmp_dir/valid-leap-day.json"
cp "$ready" "$valid_leap_day"
perl -0pi -e 's/"deployedAt": "2026-06-26T00:00:00Z"/"deployedAt": "2024-02-29T00:00:00Z"/; s/"smokePassedAt": "2026-06-26T00:00:00Z"/"smokePassedAt": "2024-02-29T00:05:00Z"/' "$valid_leap_day"
perl -0pi -e 's/"syncedAt": 1782432000/"syncedAt": 1709165100/' "$valid_leap_day"
run_audit "$valid_leap_day" --require-ready >/dev/null

future_timestamp="$tmp_dir/future-timestamp.json"
cp "$ready" "$future_timestamp"
perl -0pi -e 's/"smokePassedAt": "2026-06-26T00:00:00Z"/"smokePassedAt": "2999-01-01T00:00:00Z"/' "$future_timestamp"
expect_failure "future smoke timestamp evidence" "smokePassedAt must not be in the future" run_audit "$future_timestamp" --require-ready

future_deployed_timestamp="$tmp_dir/future-deployed-timestamp.json"
cp "$ready" "$future_deployed_timestamp"
perl -0pi -e 's/"deployedAt": "2026-06-26T00:00:00Z"/"deployedAt": "2999-01-01T00:00:00Z"/' "$future_deployed_timestamp"
expect_failure "future deployed timestamp evidence" "deployedAt must not be in the future" run_audit "$future_deployed_timestamp" --require-ready

smoke_before_deployment="$tmp_dir/smoke-before-deployment.json"
cp "$ready" "$smoke_before_deployment"
perl -0pi -e 's/"deployedAt": "2026-06-26T00:00:00Z"/"deployedAt": "2026-06-26T00:05:00Z"/' "$smoke_before_deployment"
expect_failure "smoke before deployment evidence" "smokePassedAt must be at or after deployedAt" run_audit "$smoke_before_deployment" --require-ready

secret_top_level="$tmp_dir/secret-top-level.json"
cp "$ready" "$secret_top_level"
perl -0pi -e 's/"deploymentEvidence": \[/"privateKey": "do-not-commit",\n  "deploymentEvidence": [/' "$secret_top_level"
expect_failure "secret-like deployment evidence key" "must not be included in public deployment evidence" run_audit "$secret_top_level" --require-ready

secret_nested="$tmp_dir/secret-nested.json"
cp "$ready" "$secret_nested"
perl -0pi -e 's/"operator": "release"/"operator": "release",\n      "authorization": "Bearer do-not-commit"/' "$secret_nested"
expect_failure "nested secret-like deployment evidence key" "must not be included in public deployment evidence" run_audit "$secret_nested" --require-ready

echo "[deployment-evidence-test] all assertions passed"
