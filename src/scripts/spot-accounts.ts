// Read only the public RPC named in an already validated mainnet release.
// One finalized read keeps the module switches and pool vault checks on one bank.
import { Connection, PublicKey, SYSVAR_CLOCK_PUBKEY, type AccountInfo } from '@solana/web3.js'
import { SOLANA_MAINNET_GENESIS_HASH } from '../solanaIdentity'
import { unusableMainnetKey } from '../mainnetPolicy'
import { marketSnapshot, mintDecimals, spotMarket } from '../spotMarket'
import type { spotRelease } from './spot-release'

type Release = ReturnType<typeof spotRelease>
const sysvar = new PublicKey('Sysvar1111111111111111111111111111111111111')

function pda(program: PublicKey, ...seeds: Array<string | Buffer>) {
  return PublicKey.findProgramAddressSync([Buffer.from('solswap'), ...seeds.map(s => Buffer.from(s))], program)
}

function account(label: string, info: AccountInfo<Buffer> | null, owner: PublicKey, length: number,
                 bump?: number, version = 1) {
  if (!info || info.executable || !info.owner.equals(owner) || info.data.length !== length ||
      (bump !== undefined && (info.data[0] !== version || info.data[1] !== bump))) {
    throw new Error('Missing or invalid ' + label + ' account')
  }
  return info.data
}

function key(data: Buffer, offset: number) {
  return new PublicKey(data.subarray(offset, offset + 32))
}

function moduleAddress(registry: PublicKey, id: number) {
  const seed = Buffer.alloc(4)
  seed.writeUInt32LE(id)
  return pda(registry, 'registry', 'module', seed)
}

