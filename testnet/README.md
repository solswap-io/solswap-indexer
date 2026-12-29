# Solswap testnet indexer and execution service

This directory holds the Node 24 service for the public Solana testnet app at
[test.solswap.io](https://test.solswap.io/#/trade/swap). It is independent of the
Fastify service at the repository root. The API serves finalized history and
checks for eligible limit and scheduled orders every 30 seconds without a browser.

## Build and test

Check out the matching `testnet/bunny-orders` branch of `solswap_web` next to
`solswap-indexer`. The frontend repository requires project access. Use its
locked dependencies with Node 22. Run these commands from `testnet/backend`
with Node 24.

```sh
npm ci
node deployment/sync-orders.cjs ../../../solswap_web
npm run build
npm test
```

The sync step compiles the same account decoder and fill instructions the
wallet uses into `src/orderCore.js`. Regenerate it after changes to the
corresponding client code. In the assembled release the client path is
`../web`. The tests run without an executor credential.

## Operations

Use Bunny for testnet releases. Do not deploy to ChatGPT Sites. Keep
the on-chain escrow, rate limits, genesis check, signer isolation, SQLite
lease and expected part number checks intact. The browser may request a scan
but it cannot choose the signing inputs. The scheduler must keep running
when all tabs close. Use GET `/api/orders/health` for read-only diagnostics.
POST `/api/orders/advance` may cause a transaction.

Keep private deployment scripts, credentials, generated bundles and SQLite
databases outside this repository. The private Solswap programs repository
holds the matched release revisions and packaging under `deploy/bunny-testnet/`.
