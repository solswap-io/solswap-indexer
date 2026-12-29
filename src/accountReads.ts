import type { PublicKey } from '@solana/web3.js'
import { setImmediate as nextTurn } from 'node:timers/promises'

export const MAX_ACCOUNTS_PER_READ = 100

type Page<T> = { keys: PublicKey[]; result: Promise<T[]> }

/** Combine reads arriving in one event-loop turn. Only share a request when
 * both the RPC method and the minimum slot agree. Keep each group of related
 * accounts together so they come from the same RPC snapshot. */
export class AccountReads<T extends object | null> {
  private readonly pending = new Map<number, Page<T>>()

  constructor(
    private readonly fetch: (keys: PublicKey[], minContextSlot: number) => Promise<T[]>,
    private readonly incomplete: string,
  ) {}

  async read(keys: PublicKey[], minContextSlot = 0): Promise<T[]> {
    if (!keys.length) return []
    if (keys.length > MAX_ACCOUNTS_PER_READ) throw new Error('too_many_accounts')
    let page = this.pending.get(minContextSlot)
    if (!page || page.keys.length + keys.length > MAX_ACCOUNTS_PER_READ) {
      const addresses: PublicKey[] = []
      const result = nextTurn().then(async () => {
        // A full page may have been superseded before this callback ran.
        if (this.pending.get(minContextSlot)?.keys === addresses) this.pending.delete(minContextSlot)
        const rows = await this.fetch(addresses, minContextSlot)
        if (!Array.isArray(rows) || rows.length !== addresses.length) throw new Error(this.incomplete)
        // An explicit null means absent. A sparse or truncated response must
        // fail the entire page before any caller can cache an apparent miss.
        for (const row of rows) {
          if (row !== null && (typeof row !== 'object' || Array.isArray(row))) throw new Error(this.incomplete)
        }
        return rows
      })
      page = { keys: addresses, result }
      this.pending.set(minContextSlot, page)
    }
    const start = page.keys.length
    const end = page.keys.push(...keys)
    const rows = await page.result
    return start === 0 && end === rows.length ? rows : rows.slice(start, end)
  }
}
