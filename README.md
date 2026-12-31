# solswap-indexer

Solswap analytics indexer for Solana.

This service is a standalone read service that normalizes on-chain activity into
wallet-, chart-, and portfolio-friendly APIs for Fearless clients and the Solswap
web app.

## What it serves
- Wallet swap history across Batch Swap, DLMM, RFQ, and Stableswap routes
- Read-only SOL, SPL Token, and Token-2022 wallet balances
- Wallet account state, transaction history, and token metadata
- Spot position summaries with avg entry and realized/unrealized P/L
- Batch market candles and market overview metrics
- Pending batch intents of a wallet, in one market or in all
- A wallet portfolio: spot, farms, perps, options, primitives, cover, and launchpad
- Primitive markets, their overview, and paged activity by wallet or by market

## Requirements
- Node.js 20+

## Setup
```bash
npm install
```

## Run
```bash
npm run dev
```

## Build
```bash
npm run build
npm start
```

## Local Solana testnet

For a fresh testnet release, pass the directory containing the public
`program-ids.json` and `mints.json` from the programs repository.

```bash
npm run build
npm run start:testnet -- ../solswap/docs/deployments/testnet-2026-12-26
curl http://127.0.0.1:18788/api/indexer/v1/health
```

This read-only launcher binds to loopback on port 18788. It checks the public
Solana testnet genesis hash and slot before listening, identifies itself as
`solswap-indexer-testnet`, and uses the deployment's XOR mint with USD pricing
disabled. Use a clean shell with no production overrides. No signer is needed.
For a local web build, set `VITE_INDEXER_HTTP_ENDPOINT=http://127.0.0.1:18788`.
Leave that value unset for a public testnet site.

The production entry point, `npm start`, still requires mainnet for SI health.
No environment setting selects the testnet launcher.

## Production Container
```bash
docker build -t solswap-indexer:release .
docker run --rm -p 8788:8788 solswap-indexer:release
```

The image defaults to the public read-only Solana mainnet RPC. Production is
`https://indexer.solswap.io`, which is not deployed yet.

## Production Smoke
```bash
npm run smoke:production
SOLSWAP_INDEXER_BASE_URL=https://indexer.solswap.io npm run smoke:production
```

The smoke check verifies that the target host serves the Solswap API contract,
not another indexer service. SI health performs live `getGenesisHash` and
`getSlot` RPC calls and only reports healthy for the immutable Solana
mainnet-beta genesis hash, a positive slot, and a fresh `syncedAt`; a testnet RPC
cannot become production merely by changing labels. Requests refuse redirects,
redact secret-like diagnostics, time out after 10 seconds, and reject decoded
response bodies above 1 MiB. The bounded diagnostic overrides are
`SOLSWAP_INDEXER_SMOKE_TIMEOUT_MS`,
`SOLSWAP_INDEXER_SMOKE_MAX_RESPONSE_BYTES`, and
`SOLSWAP_INDEXER_SMOKE_MAX_HEALTH_AGE_SEC` (hard maxima: 60 seconds, 5 MiB, and
one hour).

For the production contract, see `docs/si-production.md`. For the server, its cost and the
installation, see `docs/production-hosting.md`. For the ordered steps of a production
release, see `docs/production-cutover.md`.

## Configuration

Explicit numeric, Solana public-key, and RPC endpoint values are validated
fail-closed. Invalid values abort startup with the affected variable named in
the diagnostic instead of silently using a default. The public SI identity is
mainnet-only, so the known Solana devnet and testnet RPC endpoints are rejected.
RPC URL userinfo and fragments are rejected. Provider-specific paths and query
parameters may contain credentials, so the configured RPC URL is never returned
by public health responses or written to startup logs.
Environment variables:
- `PORT` (default: `8788`)
- `HOST` (default: `0.0.0.0`)
- `SOLANA_RPC_ENDPOINT` (default: `https://api.mainnet-beta.solana.com`)
- `PUBLIC_BASE_URL` (default: `https://indexer.solswap.io`; the address in service-info. The
  only other accepted value is `https://si.soramitsu.io`, for the deployment of Fearless Wallet)
- `BATCH_AUCTION_PROGRAM_ID`, `DLMM_PROGRAM_ID`, `RFQ_PROGRAM_ID`,
  `STABLESWAP_PROGRAM_ID` (optional; each enables one spot route)
- `FARMS_PROGRAM_ID`, `PERPS_PROGRAM_ID`, `OPTIONS_PROGRAM_ID`,
  `PRIMITIVES_PROGRAM_ID`, `COVER_PROGRAM_ID`, `LAUNCHPAD_PROGRAM_ID` (optional;
  each enables one portfolio section, which otherwise reports `unconfigured`)
- `XOR_MINT` (optional; the quote mint of every market, needed for entry prices and
  P/L)
- `SS_MINT` enables finalized SS/XOR history. It requires `DLMM_PROGRAM_ID`,
  `XOR_MINT` and a matching mainnet pool. The service reads decimal precision
  from each mint. See [production cutover](docs/production-cutover.md) for the
  market and wallet routes.
