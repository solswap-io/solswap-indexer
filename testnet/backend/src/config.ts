import { PublicKey } from '@solana/web3.js'
import data from '../deployment/testnet.json'

export type Config = {
  host: string
  port: number
  rpcEndpoint: string
  batchAuctionProgramId: PublicKey | null
  dlmmProgramId: PublicKey | null
  rfqProgramId: PublicKey | null
  stableswapProgramId: PublicKey | null
  farmsProgramId: PublicKey | null
  perpsProgramId: PublicKey | null
  optionsProgramId: PublicKey | null
  primitivesProgramId: PublicKey | null
  coverProgramId: PublicKey | null
  launchpadProgramId: PublicKey | null
  /** Every Solswap market is quoted in XOR. */
  xorMint: PublicKey | null
  /** USD per XOR. Null leaves every USD value empty. */
  quoteUsdRate: number | null
  accountScanLimit: number
  marketScanLimit: number
  rpcBatchSize: number
  rpcBatchConcurrency: number
  cacheTtlMs: number
  cacheMaxEntries: number
  corsAllowOrigin: string
  trustedProxyCidrs: string[]
  httpBodyLimitBytes: number
  rateLimitWindowMs: number
  rateLimitMax: number
  rateLimitMaxKeys: number
  rateLimitGlobalWindowMs: number
  rateLimitGlobalMax: number
  rpcRetryAttempts: number
  rpcRetryBaseDelayMs: number
}


// All addresses are frozen at build time using the release's testnetConfig.
export function loadConfig(): Config {
  return {
    ...data,
    batchAuctionProgramId: new PublicKey(data.batchAuctionProgramId),
    dlmmProgramId: new PublicKey(data.dlmmProgramId),
    rfqProgramId: new PublicKey(data.rfqProgramId),
    stableswapProgramId: new PublicKey(data.stableswapProgramId),
    farmsProgramId: new PublicKey(data.farmsProgramId),
    perpsProgramId: new PublicKey(data.perpsProgramId),
    optionsProgramId: new PublicKey(data.optionsProgramId),
    primitivesProgramId: new PublicKey(data.primitivesProgramId),
    coverProgramId: new PublicKey(data.coverProgramId),
    launchpadProgramId: new PublicKey(data.launchpadProgramId),
    xorMint: new PublicKey(data.xorMint),
  }
}
