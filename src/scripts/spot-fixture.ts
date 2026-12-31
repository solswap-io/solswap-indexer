// Offline shape of deploy_mainnet.py's applied program-ids.json. No signing keys.
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js'
import { PRODUCTION_ORIGIN, SOLANA_MAINNET_GENESIS_HASH } from '../solanaIdentity'
import { spotRelease } from './spot-release'

/** With `programSet: 'spot'`, what `deploy_mainnet.py --program-set spot` writes: no bridge, 14 reserved addresses. */
export function spotArtifact(programSet?: 'spot') {
  const names = ['batchAuction', 'dlmm', 'rfq', 'stableswap', 'farms', 'cover', 'launchpad', 'perps', 'options', 'primitives',
    'activationGate', 'registry', 'treasury', 'riskController', 'crankRewards', 'derivativesMatching',
    'governance', 'oracleBuffer', 'referrals']
  const key = (i: number) => new PublicKey(i).toBase58()
  const ids = Object.fromEntries([...names, ...(programSet ? [] : ['sccp', 'sccpVerifier'])].map((name, i) => [name, key(i + 1)]))
  const programs = Object.fromEntries(names.map(name => [
    'solswap-' + name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), ids[name],
  ]))
  programs['solswap-risk-engine'] = key(40)
  const cluster = 'https://rpc.invalid/'
  const mints = {
    ss: key(41), xor: key(42), s3: key(43), kusd: key(44), s3_lp: key(46),
    usdc: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    usdt: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  }
  return {
    deployment_label: 'mainnet-v1', cluster, payer: key(45),
    mainnetLaunch: { cluster: 'mainnet-beta', mints, ...(programSet ? { programSet } : {}) },
    releaseDefaults: {
      ssMint: mints.ss, xorMint: mints.xor, s3Mint: mints.s3,
      indexerHttpEndpoint: PRODUCTION_ORIGIN, rpcEndpoint: cluster,
    },
    programs, releaseProgramIds: ids,
  }
}

const slot = 256
const now = BigInt(Math.floor(Date.now() / 1000))
const bytes = (str: string) => new PublicKey(str).toBuffer()
function derive(owner: string, ...seeds: (string | Buffer)[]) {
  const [key, bump] = PublicKey.findProgramAddressSync(seeds.map(v => Buffer.from(v)), new PublicKey(owner))
  return { key: key.toBase58(), bump }
}

