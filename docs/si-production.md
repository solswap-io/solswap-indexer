# Production Service Contract

This service is the read-only Solana and Solswap indexer. Production is
`https://indexer.solswap.io`. It is not deployed yet.

`si.soramitsu.io` is the name of the service in `serviceId`, called SI below. The web release and
Fearless Wallet compare that name. It is not the address of production: the host
`https://si.soramitsu.io` serves testnet and other products, and every release check refuses it.

## Required Public Contract

- `GET /api/indexer/v1/health` must return a Solswap health payload with `ok=true`.
- `GET /api/indexer/v1/service-info` must identify `si.soramitsu.io`,
  `solana`, and `solana:mainnet`.
- `GET /api/indexer/v1/openapi.json` must expose the `Solswap Indexer API`
  contract. `GET /openapi.json` remains a compatibility alias.
- Wallet read endpoints must stay publicly reachable:
  - `/api/indexer/v1/accounts/{wallet}/balances`
  - `/api/indexer/v1/accounts/{wallet}/assets`
  - `/api/indexer/v1/accounts/{wallet}/state`
  - `/api/indexer/v1/accounts/{wallet}/txs`
  - `/api/indexer/v1/tokens/{mint}/metadata`
  - `/api/indexer/v1/tokens/metadata`
- Solswap analytics endpoints must stay publicly reachable:
  - `/api/indexer/v1/accounts/{wallet}/swaps`
  - `/api/indexer/v1/accounts/{wallet}/liquidity`
  - `/api/indexer/v1/markets/{marketAddress}/swaps`
  - `/api/indexer/v1/markets/{marketAddress}/liquidity`
  - `/api/indexer/v1/accounts/{wallet}/spot-positions`
  - `/api/indexer/v1/accounts/{wallet}/pending-intents`
  - `/api/indexer/v1/markets/{marketAddress}/candles`
  - `/api/indexer/v1/markets/{marketAddress}/overview`
- The Solswap web app also needs `capabilities` in the health payload and:
  - `/api/indexer/v1/accounts/{wallet}/portfolio`
  - `/api/indexer/v1/accounts/{wallet}/primitives`
  - `/api/indexer/v1/accounts/{wallet}/primitives/history`
  - `/api/indexer/v1/primitives/markets`
  - `/api/indexer/v1/primitives/markets/{marketAddress}/overview`
  - `/api/indexer/v1/primitives/markets/{marketAddress}/history`
- SI is read-only. Transaction simulation and broadcast must use wallet-configured
  Solana RPC endpoints, not SI.

## Current Production Identity/Configuration Blocker

No deployment has the mainnet identity. `indexer.solswap.io` has no DNS record.
The host `si.soramitsu.io`, which earlier evidence named, still answered from testnet on
2026-12-31: its health payload names `https://api.testnet.solana.com` and
`GET /api/indexer/v1/service-info` returns 404. Production therefore stays blocked by
`production-mainnet-identity-config-mismatch`. Deploy this repository's current mainnet
identity contract, in the order given in `docs/production-cutover.md`, before setting
`releaseEnabled` to `true`.

The smoke check must continue to reject a future routing regression. A health
payload containing TON-only fields such as `lastMasterSeqno`, or an OpenAPI
title of `TONSWAP Indexer API`, means the host is misrouted.

Do not integrate wallets against the service until the production smoke check passes.

## Recommended Environment

```sh
HOST=0.0.0.0
PORT=8788
SOLANA_RPC_ENDPOINT=https://api.mainnet-beta.solana.com
CORS_ALLOW_ORIGIN=*
TRUSTED_PROXY_CIDRS=172.31.88.1
HTTP_BODY_LIMIT_BYTES=65536
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=120
RATE_LIMIT_MAX_KEYS=20000
RATE_LIMIT_GLOBAL_WINDOW_MS=60000
RATE_LIMIT_GLOBAL_MAX=10000
RPC_RETRY_ATTEMPTS=3
RPC_RETRY_BASE_DELAY_MS=500
LOG_LEVEL=info
```

