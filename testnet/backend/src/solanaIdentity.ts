// Solana mainnet-beta is identified by its immutable genesis hash, not by an
// operator-supplied network label or RPC hostname.
export const SOLANA_MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'

export const SOLANA_TESTNET_GENESIS_HASH = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'
export const TESTNET_RPC = 'https://solana-testnet-rpc.publicnode.com'
export const TESTNET_HOST = 'test.solswap.io'
export const TESTNET_PORT = 443

export const networks = {
  mainnet: {
    serviceId: 'si.soramitsu.io',
    ecosystem: 'solana',
    chainId: 'solana:mainnet',
    network: 'mainnet',
    genesisHash: SOLANA_MAINNET_GENESIS_HASH,
    publicBaseUrl: 'https://si.soramitsu.io',
  },
  testnet: {
    serviceId: 'solswap-indexer-testnet',
    ecosystem: 'solana',
    chainId: 'solana:testnet',
    network: 'testnet',
    genesisHash: SOLANA_TESTNET_GENESIS_HASH,
    publicBaseUrl: `https://${TESTNET_HOST}`,
  },
} as const
