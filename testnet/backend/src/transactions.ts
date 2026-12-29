import type { ParsedTransactionWithMeta, TokenBalance } from '@solana/web3.js'

import { decodeBase58 } from './bytes'

export type ProgramInstruction = {
  /** Unique within the transaction: the instruction, or `outer.inner` for a call it made. */
  position: string
  programId: string
  accounts: string[]
  data: Uint8Array
}

export type TokenChange = { mint: string; amount: bigint; decimals: number }

/** Parsed responses hold a key as text, as a PublicKey, or as an object around either. */
export function addressText(value: any): string | null {
  if (typeof value === 'string') return value
  if (typeof value?.toBase58 === 'function') return value.toBase58()
  return value?.pubkey == null ? null : addressText(value.pubkey)
}

/** The instructions of these programs, including the ones other programs called, in the order they ran. */
export function programInstructions(tx: ParsedTransactionWithMeta, programIds: ReadonlySet<string>): ProgramInstruction[] {
  const found: ProgramInstruction[] = []
  const collect = (instruction: any, position: string) => {
    const programId = addressText(instruction?.programId)
    if (!programId || !programIds.has(programId) || typeof instruction.data !== 'string') return
    found.push({
      position,
      programId,
      accounts: (instruction.accounts ?? []).map((account: unknown) => addressText(account) ?? ''),
      data: decodeBase58(instruction.data),
    })
  }
  tx.transaction.message.instructions.forEach((instruction, outer) => {
    collect(instruction, `${outer}`)
    for (const group of tx.meta?.innerInstructions ?? []) {
      if (group.index === outer) group.instructions.forEach((call, inner) => collect(call, `${outer}.${inner}`))
    }
  })
  return found
}

function tokenBalance(tx: ParsedTransactionWithMeta, balances: TokenBalance[] | null | undefined, account: string) {
  return balances?.find((balance) => addressText(tx.transaction.message.accountKeys[balance.accountIndex]) === account)
}

/** What a transaction did to one token account. Null when it does not list the account. */
export function tokenAccountChange(tx: ParsedTransactionWithMeta, account: string): TokenChange | null {
  const before = tokenBalance(tx, tx.meta?.preTokenBalances, account)
  const after = tokenBalance(tx, tx.meta?.postTokenBalances, account)
  const known = after ?? before
  if (!known) return null
  return {
    mint: known.mint,
    amount: BigInt(after?.uiTokenAmount.amount ?? 0) - BigInt(before?.uiTokenAmount.amount ?? 0),
    decimals: known.uiTokenAmount.decimals,
  }
}

/** The wallet that owns a token account. Null when the transaction does not list the account. */
export function tokenAccountOwner(tx: ParsedTransactionWithMeta, account: string): string | null {
  const { preTokenBalances, postTokenBalances } = tx.meta ?? {}
  return (tokenBalance(tx, postTokenBalances, account) ?? tokenBalance(tx, preTokenBalances, account))?.owner ?? null
}

/**
 * What a program moved from one token account to another. The balances of the two do not show
 * it when the same transaction also fills or closes one of them.
 */
export function tokenTransfer(tx: ParsedTransactionWithMeta, from: string, to: string): TokenChange | null {
  const calls = (tx.meta?.innerInstructions ?? []).flatMap(({ instructions }): any[] => instructions)
  const transfer = calls.find(({ program, parsed }) =>
    program === 'spl-token' && parsed?.type === 'transfer' && parsed.info.source === from && parsed.info.destination === to)
  const known = tokenAccountChange(tx, to) ?? tokenAccountChange(tx, from)
  return transfer && known ? { ...known, amount: BigInt(transfer.parsed.info.amount) } : null
}

/** A short, stable text for a failed transaction. Null for one that succeeded. */
export function transactionError(tx: ParsedTransactionWithMeta): string | null {
  const error = tx.meta?.err as any
  if (!error) return null
  const cause = Array.isArray(error.InstructionError) ? error.InstructionError[1] : error
  if (typeof cause === 'string') return cause
  if (typeof cause?.Custom === 'number') return `custom_program_error_${cause.Custom}`
  return Object.keys(cause ?? {})[0] ?? 'transaction_failed'
}