- `QUOTE_USD_RATE` (optional; a fixed USD price of one XOR. USD values are `null`
  without it. Startup fails for `1`, the placeholder of the Solswap deploy script)
- `ACCOUNT_SCAN_LIMIT` (default: `150`; maximum: `1000`)
- `MARKET_SCAN_LIMIT` (default: `250`; maximum: `1000`)
- `RPC_BATCH_SIZE` (default: `50`; transactions per JSON-RPC batch)
- `RPC_BATCH_CONCURRENCY` (default: `2`; parallel requests for one answer)
- `CACHE_TTL_MS` (default: `15000`)
- `CACHE_MAX_ENTRIES` (default: `512`; the oldest answers are dropped first)
- `CORS_ALLOW_ORIGIN` (default: `*`)
- `TRUSTED_PROXY_CIDRS` (optional canonical, non-overlapping proxy IP/CIDR list)
- `HTTP_BODY_LIMIT_BYTES` (default: `65536`)
- `RATE_LIMIT_WINDOW_MS` (default: `60000`)
- `RATE_LIMIT_MAX` (default: `120`)
- `RATE_LIMIT_MAX_KEYS` (default: `20000`)
- `RATE_LIMIT_GLOBAL_WINDOW_MS` (default: `60000`)
- `RATE_LIMIT_GLOBAL_MAX` (default: `10000`)
- `RPC_RETRY_ATTEMPTS` (default: `3`)
- `RPC_RETRY_BASE_DELAY_MS` (default: `500`; doubles after each attempt, so the default waits
  outlast a provider limit that counts per second)

## API
- `GET /api/indexer/v1/health`
- `GET /api/indexer/v1/service-info`
- `GET /api/indexer/v1/accounts/:wallet/balances`
- `GET /api/indexer/v1/accounts/:wallet/assets`
- `GET /api/indexer/v1/accounts/:wallet/state`
- `GET /api/indexer/v1/accounts/:wallet/txs?before=...&limit=50`
- `GET /api/indexer/v1/tokens/:mint/metadata`
- `POST /api/indexer/v1/tokens/metadata` with `{ "mints": ["..."] }`
- `GET /api/indexer/v1/accounts/:wallet/swaps`
- `GET /api/indexer/v1/accounts/:wallet/spot-positions`
- `GET /api/indexer/v1/accounts/:wallet/pending-intents?marketAddress=...`
- `GET /api/indexer/v1/accounts/:wallet/portfolio`
- `GET /api/indexer/v1/accounts/:wallet/primitives`
- `GET /api/indexer/v1/accounts/:wallet/primitives/history?before=...&limit=50&market=...`
- `GET /api/indexer/v1/primitives/markets`
- `GET /api/indexer/v1/primitives/markets/:marketAddress/overview`
- `GET /api/indexer/v1/primitives/markets/:marketAddress/history?before=...&limit=50`
- `GET /api/indexer/v1/markets/:marketAddress/candles?interval=1h&limit=120`
- `GET /api/indexer/v1/markets/:marketAddress/overview`
- `GET /api/indexer/v1/openapi.json`
- `GET /openapi.json` (compatibility alias)
- `GET /docs`
- `GET /api/indexer/v1/metrics`

Token metadata responses include additive Token-2022 extension hints:
`extensions`, `transferFeeConfig`, and `transferHook`. `transferHook` includes
the standard ExtraAccountMetaList PDA when the hook program id is available.
Wallet clients use these fields to require transfer-fee acknowledgement and
transfer-hook extra-account resolution before constructing Token-2022 sends.

## Notes
- Wallet APIs are read-only. Transaction simulation and broadcast must use the
  wallet's configured Solana RPC endpoint directly.
- Wallet-facing amounts are raw integer strings. UI amount strings are derived
  display helpers and must not be used for accounting.
- Solana RPC reads use bounded retry with exponential backoff for transient
  timeout, 429, and 5xx-style failures.
- Forwarded client addresses are honored only from explicitly trusted proxy
  CIDRs; `docker-compose.production.yml` publishes the hardened runtime on
  loopback only.
- The RPC provider must support JSON-RPC batches, `getProgramAccounts` with filters,
  and version 1 transactions.
- Swap history contains the swap instructions of the configured programs. A batch
  trade is recorded when it is claimed, and an RFQ trade when it settles, for the
  maker and the requester.
- A wallet's history holds the transactions that list the wallet. A primitive position
  that another wallet liquidates or deleverages appears in the history of its market,
  which names both wallets.
- History, entry prices, and P/L cover the last `ACCOUNT_SCAN_LIMIT` transactions of
  a wallet. Tokens sold without a known cost do not count as profit.
- Market candles and overview cover Batch markets and come from cleared epochs. The
  epoch totals count only the orders that traded.

## Local executable-line coverage

Run `npm run test:coverage` to execute all local test programs with Istanbul counters placed in the original TypeScript AST. The 80% gate includes every production module under `src/`, including operational scripts, with unloaded modules seeded at zero. Test programs (`src/scripts/*-test.ts` and `src/scripts/smoke.ts`), type-only declarations, dependencies and generated output are excluded from executable lines. Full line and branch reports, source inventory and SHA-256 hashes are saved in `coverage/`.
