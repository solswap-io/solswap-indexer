import bs58 from 'bs58'

// Solana mainnet-beta is identified by its immutable genesis hash, not by an
// operator-supplied network label or RPC hostname.
export const SOLANA_MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'
export const SOLANA_TESTNET_GENESIS_HASH = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'

// Base58 preserves leading zero bytes. A valid encoding of exactly 32 bytes
// is already canonical, so validation does not need to re-encode the key.
export function isSolanaAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 32 && value.length <= 44 &&
    bs58.decodeUnsafe(value)?.length === 32
}