export async function verifySpotAccounts(expected: Release) {
  const registry = new PublicKey(expected.other.registry)
  const dlmm = new PublicKey(expected.routePrograms.dlmm)
  const base = new PublicKey(expected.ssMint)
  const quote = new PublicKey(expected.quoteMint)
  const [config, configBump] = pda(registry, 'registry', 'config')
  const [guardian, guardianBump] = pda(registry, 'registry', 'guardian')
  const [gate] = pda(new PublicKey(expected.other.activationGate), 'activation_gate', 'config')
  // The registry obeys the account that votes act through. A program address can never sign.
  const [executor] = pda(new PublicKey(expected.other.governance), 'governance', 'executor')
  const [settings, settingsBump] = pda(dlmm, 'dlmm', 'config_v1')
  const [creation, creationBump] = pda(dlmm, 'dlmm', 'pool_creation_v1')
  const market = spotMarket({ dlmmProgramId: dlmm, ssMint: base, xorMint: quote })!
  const { pool, bump: poolBump, vaults } = market
  const { routePrograms: routes, modulePrograms: positions, other } = expected
  const modules = [
    { id: 1, name: 'dlmm', program: dlmm.toBase58(), enabled: true },
    { id: 6, name: 'perps', program: positions.perps, enabled: false },
    { id: 7, name: 'options', program: positions.options, enabled: false },
    { id: 13, name: 'primitives', program: positions.primitives, enabled: false },
    // A launch with six programs must keep every module whose program does not exist switched off.
    ...(expected.spotSet ? [
      { id: 2, name: 'batch', program: routes.batch, enabled: false },
      { id: 3, name: 'treasury', program: other.treasury, enabled: true },
      { id: 4, name: 'farms', program: positions.farms, enabled: false },
      { id: 5, name: 'launchpad', program: positions.launchpad, enabled: false },
      { id: 8, name: 'cover', program: positions.cover, enabled: false },
      { id: 9, name: 'crankRewards', program: other.crankRewards, enabled: false },
      { id: 10, name: 'rfq', program: routes.rfq, enabled: false },
      { id: 11, name: 'stableswap', program: routes.stableswap, enabled: false },
      { id: 12, name: 'referrals', program: other.referrals, enabled: false },
    ] : []),
  ]
  const statusKeys = modules.map(({ id }) => moduleAddress(registry, id))
  const stableNames = ['usdc', 'usdt', 'kusd', 's3', 's3_lp']
  const stableKeys = stableNames.map(name => new PublicKey(expected.mints[name]))
  const keys = [SYSVAR_CLOCK_PUBKEY, config, guardian, settings, creation, pool, base, quote, ...vaults, ...statusKeys.map(([id]) => id), ...stableKeys]
  const rpc = new Connection(expected.rpc, {
    commitment: 'finalized', disableRetryOnRateLimit: true,
    fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(10_000) }),
  })
  // Never log provider URLs or raw upstream error bodies.
  const identity = await rpc.getGenesisHash().catch(() => { throw new Error('Cannot verify RPC identity') })
  if (identity !== SOLANA_MAINNET_GENESIS_HASH) throw new Error('Expected Solana mainnet RPC genesis')
  const { context, value } = await rpc.getMultipleAccountsInfoAndContext(keys, 'finalized')
    .catch(() => { throw new Error('Cannot read finalized spot accounts') })
  if (!Number.isSafeInteger(context.slot) || context.slot <= 0 || value.length !== keys.length) {
    throw new Error('Incomplete finalized spot snapshot')
  }
  const [clockInfo, configInfo, guardianInfo, settingsInfo, creationInfo, poolInfo, ...remaining] = value
  const clock = account('clock', clockInfo, sysvar, 40)
  const now = clock.readBigInt64LE(32)
  const age = BigInt(Math.floor(Date.now() / 1000)) - now
  if (clock.readBigUInt64LE(0) !== BigInt(context.slot) || age < -30n || age > 120n) throw new Error('Stale spot snapshot')

  // RegistryConfig, GuardianRecord and ModuleStatus layouts in solswap-common.
  const cfg = account('registry', configInfo, registry, 99, configBump)
  if (!key(cfg, 2).equals(executor) || !key(cfg, 34).equals(gate) ||
      cfg[66] !== 1 || !cfg.readBigUInt64LE(67)) throw new Error('Registry is inactive or incorrectly configured')
  const record = account('guardian', guardianInfo, registry, 42, guardianBump)
  const signer = key(record, 2)
  if (unusableMainnetKey(signer) || signer.toBase58() === expected.payer || record.readBigInt64LE(34) <= now) {
    throw new Error('Expected a current guardian separate from the deployer')
  }
  modules.forEach(({ id, name, program, enabled }, i) => {
    const status = account(name, remaining[2 + vaults.length + i], registry, 58, statusKeys[i][1])
    // Bit 23 distinguishes an explicit disable from a default uninitialized switch.
    if (status.readUInt32LE(2) !== id || key(status, 10).toBase58() !== program ||
        status[6] !== Number(enabled) || Boolean(status[9] & 0x80) === enabled ||
        !status.readBigUInt64LE(50) || status.readBigUInt64LE(50) > cfg.readBigUInt64LE(91)) {
      throw new Error('Invalid ' + name + ' program or registry switch')
    }
  })

  // The stable pool requires matching precision. Its synthetic mints must
  // be controlled by the two stableswap PDAs and have no freeze authority.
  const stableProgram = new PublicKey(expected.routePrograms.stableswap)
  stableNames.forEach((name, i) => {
    const account = remaining[2 + vaults.length + modules.length + i]
    if (mintDecimals(account, name) !== 6) throw new Error('Expected six decimals for ' + name)
    if (name !== 's3' && name !== 's3_lp') return
    const data = account!.data
    const authority = name === 's3' ? pda(stableProgram, 'stableswap', 'config')[0]
      : pda(stableProgram, 'stableswap', 'pool', Buffer.alloc(8))[0]
    if (data.readUInt32LE(0) !== 1 || !key(data, 4).equals(authority) || data.readUInt32LE(46) !== 0) {
      throw new Error('Invalid mainnet mint authority for ' + name)
    }
  })

  // Deployed DLMM config, streaming pool and SPL Token reserve accounts.
  const configData = account('DLMM config', settingsInfo, dlmm, 212, settingsBump)
  if (!key(configData, 2).equals(registry) || !key(configData, 34).equals(quote) || !key(configData, 66).equals(base) ||
      key(configData, 98).toBase58() !== expected.s3Mint || key(configData, 130).toBase58() !== expected.other.treasury) {
    throw new Error('DLMM configuration mismatch')
  }
  // A missing creation switch is closed by default in pool_creation_is_open.
  if (creationInfo && account('pool creation', creationInfo, dlmm, 8, creationBump)[2] !== 0) {
    throw new Error('Unrestricted DLMM pool creation')
  }
  const data = account('SS/XOR pool', poolInfo, dlmm, 470, poolBump, 3)
  if (!key(data, 2).equals(settings) || !key(data, 34).equals(base) || !key(data, 66).equals(quote) ||
      !data.readBigUInt64LE(366)) throw new Error('Unseeded or mismatched SS/XOR pool')
  const { baseDecimals, quoteDecimals } = marketSnapshot(market, [poolInfo, settingsInfo, ...remaining.slice(0, 4)])
  const reserves = vaults.map((_, i) => {
    const reserve = data.readBigUInt64LE(374 + i * 8)
    if (!reserve) throw new Error('Empty SS/XOR reserves')
    return reserve.toString()
  })
  const binStepBps = data.readUInt16LE(354), activeBin = data.readInt32LE(362)
  const lpFeeBps = data.readUInt16LE(356) || configData.readUInt16LE(194)
  const protocolFeeBps = data.readUInt16LE(358) || configData.readUInt16LE(196)
  const maxBinCross = data.readUInt16LE(360)
  if (!binStepBps || 10000 + activeBin * binStepBps <= 0 || !lpFeeBps || lpFeeBps > 500 ||
      protocolFeeBps < configData.readUInt16LE(196) || lpFeeBps + protocolFeeBps > 1000 ||
      maxBinCross < 4 || maxBinCross > 64) throw new Error('Invalid SS/XOR pool terms')
  return {
    finalizedSlot: context.slot, registry: config.toBase58(), guardian: signer.toBase58(),
    guardianExpiresAt: record.readBigInt64LE(34).toString(), timelockSeconds: cfg.readBigUInt64LE(67).toString(),
    disabled: modules.filter(m => !m.enabled).map(m => m.name), pool: pool.toBase58(),
    baseDecimals, quoteDecimals, reserveSsRaw: reserves[0], reserveXorRaw: reserves[1], binStepBps, activeBin, lpFeeBps, protocolFeeBps, maxBinCross,
  }
}
