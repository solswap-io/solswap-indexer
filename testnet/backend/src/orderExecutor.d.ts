import type { HistoryDB } from './poolHistory'
export declare function advance(db: HistoryDB | undefined, secret: string | undefined, pairs: {
  tokenSymbol:string, tokenMint:string, xorSymbol:string, xorMint:string, pool:string,
}[]): Promise<{status:string;signature?:string}>
