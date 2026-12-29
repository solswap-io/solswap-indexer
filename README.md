# solswap-indexer

Solswap spot analytics indexer for Solana.

This service is a standalone read service that normalizes on-chain activity into
wallet-, chart-, and portfolio-friendly APIs for Fearless clients.

## What it serves
- Wallet swap history across Batch Swap, DLMM, and RFQ routes
- Read-only SOL, SPL Token, and Token-2022 wallet balances
- Wallet account state, transaction history, and token metadata
- Spot position summaries with avg entry and realized/unrealized P/L
- Batch market candles and market overview metrics
- Pending batch intents for a wallet + market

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

## Testnet trade history

Run the read-only Stats service with Node 22 or newer. The default deployment
directory is `../solswap/scripts`. You can pass another directory containing
`testnet_programs.json` and `testnet_mints.json` as the first argument.

```bash
npm run start:testnet
curl http://127.0.0.1:18789/api/indexer/v1/health
curl http://127.0.0.1:18789/api/indexer/v1/markets/59go3WQeFqBu2GFa6uKgtBuASqHLZys5a4Zfvwv36rrc/trades
```

This launcher binds to loopback, checks Solana testnet's genesis hash and
finalized slot, and reads the SPL mint decimals. It exposes health and
`GET /api/indexer/v1/markets/{batchMarket}/trades` for the configured SS, USDT
and USDC markets quoted in XOR. Each response identifies both the batch market
and the DLMM pool. Trades are newest first. Amounts and prices use token units.

On startup the service pages backward through finalized signatures for each
market and pool. It counts executed pool swaps and nonempty auction clearings.
An empty or pruned archive without verified creation records yields
`complete: false`. The first scan can take several minutes under public RPC
rate limits. Concurrent requests for one market share a scan. Health checks
and scans share cluster verification only while it is in progress. Signature
requests require an RPC context at least as recent as the verified finalized
slot and the route's last complete checkpoint slot, when available.

After a complete scan, each refresh checks the latest 32 signatures first and
pages back to the saved signature or verified market creation. Inconsistent
checkpoint metadata, out-of-order slots and repeated executions at the
checkpoint boundary stop the refresh without replacing the saved history.
The pool scan can reuse up to 32 finalized transactions from the batch scan.
Once a page reaches the checkpoint, the indexer can pair missing transactions
across cache hits while preserving signature order. It still requests at most
two transactions per batch and groups epoch reads across up to 32 transactions.
The transaction cache lasts for one refresh.

The service merges the two ordered histories, listing auction trades first
for equal slots. It caches encoded responses up to 2 MiB and can reuse the
trade array's JSON when only the sync time or stale flag changes. Larger
responses still include the full history. During a brief RPC outage the
service can return the last complete result for up to five minutes with
`stale: true` and the original `syncedAt`. A clock rollback past the scan
time forces a refresh and disables that fallback. History rebuilds on restart.

The production entry point and its mainnet identity checks are unchanged.

## Production Container
```bash
docker build -t si-indexer:release .
docker run --rm -p 8788:8788 si-indexer:release
```

The image defaults to the public read-only Solana mainnet RPC contract used by
`https://si.soramitsu.io`.

## Production Smoke
```bash
npm run smoke:production
SOLSWAP_INDEXER_BASE_URL=https://si.soramitsu.io npm run smoke:production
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

For `https://si.soramitsu.io` production deployment guidance, see
`docs/si-production.md`.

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
- `BATCH_AUCTION_PROGRAM_ID` (optional)
- `DLMM_PROGRAM_ID` (optional)
- `RFQ_PROGRAM_ID` (optional)
- `SS_MINT` (optional; used as the quote mint for avg entry / P&L)
- `QUOTE_USD_RATE` (default: `1`; USD conversion for the quote asset)
- `ACCOUNT_SCAN_LIMIT` (default: `150`)
- `MARKET_SCAN_LIMIT` (default: `250`)
- `CACHE_TTL_MS` (default: `15000`)
- `CORS_ALLOW_ORIGIN` (default: `*`)
- `TRUSTED_PROXY_CIDRS` (optional canonical, non-overlapping proxy IP/CIDR list)
- `HTTP_BODY_LIMIT_BYTES` (default: `65536`)
- `RATE_LIMIT_WINDOW_MS` (default: `60000`)
- `RATE_LIMIT_MAX` (default: `120`)
- `RATE_LIMIT_MAX_KEYS` (default: `20000`)
- `RATE_LIMIT_GLOBAL_WINDOW_MS` (default: `60000`)
- `RATE_LIMIT_GLOBAL_MAX` (default: `10000`)
- `RPC_RETRY_ATTEMPTS` (default: `3`)
- `RPC_RETRY_BASE_DELAY_MS` (default: `250`)
- `RPC_TIMEOUT_MS` sets the per-attempt mainnet RPC deadline in milliseconds and defaults to `15000`.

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
- The mainnet service keeps up to 512 completed results per process and evicts
  the least recently used first. `CACHE_TTL_MS=0` disables result storage.
  Concurrent requests can still share work. Wallet swap filters share one scan
  per wallet. Spot position summaries expire with that same scan. Candle
  intervals, limits and the overview share one scan per market. The candle
  scan skips transaction detail requests for signatures marked as failed.
  Each interval builds only the requested number of nonempty candles.
  Larger requests extend that interval from the same scan. The overview
  uses the latest 48 nonempty hourly candles. Callers receive separate
  copies of candles, overviews and pending intents.
