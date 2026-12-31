# Production Cutover

The ordered steps that take this repository from its open pull requests to a
tagged release on `https://indexer.solswap.io`. `docs/production-hosting.md` compares the
servers and holds the commands to install and roll back, `docs/si-production.md` describes
the contract of the service, `docs/release-checklist.md` lists the gates, and
`docs/rollback-checklist.md` covers incidents.

Steps 3 to 5 clear the three blockers in
`scripts/production-deployment-evidence.json`. They need no Solswap program: the
smoke check covers the identity of the host and its API contract. Step 6 needs the
Solswap programs on mainnet.

## 1. Merge into `develop`

1. Merge the release candidate, which is pull request #18 plus the changes prepared
   on top of it. It already contains `develop` and `master`.
2. Close #16. All of its commits are in #18.
3. Close #17. Its changes are in #18, which has newer versions of the same
   dependencies.

Wait for green CI on the resulting `develop` commit. That commit is the release
commit in all later steps:

```sh
git fetch origin
export RELEASE_COMMIT="$(git rev-parse origin/develop)"
git checkout "$RELEASE_COMMIT"
```

## 2. Build and publish the image

```sh
docker build -t solswap-indexer:release .
docker tag solswap-indexer:release "$SOLSWAP_INDEXER_IMAGE_REPOSITORY:$RELEASE_COMMIT"
docker push "$SOLSWAP_INDEXER_IMAGE_REPOSITORY:$RELEASE_COMMIT"
```

Record the `sha256` digest that `docker push` prints. The host runs the image by
this digest.

## 3. Prepare the production environment

`ops/production.env.template` holds these settings with the values for a proxy on the same
server. Keep the filled-in file on the host, outside the repository, readable only by the
operator:

```sh
SOLSWAP_INDEXER_IMAGE_REPOSITORY=CHANGE_ME_IMAGE_REPOSITORY
SOLSWAP_INDEXER_IMAGE_DIGEST=CHANGE_ME_64_HEX_DIGEST
SOLSWAP_SOLANA_RPC_ENDPOINT=CHANGE_ME_MAINNET_RPC_URL
SOLSWAP_TRUSTED_PROXY_CIDRS=172.31.88.1

# Step 6, once the mainnet programs and the pool exist. A launch with six programs
# (`--program-set spot`) has only these three.
# DLMM_PROGRAM_ID=CHANGE_ME_DLMM_PROGRAM_ID
# XOR_MINT=CHANGE_ME_XOR_MINT
# SS_MINT=CHANGE_ME_SS_MINT

# Only after the other programs are deployed.
# BATCH_AUCTION_PROGRAM_ID=CHANGE_ME_BATCH_AUCTION_PROGRAM_ID
# RFQ_PROGRAM_ID=CHANGE_ME_RFQ_PROGRAM_ID
# STABLESWAP_PROGRAM_ID=CHANGE_ME_STABLESWAP_PROGRAM_ID
# FARMS_PROGRAM_ID=CHANGE_ME_FARMS_PROGRAM_ID
# PERPS_PROGRAM_ID=CHANGE_ME_PERPS_PROGRAM_ID
# OPTIONS_PROGRAM_ID=CHANGE_ME_OPTIONS_PROGRAM_ID
# PRIMITIVES_PROGRAM_ID=CHANGE_ME_PRIMITIVES_PROGRAM_ID
# COVER_PROGRAM_ID=CHANGE_ME_COVER_PROGRAM_ID
# LAUNCHPAD_PROGRAM_ID=CHANGE_ME_LAUNCHPAD_PROGRAM_ID
```

- The RPC provider must support JSON-RPC batches, `getProgramAccounts` with filters,
  and version 1 transactions. `docs/production-hosting.md` compares the free ones.
- `SOLSWAP_TRUSTED_PROXY_CIDRS` is the address of the TLS proxy as the container
  sees it. For a proxy on the same host that is the gateway of the Compose network, which
  `docker-compose.production.yml` fixes at `172.31.88.1`.
  With a wrong value all clients share one rate limit.
- Leave `QUOTE_USD_RATE` out. It is a fixed USD price of one XOR that also applies to
  past trades, so it is wrong as soon as the price moves. Without it USD amounts are
  `null` and the web app shows XOR amounts only. The indexer has no price feed.
