import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import type { Config } from '../config'
import { IndexerService } from '../indexerService'
import { SolanaConnection } from '../solanaConnection'

const WALLET = '6dFZf4qLcfQyL4vYQX8HfdvxSq3A3zxkfbYSQ1idMCyY'
const PROGRAM = 'BPFLoaderUpgradeab1e11111111111111111111111'

type Call = { id: string; method: string; params: any[] }

/** An RPC node on a local port, so that requests and responses pass through web3.js itself. */
async function withRpc(
  answer: (call: Call) => object,
  run: (endpoint: string, batches: Call[][]) => Promise<void>,
) {
  const batches: Call[][] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      const parsed = JSON.parse(body) as Call | Call[]
      const reply = (call: Call) => ({ jsonrpc: '2.0', id: call.id, ...answer(call) })
      if (Array.isArray(parsed)) batches.push(parsed)
      response.setHeader('content-type', 'application/json')
      // Batches are answered backwards, which JSON-RPC allows.
      response.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(reply).reverse() : reply(parsed)))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, batches)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

const transaction = (signature: string, version: number | 'legacy') => ({
  slot: 7,
  blockTime: 70,
  version,
  transaction: {
    signatures: [signature],
    message: {
      accountKeys: [{ pubkey: WALLET, signer: true, writable: true, source: 'transaction' }],
      instructions: [{ programId: PROGRAM, accounts: [WALLET], data: '2' }],
      recentBlockhash: PROGRAM,
      ...(version === 1 ? { transactionConfig: { computeUnitLimit: 1_400_000, heapSize: null } } : {}),
    },
  },
  meta: { err: null, fee: 5000, innerInstructions: [], preBalances: [9000], postBalances: [4000], preTokenBalances: [], postTokenBalances: [] },
})

test('transactions of every version are read, in the order they were asked for', async () => {
  const versions = { first: 1, second: 0, third: 'legacy' } as const
  await withRpc(({ params: [signature] }) => ({
    result: signature in versions ? transaction(signature, versions[signature as keyof typeof versions]) : null,
  }), async (endpoint, batches) => {
    const connection = new SolanaConnection(endpoint, 'confirmed')
    const found = await connection.getParsedTransactions(['first', 'pruned', 'second', 'third'])
    assert.deepEqual(found.map((tx) => tx?.version ?? null), [1, null, 0, 'legacy'])
    assert.equal(batches.length, 1)
    assert.deepEqual(batches[0][0].params, ['first', { commitment: 'confirmed', encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 }])
    assert.deepEqual(await connection.getParsedTransactions([]), [])
    assert.equal(batches.length, 1, 'Nothing to ask for needs no request')
  })
})

test('wallet history includes version 1 transactions and outlasts a rate limit inside a batch', async () => {
  let refusals = 1
  await withRpc(({ method, params: [signature] }) => {
    if (method === 'getSignaturesForAddress') {
      return { result: [{ signature: 'first', slot: 7, err: null, memo: null, blockTime: 70 }] }
    }
    if (refusals > 0) {
      refusals -= 1
      return { error: { code: 429, message: 'Too many requests for a specific RPC call' } }
    }
    return { result: transaction(signature, 1) }
  }, async (endpoint, batches) => {
    const config = { rpcEndpoint: endpoint, accountScanLimit: 5, marketScanLimit: 5, rpcBatchSize: 5, rpcBatchConcurrency: 1,
      cacheTtlMs: 0, cacheMaxEntries: 5, rpcRetryAttempts: 2, rpcRetryBaseDelayMs: 0, quoteUsdRate: null } as Partial<Config> as Config
    const { transactions } = await new IndexerService(config).getWalletTransactions(WALLET, null, 5)
    assert.equal(batches.length, 2)
    assert.deepEqual(transactions.map((tx) => [tx.signature, tx.feeLamports, tx.nativeBalanceChangeLamports, tx.programIds]),
      [['first', '5000', '-5000', [PROGRAM]]])
  })
})

test('a refused request is retried only as often as RPC_RETRY_ATTEMPTS says', async () => {
  let requests = 0
  const server = createServer((_request, response) => {
    requests += 1
    response.writeHead(429, { 'content-type': 'text/plain' }).end('Too many requests')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const config = { rpcEndpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, accountScanLimit: 5,
      marketScanLimit: 5, rpcBatchSize: 5, rpcBatchConcurrency: 1, cacheTtlMs: 0, cacheMaxEntries: 5, rpcRetryAttempts: 3,
      rpcRetryBaseDelayMs: 0, quoteUsdRate: null } as Partial<Config> as Config
    await assert.rejects(new IndexerService(config).getWalletTransactions(WALLET, null, 5), /getSignaturesForAddress_failed_after_3_attempts/)
    assert.equal(requests, 3)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('an RPC error is reported and never read as a missing transaction', async () => {
  await withRpc(() => ({ error: { code: -32015, message: 'Transaction version (2) is not supported' } }), async (endpoint) => {
    await assert.rejects(new SolanaConnection(endpoint, 'confirmed').getParsedTransactions(['first']), /version \(2\) is not supported/)
  })
})
