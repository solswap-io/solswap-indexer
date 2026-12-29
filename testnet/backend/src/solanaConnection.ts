import {
  Connection,
  SolanaJSONRPCError,
  type GetVersionedTransactionConfig,
  type ParsedTransactionWithMeta,
} from '@solana/web3.js'

/** The newest transaction format this service can read. Its parsed form has the same fields as version 0. */
export const MAX_TRANSACTION_VERSION = 1

type BatchResponse = {
  result?: ParsedTransactionWithMeta | null
  error?: { code: number; message: string; data?: unknown }
}

/**
 * web3.js 1.x refuses every response that holds a version 1 transaction, whatever
 * `maxSupportedTransactionVersion` says, so one such transaction would hide the whole
 * history of its wallet. This reads the parsed responses without that check, which also
 * leaves the addresses in them as text: read them with `addressText`.
 */
export class SolanaConnection extends Connection {
  override async getParsedTransactions(
    signatures: string[],
    options: GetVersionedTransactionConfig = {},
  ): Promise<Array<ParsedTransactionWithMeta | null>> {
    if (signatures.length === 0) return []
    const { _rpcBatchRequest: request } = this as unknown as {
      _rpcBatchRequest(calls: Array<{ methodName: string; args: unknown[] }>): Promise<BatchResponse[]>
    }
    const responses = await request(signatures.map((signature) => ({
      methodName: 'getTransaction',
      args: [signature, {
        commitment: options.commitment ?? this.commitment,
        encoding: 'jsonParsed',
        maxSupportedTransactionVersion: MAX_TRANSACTION_VERSION,
      }],
    })))
    if (!Array.isArray(responses)) throw new Error('RPC endpoint did not answer a batch request with a batch')

    // A server may answer the calls of a batch in any order.
    const found = new Map<string, ParsedTransactionWithMeta>()
    for (const { error, result } of responses) {
      if (error) throw new SolanaJSONRPCError(error, 'failed to get transactions')
      if (result) found.set(result.transaction.signatures[0], result)
    }
    return signatures.map((signature) => found.get(signature) ?? null)
  }
}
