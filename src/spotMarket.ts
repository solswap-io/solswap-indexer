import { PublicKey, type AccountInfo } from '@solana/web3.js'
import type { Config } from './config'
import { readPubkey } from './bytes'
import { unusableMainnetKey } from './mainnetPolicy'

export const tokenProgram = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA')
type Account = AccountInfo<Buffer> | null

// Market selection must never come from an untrusted URL or an older deployment.
export function spotMarket(config: Pick<Config, 'dlmmProgramId' | 'ssMint' | 'xorMint'>) {
  const { dlmmProgramId: program, ssMint: base, xorMint: quote } = config
  if (!base) return null
  if (!program || !quote || [program, base, quote].some(unusableMainnetKey) ||
      program.equals(base) || program.equals(quote) || quote.equals(base)) throw new Error('invalid_spot_configuration')
  const pda = (...seeds: (Buffer | string)[]) => PublicKey.findProgramAddressSync(
    ['solswap', 'dlmm', ...seeds].map(seed => Buffer.from(seed)), program,
  )
  const [settings, settingsBump] = pda('config_v1')
  const [pool, bump] = pda('pool_v1', base.toBuffer(), quote.toBuffer())
  const vaults = [base, quote].map(m => pda('vault', pool.toBuffer(), m.toBuffer(), 'liq')[0])
  const fees = [base, quote].map(m => pda('fee_vault', pool.toBuffer(), m.toBuffer())[0])
  const reward = pda('ss_reward_vault', pool.toBuffer())[0]
  const oracle = pda('oracle_v1', pool.toBuffer())[0]
  const baseMint = base.toBase58(), quoteMint = quote.toBase58()
  return {
    program, settings, settingsBump, pool, bump, base, quote, vaults, fees, reward, oracle,
    address: pool.toBase58(), baseMint, quoteMint, key: baseMint + '::' + quoteMint,
    accounts: [pool, settings, base, quote, ...vaults],
  }
}

type MarketKeys = NonNullable<ReturnType<typeof spotMarket>>
export type SpotMarket = MarketKeys & { baseDecimals: number; quoteDecimals: number }

export function mintDecimals(account: Account, name: string) {
  if (!account || account.executable || !account.owner.equals(tokenProgram) || account.data.length !== 82 ||
      account.data[45] !== 1 || account.data.readUInt32LE(0) > 1 || account.data.readUInt32LE(46) > 1) {
    throw new Error('invalid_mainnet_' + name + '_mint')
  }
  return account.data[44]
}

// Read the program configuration, token precisions and reserves on one bank.
// Empty reserves after withdrawal are valid history. The release smoke separately
// checks funding and governance before launch.
export function marketSnapshot(keys: MarketKeys, accounts: Account[]): SpotMarket {
  const [pool, settings, ss, xor, ...reserves] = accounts
  const { base, quote, program, vaults, fees, reward, oracle } = keys
  const data = pool?.data
  if (!settings?.owner.equals(program) || settings.executable || settings.data.length !== 212 ||
      settings.data[0] !== 1 || settings.data[1] !== keys.settingsBump ||
      !readPubkey(settings.data, 34).equals(quote) || !readPubkey(settings.data, 66).equals(base) ||
      !pool?.owner.equals(program) || pool.executable || !data || data.length !== 470 ||
      data[0] !== 3 || data[1] !== keys.bump || !readPubkey(data, 2).equals(keys.settings) ||
      !readPubkey(data, 34).equals(base) || !readPubkey(data, 66).equals(quote) ||
      !readPubkey(data, 258).equals(reward) || !readPubkey(data, 322).equals(oracle) ||
      !data.readUInt16LE(354) || 10000 + data.readUInt16LE(354) * data.readInt32LE(362) <= 0) {
    throw new Error('invalid_dlmm_pool')
  }
  for (const [i, mint] of [base, quote].entries()) {
    const vault = reserves[i]
    if (!readPubkey(data, 98 + i * 32).equals(vaults[i]) || !readPubkey(data, 162 + i * 32).equals(fees[i]) ||
        !vault?.owner.equals(tokenProgram) || vault.executable || vault.data.length !== 165 ||
        !readPubkey(vault.data, 0).equals(mint) || !readPubkey(vault.data, 32).equals(keys.pool) ||
        vault.data[108] !== 1 || vault.data.readUInt32LE(72) || vault.data.readUInt32LE(129) ||
        vault.data.readBigUInt64LE(64) < data.readBigUInt64LE(374 + 8 * i)) throw new Error('invalid_dlmm_vault')
  }
  return { ...keys, baseDecimals: mintDecimals(ss, 'ss'), quoteDecimals: mintDecimals(xor, 'xor') }
}
