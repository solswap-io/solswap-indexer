import { PublicKey } from '@solana/web3.js'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { loadConfig, type Config } from '../config'
import { buildApp } from '../index'
import { IndexerService } from '../indexerService'
import { TESTNET_HOST, TESTNET_PORT, TESTNET_RPC } from '../solanaIdentity'

// This entry point has no environment switch on the production service.
export function testnetConfig(ids: Record<string, unknown>, mints: Record<string, unknown>): Config {
  const seen = new Set<string>()
  function address(value: unknown, name: string) {
    if (typeof value !== 'string' || seen.has(value)) throw new Error('Missing or duplicate address for ' + name)
    const key = new PublicKey(value)
    if (key.equals(PublicKey.default) || key.toBase58() !== value) throw new Error('Invalid address for ' + name)
    seen.add(value)
    return key
  }
  const program = (name: string) => address(ids['solswap-' + name], name)
  return {
    ...loadConfig(),
    host: TESTNET_HOST,
    port: TESTNET_PORT,
    rpcEndpoint: TESTNET_RPC,
    trustedProxyCidrs: [],
    batchAuctionProgramId: program('batch-auction'),
    dlmmProgramId: program('dlmm'),
    rfqProgramId: program('rfq'),
    stableswapProgramId: program('stableswap'),
    farmsProgramId: program('farms'),
    perpsProgramId: program('perps'),
    optionsProgramId: program('options'),
    primitivesProgramId: program('primitives'),
    coverProgramId: program('cover'),
    launchpadProgramId: program('launchpad'),
    xorMint: address(mints.xor, 'XOR'),
    ssMint: null,
    quoteUsdRate: null,
  }
}

async function start(directory: string) {
  if (!directory) throw new Error('Missing deployment directory')
  const read = (name: string) => JSON.parse(readFileSync(join(directory, name), 'utf8'))
  const config = testnetConfig(read('program-ids.json'), read('mints.json'))
  const service = new IndexerService(config, 'testnet')
  await service.getClusterHealth()
  const app = buildApp(config, service)
  console.log('Testnet indexer listening on', await app.listen({ host: TESTNET_HOST, port: TESTNET_PORT }))
}

if (require.main === module) {
  start(process.argv[2]).catch(() => {
    console.error('Testnet startup failed. Check the public deployment JSON, cluster and loopback port.')
    process.exitCode = 1
  })
}
