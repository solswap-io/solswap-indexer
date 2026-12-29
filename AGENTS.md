# AGENTS.md

## Repo Purpose

`solswap-indexer` is a Node.js 20+ TypeScript service that exposes read-only Solswap analytics for Solana. It normalizes on-chain activity into wallet swap history, spot position summaries, batch market candles, market overview data, pending batch intents, and the wallet portfolio and primitive-market views of the Solswap web app.

The service is intentionally stateless apart from a short in-memory cache. It reads Solana RPC data through `@solana/web3.js` and serves HTTP APIs with Fastify.

## Public Solana testnet

For the Bunny deployment on `test.solswap.io`, use the [testnet service](testnet/README.md). It persists SQLite state and runs the automatic order executor. Keep its build, state and signing boundary separate from the read-only service at the repository root. Do not use ChatGPT Sites.

## Project Structure

- `src/index.ts` starts the Fastify server, configures CORS headers, and registers the `/api/indexer/v1/*` routes.
- `src/config.ts` parses environment variables and converts configured program IDs and mints into `PublicKey` values.
- `src/indexerService.ts` contains the main RPC query, transaction parsing, caching, candle aggregation, route detection, and position summary logic.
- `src/batchAuction.ts` decodes Solswap batch auction accounts and derives batch epoch PDAs.
- `src/modulePositions.ts` holds the account layouts of wallet positions in farms, perps, options, primitives, cover, and launchpad.
- `src/primitives.ts` decodes primitive markets and instructions.
- `src/transactions.ts` reads instructions, token changes, and errors from parsed transactions.
- `src/solanaConnection.ts` fetches parsed transactions of every version, which web3.js 1.x cannot.
- `src/bytes.ts` contains the little-endian, base58, and Q64.64 readers.
- `src/models.ts` defines the public API response types.
- `src/scripts/smoke.ts` and `src/scripts/*-test.ts` are the tests that `npm test` runs.

Generated directories such as `dist/`, `node_modules/`, `output/`, and `.soracloud-taira/` are local artifacts and should not be committed.

## Commands

- Install dependencies: `npm install`
- Run the dev server: `npm run dev`
- Build TypeScript: `npm run build`
- Run the service from build output: `npm start`
- Run smoke tests: `npm test`

Before committing code changes, run:

```bash
npm run build -- --noEmit
npm test
```

## Configuration

Configuration is read from environment variables in `src/config.ts`. Important variables include:

- `PORT` and `HOST` for the HTTP listener.
- `SOLANA_RPC_ENDPOINT` for RPC access.
- `BATCH_AUCTION_PROGRAM_ID`, `DLMM_PROGRAM_ID`, `RFQ_PROGRAM_ID`, and `STABLESWAP_PROGRAM_ID` for route detection.
- `FARMS_PROGRAM_ID`, `PERPS_PROGRAM_ID`, `OPTIONS_PROGRAM_ID`, `PRIMITIVES_PROGRAM_ID`, `COVER_PROGRAM_ID`, and `LAUNCHPAD_PROGRAM_ID` for the portfolio.
- `XOR_MINT` and `QUOTE_USD_RATE` for quote asset and USD calculations.
- `ACCOUNT_SCAN_LIMIT`, `MARKET_SCAN_LIMIT`, `RPC_BATCH_SIZE`, `RPC_BATCH_CONCURRENCY`, `CACHE_TTL_MS`, and `CACHE_MAX_ENTRIES` for RPC scan and cache behavior.

When you add a variable, also name it in `docker-compose.production.yml`; otherwise the production container never sees it.
- `CORS_ALLOW_ORIGIN` for browser clients.

Do not commit real secrets or private RPC credentials. Use local `.env` files for machine-specific values.

## Development Notes

- Keep the API shape in `src/models.ts` aligned with route behavior in `src/index.ts`.
- Prefer extending `IndexerService` with small helpers over adding parsing logic directly to route handlers.
- Be careful with token amount math. Existing code uses parsed UI token amounts from Solana RPC, so precision-sensitive changes should be reviewed explicitly.
- Treat unknown or missing on-chain data as an empty/null response where the current API already does so.
- Account layouts and instruction tags must match the Solswap programs. `src/scripts/program-abi.json` holds samples from the programs' own `tests/fixtures/client_abi.json`; copy an entry again when its program changes. Read an address in a parsed transaction with `addressText`.
- Keep tests focused and fast. Add targeted tests when changing decoders, position math, or aggregation logic, and add new test files to `npm test` in `package.json`.
