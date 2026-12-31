# Release Checklist

Use this checklist for every Solana/Solswap indexer release PR from `develop` to
`master`. `docs/production-cutover.md` gives the order and the commands for the
production host.

## Before The Release PR

- Confirm all release work has landed on `develop`.
- Confirm API contract, OpenAPI docs, and production environment notes are final.
- Confirm no private tokens, RPC credentials, deployment keys, or local
  environment files are committed.
- Confirm a credential-, path-, and query-bearing `SOLANA_RPC_ENDPOINT` is absent
  from public health output and startup logs; only the private runtime
  configuration may contain the complete provider URL.
- Run `bash ./scripts/test-branch-flow-audit.sh && bash ./scripts/audit-branch-flow.sh`
  and confirm the release branch flow rules still pass.
- Run `./scripts/audit-public-artifacts.sh` and confirm it passes.
- Run `bash ./scripts/test-todo-debt-audit.sh && bash ./scripts/audit-todo-debt.sh`
  and confirm no new TODO/FIXME/STOPSHIP debt was introduced.
- Run `npm audit --omit=dev` and confirm there are no production dependency
  audit findings.
- Confirm public builds work without private overlays.
- Run `docker build -t solswap-indexer:release .` and confirm the production
  image builds from the checked-in container contract.
- Run `npm run test:deployment-evidence-template`,
  `npm run generate:deployment-evidence-template -- --output
  build/reports/production-deployment-evidence-template.json`,
  `npm run test:deployment-evidence-audit` and
  `npm run audit:deployment-evidence`. Before declaring the deployment
  production-ready, use the generated template to prepare the evidence manifest,
  then record the deployed image digest, deployment ID, current release commit,
  operator, UTC smoke timestamp, the production `/api/indexer/v1/service-info`
  identity payload, and exact
  `SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production`
  result in `scripts/production-deployment-evidence.json`, set
  `status: ready` and `releaseEnabled: true`, and rerun
  `npm run audit:deployment-evidence -- --require-ready`. If release tooling is
  validating a tagged commit rather than the local checkout `HEAD`, set
  `DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT` to that 40-character commit.
- Run or confirm green CI for branch-flow audit, public artifact audit,
  TODO-debt audit, install, production dependency audit, tests, build, Docker
  image build, and OpenAPI smoke.
- Confirm `https://indexer.solswap.io` serves the Solswap indexer with a mainnet
  RPC endpoint and the complete health/service-info identity contract. The address
  does not exist yet, so the 2026-12-31 evidence remains blocked by
  `production-mainnet-identity-config-mismatch` until those checks pass.
- Confirm the read-only wallet API posture and Solana RPC backoff settings.
- Run `node scripts/check-testnet-addresses.cjs ../release-programs ../web-release`
  to verify the snapshot of known testnet addresses.
- Before a spot release, run
  `npm run smoke:spot -- ../release-programs/tmp/mainnet-deploy/program-ids.json`
  with the reviewed applied mainnet artifact. Record the origin, slot, time and
  artifact hash. Check all seven launch mints, live guardian, governance executor,
  explicit perps, options and primitives disables, after a launch with six programs also
  every other module except DLMM and treasury, DLMM activation, SS/XOR pool funding and the
  four finalized history routes. Require verified deposits, swaps, fee and reward
  claims and exits on the selected deployment before declaring readiness.
  Keep the deployment evidence audit as a separate release gate.
- Run `SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production`
  against the deployed service and confirm health, service-info, OpenAPI, and
  required wallet routes pass before declaring the release production-ready.
- Confirm rollback owner, monitoring owner, and release communication channel.

## Release PR To `master`

- Open the PR from `develop` or `release/<version>` to `master`.
- Include test evidence, schema compatibility notes, deployment notes, and
  rollback notes.
- Require review and green CI before merge.
- Merge with a merge commit so the release boundary is visible.
- Create the release tag only after the merge commit is on `master`.

## After Release

- Verify the deployed service is serving the tagged commit.
- Re-run
  `SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production`
  and confirm health, service-info, OpenAPI, balances, assets, state, history,
  token metadata, and existing Solswap route coverage.
- Monitor latency, RPC error rates, cache hit rates, and response-shape errors.