- Copy program IDs, `SS_MINT` and `XOR_MINT` from the applied mainnet deployment's
  `indexer.env`. After a launch with six programs it names the DLMM as the only program. It
  also holds `S3_MINT`, which the indexer does not read. Retain the private RPC and Compose
  settings above.
- A program ID or mint that is not a valid key, such as a remaining placeholder,
  stops the service at startup, and the log names the variable.
- Mainnet startup checks the genesis hash and a positive slot before listening.
  Configured programs must be executable upgradeable-loader programs with the
  correct ProgramData addresses. Both SS and XOR must be initialized SPL Token
  mints. Configure `SS_MINT` only once the DLMM pool exists. It enables startup
  validation of the finalized pool PDA, settings, mints and reserve vaults.
  The indexer rejects duplicate keys, the system address and known testnet
  addresses. Production API reads recheck cluster health using a cache of at
  most five seconds. A failed check returns HTTP 503.
- Compare the blocked addresses with the public program and web release files
  from the indexer checkout before every build.

  ```sh
  node scripts/check-testnet-addresses.cjs ../release-programs ../web-release
  ```

  If there are new addresses, review the output of the same command with
  `--print`, update `src/testnetAddresses.json` and rerun the check. Retain
  older testnet addresses.

## 4. Deploy

Follow `docs/production-hosting.md`, which wraps these commands in a systemd service. Keep the
digest and configuration of the running deployment. The commands by hand, on the host:

```sh
docker compose --env-file <environment-file> -f docker-compose.production.yml config --quiet
docker compose --env-file <environment-file> -f docker-compose.production.yml up -d
curl -fsS http://127.0.0.1:8788/api/indexer/v1/health
```

`config` without `--quiet` prints the RPC URL. Route `https://indexer.solswap.io` to
`127.0.0.1:8788` only after the health request succeeds.

## 5. Smoke check and evidence

From a checkout of the release commit, with dependencies installed:

```sh
export SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io
npm run smoke:production
```

When it passes, capture the payloads at once. The audit accepts only the fields
below and a health payload at most two minutes older than `smokePassedAt`:

```sh
node --input-type=module -e '
const base = process.env.SOLSWAP_INDEXER_BASE_URL + "/api/indexer/v1"
const pick = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]))
const read = async (path) => {
  const response = await fetch(base + path, { redirect: "error" })
  if (!response.ok) throw new Error(path + " answered " + response.status)
  return response.json()
}
const health = await read("/health")
const info = await read("/service-info")
console.log(JSON.stringify({
  smokePassedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  serviceInfo: {
    ...pick(info, ["schemaVersion", "serviceId", "ecosystem", "chainId", "network", "publicBaseUrl", "readOnly"]),
    endpoints: pick(info.endpoints, ["openapi"]),
  },
  healthInfo: pick(health, ["ok", "serviceId", "ecosystem", "chainId", "network", "genesisHash", "latestSlot", "syncedAt"]),
}, null, 2))'
```

Generate the template, fill it in with this output, the release commit, the image
digest, the deployment ID, `deployedAt`, `lastReviewed`, and the operator, then check
it:

```sh
npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json
DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT="$RELEASE_COMMIT" \
  bash ./scripts/audit-deployment-evidence.sh --require-ready \
  --evidence build/reports/production-deployment-evidence-template.json
```

Set the GitHub Actions repository variable `DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT` to
the release commit. A commit cannot contain its own hash, so without the variable CI
rejects every commit that holds ready evidence. Then copy the file over
`scripts/production-deployment-evidence.json` and merge it into `develop`.

## 6. Turn on the Solswap programs

After deploying the mainnet programs and creating the pool, add the program IDs,
`SS_MINT` and `XOR_MINT` to the environment file. Repeat steps 4 and 5 with a new
deployment ID. Compare the service's IDs with the deployed addresses.

```sh
curl -fsS https://indexer.solswap.io/api/indexer/v1/health
```

`capabilities.routePrograms`, `capabilities.modulePrograms`,
`capabilities.quoteMint` and `capabilities.spotMarket` must show every address you set. After
a launch with six programs the DLMM is the only program in the list. Open the portfolio of a wallet with known
positions. The web app gives up on a request after 4.5 seconds, so the first answer,
which is not cached, must arrive faster than that.