export function fixture(release = spotRelease(spotArtifact())) {
  const { registry } = release.other
  const { dlmm } = release.routePrograms
  const values = new Map<string, { owner: string; data: Buffer }>()
  function add(key: string, owner: string, size: number, bump?: number, version = 1) {
    const data = Buffer.alloc(size)
    if (bump !== undefined) {
      data[0] = version
      data[1] = bump
    }
    values.set(key, { owner, data })
    return data
  }
  const clock = add(SYSVAR_CLOCK_PUBKEY.toBase58(), 'Sysvar1111111111111111111111111111111111111', 40)
  clock.writeBigUInt64LE(BigInt(slot))
  clock.writeBigInt64LE(now, 32)
  const reg = derive(registry, 'solswap', 'registry', 'config')
  const cfg = add(reg.key, registry, 99, reg.bump)
  bytes(derive(release.other.governance, 'solswap', 'governance', 'executor').key).copy(cfg, 2)
  bytes(derive(release.other.activationGate, 'solswap', 'activation_gate', 'config').key).copy(cfg, 34)
  cfg[66] = 1
  cfg.writeBigUInt64LE(86400n, 67)
  cfg.writeBigUInt64LE(31n, 91)
  const guardian = derive(registry, 'solswap', 'registry', 'guardian')
  const record = add(guardian.key, registry, 42, guardian.bump)
  new PublicKey(100).toBuffer().copy(record, 2)
  record.writeBigInt64LE(now + 86400n, 34)
  const status = new Map<number, Buffer>()
  // Module ids of solswap-common. The registry holds a row for each of them.
  const { routePrograms: routes, modulePrograms: positions, other } = release
  const programs = [dlmm, routes.batch, other.treasury, positions.farms, positions.launchpad, positions.perps, positions.options,
    positions.cover, other.crankRewards, routes.rfq, routes.stableswap, other.referrals, positions.primitives]
  for (const [i, address] of programs.entries()) {
    const id = i + 1
    const enabled = release.spotSet ? id === 1 || id === 3 : ![6, 7, 13].includes(id)
    const module = derive(registry, 'solswap', 'registry', 'module', Buffer.from([id, 0, 0, 0]))
    const row = add(module.key, registry, 58, module.bump)
    row.writeUInt32LE(id, 2)
    row[6] = Number(enabled)
    row[9] = enabled ? 0 : 128
    bytes(address).copy(row, 10)
    row.writeBigUInt64LE(BigInt(id), 50)
    status.set(id, row)
  }
  const config = derive(dlmm, 'solswap', 'dlmm', 'config_v1')
  const settings = add(config.key, dlmm, 212, config.bump)
  const { ssMint, quoteMint, s3Mint } = release
  for (const [i, item] of [registry, quoteMint, ssMint, s3Mint, release.other.treasury].entries()) {
    bytes(item).copy(settings, 2 + 32 * i)
  }
  settings.writeUInt16LE(30, 194)
  settings.writeUInt16LE(30, 196)
  const key = derive(dlmm, 'solswap', 'dlmm', 'pool_v1', bytes(ssMint), bytes(quoteMint))
  const pool = add(key.key, dlmm, 470, key.bump, 3)
  bytes(config.key).copy(pool, 2)
  pool.writeUInt16LE(10, 354)
  pool.writeUInt16LE(64, 360)
  pool.writeBigUInt64LE(123456789n, 366)
  const vaults = [ssMint, quoteMint].map((mint, i) => {
    const vault = derive(dlmm, 'solswap', 'dlmm', 'vault', bytes(key.key), bytes(mint), 'liq')
    const spl = add(vault.key, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 165)
    const amount = (1n << 56n) + BigInt(i)
    bytes(mint).copy(spl)
    bytes(key.key).copy(spl, 32)
    spl.writeBigUInt64LE(amount, 64)
    spl[108] = 1
    bytes(mint).copy(pool, 34 + 32 * i)
    bytes(vault.key).copy(pool, 98 + 32 * i)
    pool.writeBigUInt64LE(amount, 374 + 8 * i)
    return spl
  })
  bytes(derive(dlmm, 'solswap', 'dlmm', 'ss_reward_vault', bytes(key.key)).key).copy(pool, 258)
  bytes(derive(dlmm, 'solswap', 'dlmm', 'oracle_v1', bytes(key.key)).key).copy(pool, 322)
  for (const [i, mint] of [ssMint, quoteMint].entries()) {
    bytes(derive(dlmm, 'solswap', 'dlmm', 'fee_vault', bytes(key.key), bytes(mint)).key).copy(pool, 162 + i * 32)
    const data = add(mint, 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 82)
    data[44] = i === 0 ? 6 : 9
    data[45] = 1
  }
  for (const name of ['usdc', 'usdt', 's3', 'kusd', 's3_lp']) {
    const data = add(release.mints[name], 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 82)
    data[44] = 6
    data[45] = 1
    if (name === 's3' || name === 's3_lp') {
      data.writeUInt32LE(1)
      const seeds = name === 's3' ? ['config'] : ['pool', Buffer.alloc(8)]
      bytes(derive(release.routePrograms.stableswap, 'solswap', 'stableswap', ...seeds).key).copy(data, 4)
    }
  }
  const creation = derive(dlmm, 'solswap', 'dlmm', 'pool_creation_v1')
  const policy = add(creation.key, dlmm, 8, creation.bump)
  return { values, clock, cfg, reg, record, status, settings, pool, vaults, policy, creation, genesis: SOLANA_MAINNET_GENESIS_HASH }
}
