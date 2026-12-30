import { PublicKey } from '@solana/web3.js'
import testnetAddresses from './testnetAddresses.json'

// SI has a mainnet *service identity*. Its current testnet route is not
// approved as an origin in a web release until the independent cutover.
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
