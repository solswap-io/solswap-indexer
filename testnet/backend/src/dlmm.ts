import { PublicKey, type AccountInfo } from '@solana/web3.js'
import mints from '../deployment/mints.json'
import ids from '../deployment/program-ids.json'
import { readPubkey, readU16LE, readU64LE } from './bytes'

// Derive the allowlist from this release's mints. Every listed token has 9 decimals.
const quote = new PublicKey(mints.xor)
const dlmm = new PublicKey(ids['solswap-dlmm'])
const seeds = [Buffer.from('solswap'), Buffer.from('dlmm')]
const [config] = PublicKey.findProgramAddressSync([...seeds, Buffer.from('config_v1')], dlmm)
function marketFor(symbol: 'ss' | 'usdt' | 'usdc' | 'kusd') {
  const base = new PublicKey(mints[symbol])
  const [pool, bump] = PublicKey.findProgramAddressSync(
    [...seeds, Buffer.from('pool_v1'), base.toBuffer(), quote.toBuffer()], dlmm)
  return { pool, bump, base, baseMint:mints[symbol], address:pool.toBase58(),
    key:mints[symbol] + '::' + mints.xor, symbol:symbol.toUpperCase() }
}
export type SpotMarket = ReturnType<typeof marketFor>
export const ssMarket = marketFor('ss')
export const spotMarkets = new Map(
  [ssMarket, marketFor('usdt'), marketFor('usdc'), marketFor('kusd')].map(m => [m.address, m]),
)

/** Read DlmmPoolV1 directly. An active-bin price is indicative, not a filled order. */
export function poolSnapshot(account: AccountInfo<Uint8Array> | null, market: SpotMarket) {
  const { base, bump } = market
  if (!account?.owner.equals(dlmm) || account.executable) throw new Error('invalid_dlmm_owner')
  const data = account.data
  if (data.length !== 470 || data[0] !== 3 || data[1] !== bump ||
      !readPubkey(data,2).equals(config) || !readPubkey(data,34).equals(base) ||
      !readPubkey(data,66).equals(quote)) throw new Error('invalid_dlmm_pool')
  const step = readU16LE(data,354)
  const bin = new DataView(data.buffer, data.byteOffset, data.byteLength).getInt32(362,true)
  const units = 10000n + BigInt(bin) * BigInt(step)
  if (step === 0 || units <= 0n) throw new Error('invalid_dlmm_price')
  const binValue = readU64LE(data,366)
  const baseReserve = readU64LE(data,374)
  const quoteReserve = readU64LE(data,382)
  const liquid = binValue > 0n && baseReserve > 0n && quoteReserve > 0n
  return {
    marketAddress: market.address, marketKey: market.key,
    assetMint:market.baseMint, quoteMint:mints.xor,
    currentPriceQuote:liquid ? Number((units << 64n) / 10000n) / 2**64 : null,
    currentPriceUsd:null, sessionHighQuote:null, sessionLowQuote:null, sessionChangePct:null,
    demandSkewPct:null, currentEpoch:null, epochCleared:null,
    totalTokenSupply:null, totalTokenDemand:null, totalTokenCleared:null,
    syncedAt:Math.floor(Date.now()/1000),
    dlmm:{ activeBinId:bin, binStepBps:step, priceSource:'active_bin',
      reserveBase:baseReserve.toString(),reserveQuote:quoteReserve.toString(),decimals:9 },
  }
}