- A short first page of wallet transactions can use a concurrent full scan
  of the same wallet at the same minimum slot. The short page keeps its own
  limit and cursor. Requests for older pages remain separate. An isolated
  short request never asks for extra signatures. Shared reads validate the
  full RPC page before returning a prefix and discard temporary balance
  totals when the readers finish. Swap results are copied before returning
  so callers cannot change the cost basis used by later position queries.
- When all three swap route programs are unset, swaps and spot positions
  still check the cluster on a cache miss. They return empty results without
  requesting wallet signatures or transaction details.
- Wallet transactions, swaps and candles share overlapping RPC reads by
  signature while those reads are in progress. The service discards parsed
  transactions after processing. It rejects duplicate signatures, incomplete
  batches and conflicts with the requested signature, slot, block time or execution status.
  If a transaction omits its block time, the signature time also applies to
  swaps, positions and market candles.
  An explicit RPC `null` still produces a wallet history entry with no details.
- Wallet balances, account state and transaction history reject negative,
  fractional or unsafe JavaScript integers for lamport amounts. This includes
  values above `Number.MAX_SAFE_INTEGER`, where precision can be lost during RPC parsing.
  An unsafe numeric `rentEpoch` is reported as `null` to avoid publishing a
  rounded epoch as an exact string.
- A balance read can take its lamports from an active state request for
  the same wallet at the same minimum slot. An explicit null account means
  zero lamports. If the state read fails, both readers can retry. A balance
  request on its own still uses `getBalance`, even if a completed state
  response is cached.
- Direct TypeScript callers share frozen health, wallet state, balance and
  mint records, including fee schedules and hook details. Asset lists and
  metadata batches have their own arrays of these read-only records. HTTP
  clients receive ordinary JSON.
- Metadata batches preserve the first occurrence of each mint. Up to 100
  uncached mints from single or batch requests in the same event-loop turn
  share one RPC read. A missing response row or invalid context slot fails
  that read. An explicit RPC `null` at a valid slot means the mint does
  not exist. Invalid supplies and decimals cannot be cached as missing data.
- Concurrent pending-intent requests for a market share its live auction
  window and can join a chart's in-flight configuration read. A later
  intent cache miss checks the window again even when the chart is cached.
  Wallets with the same minimum slot can share an account read, with each
  wallet's adjacent epochs kept together.
- Market overviews and cluster health checks can share an in-flight slot
  request. A new overview always needs a live slot. Market and epoch
  accounts are read in separate groups of at most 100 with the same
  minimum slot. The service requests only the bytes needed by each auction
  decoder. Epoch selection cannot precede the market configuration snapshot.
- Wallet APIs are read-only. Transaction simulation and broadcast must use the
  wallet's configured Solana RPC endpoint directly.
- Mainnet wallet reads verify the cluster before sending wallet addresses or
  wallet-derived intent addresses. Cluster checks are cached for up to five seconds.
- Wallet-facing amounts are raw integer strings. UI amount strings are derived
  display helpers and must not be used for accounting.
- Mainnet RPC calls use one retry budget including the first attempt. The
  indexer uses exponential backoff for transient failures and honors
  `Retry-After` up to five seconds. Longer cooldowns end the current read.
  Configure the final RPC endpoint directly because redirects are disabled.
- Forwarded client addresses are honored only from explicitly trusted proxy
  CIDRs; `docker-compose.production.yml` publishes the hardened runtime on
  loopback only.
- Wallet swap history is inferred from parsed token balance deltas for transactions routed through configured Batch/DLMM/RFQ program IDs.
- Market candles and overview are currently implemented for Batch markets using vault deltas and epoch state.
- Set `BATCH_AUCTION_PROGRAM_ID` to check Batch account ownership. Candle data
  requires both balances for each vault. The indexer rejects invalid or
  duplicate balance indices and inconsistent decimals for a vault within
  a scan. Swap and candle calculations subtract raw token amounts before
  converting the changes to display units. Vault amounts with at most 15
  digits each fit exactly in JavaScript integers. Larger amounts use bigint
  subtraction before conversion, preserving small changes on large balances.
- USD values are derived from `QUOTE_USD_RATE`; when SS is the quote asset, the default is `1`.

## Local executable-line coverage

Run `npm run test:coverage` to execute all local test programs with Istanbul counters placed in the original TypeScript AST. The 80% gate includes every production module under `src/`, including operational scripts, with unloaded modules seeded at zero. Test programs (`src/scripts/*-test.ts` and `src/scripts/smoke.ts`), type-only declarations, dependencies and generated output are excluded from executable lines. Full line and branch reports, source inventory and SHA-256 hashes are saved in `coverage/`.