The release names the indexer as `https://indexer.solswap.io`: it is the `--indexer` option of
`deploy_mainnet.py` and replaces `CHANGE_ME_SORACLOUD_ROUTE_HOST` in the launch runbook. Keep that
placeholder until the owner has approved the address and the smoke check of step 5 has passed.
`smoke:spot` accepts no other address. All validators refuse SI, `test.solswap.io` and both
Soracloud routes, which serve testnet.

After the authorized deployment, compare the service at the applied release's
`releaseDefaults.indexerHttpEndpoint` with the reviewed launch artifact.

```sh
npm run smoke:spot -- ../release-programs/tmp/mainnet-deploy/program-ids.json
```

The default smoke first validates the applied program and mint records and
public HTTPS endpoints. The public RPC URL must be free of credentials, query
strings and fragments. It checks all seven launch mints, including the pinned
USDC and USDT addresses, and compares the indexer's routes, program IDs, mainnet
identity, freshness and SS/XOR pool with this release. After a launch with six
programs (`programSet` is `spot`) the indexer must name the DLMM and no other
program. After a full launch it must name four routes and six modules. `--artifact-only` runs just the offline comparison of the deployment
records. `--indexer-only` also checks the indexer's live health.

The full command verifies mainnet genesis and one finalized RPC snapshot.
It requires a live guardian, an active registry, a timelock, restricted pool
creation, the configured DLMM and a funded SS/XOR pool. It checks SPL mint
precision and the S3 and S3_LP authorities. Perps, options and primitives must
be explicitly disabled in the registry. After a launch with six programs the same holds
for every module except the DLMM and the treasury. The registry must obey the executor
account of the governance program. The smoke makes no changes on chain.

The command then checks all four public history routes. Use the pool from
`capabilities.spotMarket.pool` and the canonical mint addresses in the query.

| GET route | Content |
| --- | --- |
| `/api/indexer/v1/markets/{pool}/swaps` | Finalized DLMM fills, newest first |
| `/api/indexer/v1/accounts/{wallet}/swaps?marketKey={ssMint}::{xorMint}` | Finalized SS/XOR fills for this wallet |
| `/api/indexer/v1/markets/{pool}/liquidity` | LP events, live positions touched by this page and pool reserves |
| `/api/indexer/v1/accounts/{wallet}/liquidity` | The same pool page filtered to this wallet |

Use `nextBefore` as `before` until `hasMore` is false, even on pages with no
matches. Pages scan up to 16 signatures or the configured scan limit, whichever
is smaller. The wallet swap route scans the wallet's signatures. All other
pages scan the pool. Unfiltered wallet swaps retain the general multi-route
API. The provider must support finalized signature and parsed transaction
history for the requested range. The service has no independent archive.

Use the raw decimal strings and `baseDecimals` and `quoteDecimals` for accounting.
Fees and SS rewards include only growth already posted to the position's bins.
A closed position's range can be null if its opening instruction falls outside
the bounded lookup. Current positions, reserves and growth use one finalized
snapshot. A missing or contradictory required account, transaction or slot
returns HTTP 503. Never treat it as an empty balance.

Record the artifact hash, origin, observed slot and timestamp with the release.
Verify program bytes, the approved RPC provider and live end-to-end fills
independently. An empty history page alone cannot prove a trade or withdrawal.
The production smoke and deployment evidence of step 5 are separate gates.

## 7. Release PR, tag, and release

1. Work through `docs/release-checklist.md`.
2. Open the release PR from `develop` to `master` and merge it with a merge commit.
3. Confirm that the deployed image still matches `master`. This must print nothing:

   ```sh
   git fetch origin
   git diff --stat "$RELEASE_COMMIT" origin/master -- Dockerfile package.json package-lock.json tsconfig.json src
   ```

4. Tag the merge commit:

   ```sh
   git tag -a v<version> origin/master -m "Solswap indexer v<version>"
   git push origin v<version>
   ```

5. Run the production smoke check again.

If step 3 prints a file, build and deploy the merge commit and renew the evidence.

## Rollback

`docs/production-hosting.md` has the commands. Set `SOLSWAP_INDEXER_IMAGE_DIGEST` to the last
known-good digest, restore the environment that belonged to it, restart the service, and run
the smoke check.
Every release after this one can go back to this one.

The first release has no predecessor. If it fails, remove the Solswap
program IDs when only the Solswap endpoints are affected, which leaves the wallet
endpoints running. Otherwise take the address offline and prepare a hotfix. Do not point it
at a testnet deployment. The web app shows no indexed data while
the host is down; trading does not depend on it.
