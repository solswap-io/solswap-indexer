export type ProgramIdKey =
  | 'activationGate'
  | 'registry'
  | 'batchAuction'
  | 'treasury'
  | 'riskController'
  | 'sccp'
  | 'sccpVerifier'
  | 'dlmm'
  | 'farms'
  | 'launchpad'
  | 'perps'
  | 'options'
  | 'primitives'
  | 'derivativesMatching'
  | 'oracleBuffer'
  | 'cover'
  | 'rfq'
  | 'crankRewards'
  | 'stableswap'
  | 'referrals'
  | 'governance'

export type ReleaseCluster = 'mainnet-beta' | 'testnet' | 'devnet'

export type ReleaseDefaults = {
  cluster: ReleaseCluster
  rpcEndpoint: string
  ssMint: string
  s3Mint: string
  xorMint: string
  usdtMint: string
  usdcMint: string
  kusdMint: string
  indexerHttpEndpoint: string
}

export type ReleaseMarkets = {
  /** Where these markets exist. */
  cluster?: ReleaseCluster
  tokensWithXorPool: ('SS' | 'S3' | 'SOL' | 'USDC' | 'USDT' | 'KUSD')[]
  perps: { label: string; value: string }[]
  options: { label: string; value: string }[]
  primitiveMarketIds: string[]
  coverPolicies: { label: string; policyId: string; coverId: string }[]
  /** `symbols` name the pool's assets in its own order. Governance creates the pools. */
  stableswapPools: { poolId: string; symbols: [string, string, string] }[]
  /**
   * Address lookup tables with what trades of derivatives have in common. Without one the site cannot
   * trade for an account that has positions in several markets. See scripts/derivatives-lookup-table.ts.
   */
  lookupTables?: string[]
}

export type ReleaseActivation = {
  expectedEnabledModuleIds: number[]
}

// Matches solswap-common::CANONICAL_MODULE_IDS for the v1 release.
export const FIRST_RELEASE_MODULE_IDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13] as const

export const releaseProgramIds = {
  activationGate: 'CR6Aj7tMQhMkTjifZUHuy6G1hFU44ygtSJx7f2DP2bGr',
  registry: '5W62KHKiZXLCZffewCDUZnRNfMT3Nhjg1911C7gZPCT5',
  batchAuction: 'GySBg3urNsUEJXKRzaG5qKg4qiX2t8zi78rGnkjnBuNt',
  treasury: '6DzP5sk6sC5fKVVKiNTqAAWQfpjKFCFGXn3a5HSeTVmY',
  riskController: 'HbtHyFC94T7qZNMKbXHc1RSiSZRH1xmRrRbJ6vwXtMkr',
  sccp: '3ygCpTzAKsLFNd77PEJcwd756sxyjSDKizRUxxFmgWnv',
  sccpVerifier: '6ttMjrzjTWwm43WmXmwwzeuDADghGTCsYRxeHiiusJ5c',
  dlmm: 'AXfMQ1Ghs9taiR1EFvkgBU55AQKtGj9PXtQWmwcu95Sa',
  farms: 'CmHYpfxnmdndQA1E44dbnJXvhce5BdiaWQAGrV9yun8t',
  launchpad: 'AnHFAgoSD5AYNQhYBTvNKMRbbENvHAh5JuWG32dihRrZ',
  perps: '5Ktud7GE1ktJ35tQazTbeMuKAzwdRZUhxmNVC4kFmz3V',
  options: '7YbggV5T95ZkRXBGKMeyZDAa9u22x5zEWQbBaeZ7wqNZ',
  primitives: '2Pr3ccc7G9x9JWJfVYfCkmyiixnHogjxbfiTj8cdR8zW',
  derivativesMatching: '5685GDVPfvVfNpuFncdZkscRQCCMKnoJEUF7yBjZx1Hb',
  oracleBuffer: 'FCEiEP1RXxtR5hfYXFntPyBhJBffTmtVqmPDCVu9WEAR',
  cover: '3S7FghDeaNRRSw2e241ZhAEqdByKowJSgUqwkaDzqKuC',
  rfq: 'FHkizyy1Wh18KsJSqRR583cf68VtPTPS7seSvJgoGG8Z',
  crankRewards: 'BhzAsXFgogZbT2HqzSpDQZAAA27ompWA5ApZGMYAYGWP',
  stableswap: 'ADMotGkFuCKfT1qvf5LKWE2QXKCc5JiECJZTcH3hdzut',
  referrals: '6nJyd913d7e2zBNouRVpZsAMp8BTd37ZHJxsxLcoMadh',
  governance: '9GU46MgfRiYsDYy6uJJNa6arCGMLTw42Uc9pxBnNBTeR',
} satisfies Record<ProgramIdKey, string>

export const releaseDefaults: ReleaseDefaults = {
  cluster: 'testnet',
  rpcEndpoint: 'https://api.testnet.solana.com',
  ssMint: '8UncJXGKBCKCAsNi1eCLecZLpZZUbHV1MxXn8LsDcoZ7',
  s3Mint: 'AE8JLP51AbQ222RUyiZcHx63ZyZstVSsCrid8ZSWh1Nu',
  xorMint: 'rUYCMj17t7qdEpbviKCyHen7i2MBiqGTAzocF7Tgq1J',
  usdtMint: 'CywgMRYS32NU1ajndU4LbdezhXZUFViUuXqkbXBseX6H',
  usdcMint: 'ERhyePD8kfRxC4zDm1jR5N7edtBWUv1Uw7cHABeE4YNc',
  kusdMint: 'J8gTdjmuASaBWuPymUJKGg3VLHZy7fen825mHqfdn39S',
  indexerHttpEndpoint: 'https://solswap-indexer.sora',
}

/**
 * The markets that exist on the release network. The pages offer these and
 * whatever the VITE_* settings add, so list a market only once it is created.
 * The S3 page says so itself while its stableswap pool is missing.
 */
export const releaseMarkets: ReleaseMarkets = {
  cluster: 'testnet',
  tokensWithXorPool: ['SS', 'USDT', 'USDC', 'KUSD'],
  perps: [],
  options: [],
  primitiveMarketIds: [],
  coverPolicies: [],
  stableswapPools: [{ poolId: '0', symbols: ['USDT', 'USDC', 'KUSD'] }],
}

export const releaseActivation: ReleaseActivation = {
  expectedEnabledModuleIds: [1, 2, 3, 4, 5, 8, 9, 10, 11, 12],
}
