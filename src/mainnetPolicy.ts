import { PublicKey } from '@solana/web3.js'
import testnetAddresses from './testnetAddresses.json'

// Hosts that serve testnet or belong to other products. A Solswap release must
// never name them. The production indexer is PRODUCTION_ORIGIN in solanaIdentity.ts.
const nonProductionDomains = [
  'test.solswap.io', 'si.soramitsu.io', 'solswap-indexer.sora',
  'solswap-indexer.sora.mon.taira.sora.net', 'taira.sora.org', 'chatgpt.site',
]

export function nonProductionHost(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '')
  return /testnet|devnet|sorafs|change[_-]?me/.test(host) ||
    nonProductionDomains.some(domain => host === domain || host.endsWith('.' + domain))
}

const unusable = new Set([
  ...testnetAddresses,
  PublicKey.default.toBase58(),
  'BPFLoaderUpgradeab1e11111111111111111111111',
  'ComputeBudget111111111111111111111111111111',
  'Stake11111111111111111111111111111111111111',
  'SysvarRent111111111111111111111111111111111',
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
])

export function unusableMainnetKey(key: PublicKey): boolean {
  return unusable.has(key.toBase58())
}
