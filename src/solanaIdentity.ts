// Solana mainnet-beta is identified by its immutable genesis hash, not by an
// operator-supplied network label or RPC hostname.
export const SOLANA_MAINNET_GENESIS_HASH = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'

export const SOLANA_TESTNET_GENESIS_HASH = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY'
export const TESTNET_RPC = 'https://api.testnet.solana.com'
export const TESTNET_HOST = '127.0.0.1'
export const TESTNET_PORT = 18788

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
    publicBaseUrl: `http://${TESTNET_HOST}:${TESTNET_PORT}`,
  },
} as const