Configure the Solswap program IDs, `XOR_MINT` and `SS_MINT` once the mainnet
programs and pool are deployed. See [production cutover](production-cutover.md).
The wallet-only service omits `capabilities.spotMarket`. Dedicated SS/XOR
market and liquidity routes then return HTTP 503. See [production hosting](production-hosting.md)
for the limits of the public mainnet RPC endpoint and of the free providers.

Treat the complete `SOLANA_RPC_ENDPOINT` as a secret-capable value. URL
userinfo and fragments are rejected, while provider paths/query parameters are
allowed for authenticated RPC services and therefore must never appear in
public health payloads, startup logs, or deployment evidence.

## Container Contract

Build the production image from this repo root:

```sh
docker build -t solswap-indexer:release .
```

The production Compose contract requires an immutable image reference, reviewed
mainnet RPC URL, and the exact canonical, non-overlapping CIDRs of the local TLS
proxy. It binds only to loopback and applies a read-only filesystem, dropped
capabilities, `no-new-privileges`, limits for memory, CPU, PIDs and logs, and a no-exec
tmpfs:

```sh
export SOLSWAP_INDEXER_IMAGE_REPOSITORY=registry.example/solswap-indexer
export SOLSWAP_INDEXER_IMAGE_DIGEST=<reviewed-64-hex-digest>
export SOLSWAP_SOLANA_RPC_ENDPOINT=https://api.mainnet-beta.solana.com
export SOLSWAP_TRUSTED_PROXY_CIDRS=172.31.88.1
docker compose -f docker-compose.production.yml config
docker compose -f docker-compose.production.yml up -d
```

For an equivalent one-container run, retain those runtime restrictions:

```sh
docker run --rm --read-only --init --user node --cap-drop ALL \
  --security-opt no-new-privileges=true --pids-limit 128 --memory 512m --cpus 1 \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
  -p 127.0.0.1:8788:8788 \
  -e SOLANA_RPC_ENDPOINT=https://api.mainnet-beta.solana.com \
  -e CORS_ALLOW_ORIGIN=* \
  -e TRUSTED_PROXY_CIDRS=172.17.0.1 \
  -e RATE_LIMIT_MAX=120 \
  solswap-indexer:release
```

The checked-in `Dockerfile` defaults to the public read-only Solana mainnet
configuration. The container only sees the variables that
`docker-compose.production.yml` names.

Forwarding headers are ignored unless the immediate proxy matches
`TRUSTED_PROXY_CIDRS`. Per-client state is bounded by `RATE_LIMIT_MAX_KEYS`, and
the global rate bucket remains effective when source identities rotate.

## Preflight

Run before promoting a `master` build:

```sh
npm ci
npm test
npm run build
npm audit --omit=dev
```

## Smoke Checks

After the mainnet identity/configuration deployment is updated:

```sh
npm run smoke:production
SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production
```

The smoke check validates API identity and required wallet/OpenAPI paths. The
health handler performs live `getGenesisHash` and `getSlot` RPC calls and fails
closed unless the observed genesis hash is the immutable Solana mainnet-beta
hash `5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d`, the slot is positive, and
`syncedAt` is no older than 120 seconds. This binds the production claim to the
RPC cluster instead of trusting `chainId=solana:mainnet` labels or provider
hostnames. The smoke refuses redirects, redacts secret-like diagnostics,
accepts only exact JSON media types, applies a 10-second request deadline, and
caps decoded responses at 1 MiB. It must fail for a testnet deployment and for an address
that is accidentally routed to the TON indexer.

Deployment evidence is tracked in
`scripts/production-deployment-evidence.json`. Keep it blocked until the Docker
image digest, deployment ID, current release commit, exact smoke command,
operator, and UTC smoke timestamp are recorded together with the production
`/api/indexer/v1/service-info` identity payload observed by the smoke check, and
`npm run audit:deployment-evidence -- --require-ready` passes. The ready audit
compares the evidence commit with the local checkout `HEAD`; set
`DEPLOYMENT_EVIDENCE_EXPECTED_COMMIT` only when release tooling is validating a
specific tagged commit.
Generate a fill-in-ready evidence template before recording the live result:

```sh
npm run test:deployment-evidence-template
npm run generate:deployment-evidence-template -- --output build/reports/production-deployment-evidence-template.json
```
