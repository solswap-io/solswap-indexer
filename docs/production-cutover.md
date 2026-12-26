# Production Cutover

The ordered steps that take this repository from its open pull requests to a
tagged release on `https://si.soramitsu.io`. `docs/si-production.md` describes the
contract of that host, `docs/release-checklist.md` lists the gates, and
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

Keep this file on the host, outside the repository, readable only by the operator:

```sh
SOLSWAP_INDEXER_IMAGE_REPOSITORY=CHANGE_ME_IMAGE_REPOSITORY
SOLSWAP_INDEXER_IMAGE_DIGEST=CHANGE_ME_64_HEX_DIGEST
SOLSWAP_SOLANA_RPC_ENDPOINT=CHANGE_ME_MAINNET_RPC_URL
SOLSWAP_TRUSTED_PROXY_CIDRS=CHANGE_ME_PROXY_CIDR

# Add these lines in step 6, when the mainnet programs exist.
# BATCH_AUCTION_PROGRAM_ID=CHANGE_ME_BATCH_AUCTION_PROGRAM_ID
# DLMM_PROGRAM_ID=CHANGE_ME_DLMM_PROGRAM_ID
# RFQ_PROGRAM_ID=CHANGE_ME_RFQ_PROGRAM_ID
# STABLESWAP_PROGRAM_ID=CHANGE_ME_STABLESWAP_PROGRAM_ID
# FARMS_PROGRAM_ID=CHANGE_ME_FARMS_PROGRAM_ID
# PERPS_PROGRAM_ID=CHANGE_ME_PERPS_PROGRAM_ID
# OPTIONS_PROGRAM_ID=CHANGE_ME_OPTIONS_PROGRAM_ID
# PRIMITIVES_PROGRAM_ID=CHANGE_ME_PRIMITIVES_PROGRAM_ID
# COVER_PROGRAM_ID=CHANGE_ME_COVER_PROGRAM_ID
# LAUNCHPAD_PROGRAM_ID=CHANGE_ME_LAUNCHPAD_PROGRAM_ID
# XOR_MINT=CHANGE_ME_XOR_MINT
```

- The RPC provider must support JSON-RPC batches, `getProgramAccounts` with filters,
  and version 1 transactions. The public mainnet endpoint is rate-limited and only
  suits a first smoke check.
- `SOLSWAP_TRUSTED_PROXY_CIDRS` is the address of the TLS proxy as the container
  sees it. For a proxy on the same host that is the gateway of the Compose network.
  With a wrong value all clients share one rate limit.
- Leave `QUOTE_USD_RATE` out. It is a fixed USD price of one XOR that also applies to
  past trades, so it is wrong as soon as the price moves. Without it USD amounts are
  `null` and the web app shows XOR amounts only. The indexer has no price feed.
- Do not use the `indexer.env` that the deploy scripts of the programs repository
  generate as this file. Take the program IDs and `XOR_MINT` from it. Its
  `QUOTE_USD_RATE=1` is a placeholder that stops this service at startup, and it has
  no `STABLESWAP_PROGRAM_ID`.
- A program ID or mint that is not a valid key, such as a remaining placeholder,
  stops the service at startup, and the log names the variable.
- Never use testnet program IDs here. The service accepts any valid key and would
  report empty results for it.

## 4. Deploy

Keep the digest and configuration of the running deployment. Then, on the host:

```sh
docker compose --env-file <environment-file> -f docker-compose.production.yml config --quiet
docker compose --env-file <environment-file> -f docker-compose.production.yml up -d
curl -fsS http://127.0.0.1:8788/api/indexer/v1/health
```

`config` without `--quiet` prints the RPC URL. Route `https://si.soramitsu.io` to
`127.0.0.1:8788` only after the health request succeeds.

## 5. Smoke check and evidence

From a checkout of the release commit, with dependencies installed:

```sh
export SOLSWAP_INDEXER_BASE_URL=https://si.soramitsu.io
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

After the mainnet programs are deployed, add the program IDs and `XOR_MINT` to the
environment file and repeat steps 4 and 5; this is a new deployment ID. Compare the
IDs that the service uses with the ones that were deployed:

```sh
curl -fsS https://si.soramitsu.io/api/indexer/v1/health
```

`capabilities.routePrograms`, `capabilities.modulePrograms`, and
`capabilities.quoteMint` must show them all. Open the portfolio of a wallet with known
positions. The web app gives up on a request after 4.5 seconds, so the first answer,
which is not cached, must arrive faster than that.

The owner decides which indexer host the mainnet web app uses. Until then its mainnet
settings keep the placeholder `CHANGE_ME_SORACLOUD_ROUTE_HOST`. If the host is
`si.soramitsu.io`, the release manifest and validators of the web app must accept it
first.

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

Set `SOLSWAP_INDEXER_IMAGE_DIGEST` to the last known-good digest, restore the
environment that belonged to it, repeat the `up -d` command, and run the smoke check.
Every release after this one can go back to this one.

The first release has no known-good predecessor: the deployment it replaces reads
testnet and fails the smoke check. If the first release fails, remove the Solswap
program IDs when only the Solswap endpoints are affected, which leaves the wallet
endpoints running. Otherwise take the host offline and prepare a hotfix. Do not route
mainnet clients back to the old deployment. The web app shows no indexed data while
the host is down; trading does not depend on it.
