import assert from 'node:assert/strict'
import { PublicKey } from '@solana/web3.js'

import { buildApp } from '../index'
import { IndexerService } from '../indexerService'
import { networks, TESTNET_HOST, TESTNET_PORT, TESTNET_RPC } from '../solanaIdentity'
import { testnetConfig } from './serve-testnet'

async function main() {
  const modules = ['batch-auction', 'dlmm', 'rfq', 'stableswap', 'farms', 'perps', 'options', 'primitives', 'cover', 'launchpad']
  const ids = Object.fromEntries(modules.map((name, i) => ['solswap-' + name, new PublicKey(i + 1).toBase58()]))
  const mints = { xor: new PublicKey(42).toBase58() }
  assert.throws(() => testnetConfig({}, mints), /Missing/)
  assert.throws(() => testnetConfig(ids, { xor: ids['solswap-dlmm'] }), /duplicate/)
  assert.throws(() => testnetConfig(ids, { xor: PublicKey.default.toBase58() }), /Invalid/)
  const cfg = testnetConfig(ids, mints)
  assert.equal(cfg.host, TESTNET_HOST)
  assert.equal(cfg.port, TESTNET_PORT)
  assert.equal(cfg.rpcEndpoint, TESTNET_RPC)
  assert.equal(cfg.xorMint?.toBase58(), mints.xor)
  assert.equal(cfg.dlmmProgramId?.toBase58(), ids['solswap-dlmm'])
  assert.equal(cfg.quoteUsdRate, null)
  for (const change of [{ host: '0.0.0.0' }, { port: 8788 }, { rpcEndpoint: 'https://api.mainnet-beta.solana.com' }]) {
    assert.throws(() => new IndexerService({ ...cfg, ...change }, 'testnet'), /loopback/)
  }
  function service(network: 'testnet' | undefined, genesisHash: string) {
    const value = new IndexerService(cfg, network)
    Object.assign(value, { connection: { getGenesisHash: async () => genesisHash, getSlot: async () => 42 } })
    return value
  }
  await assert.rejects(service(undefined, networks.testnet.genesisHash).getClusterHealth(), /unexpected_solana_genesis_hash/)
  await assert.rejects(service('testnet', networks.mainnet.genesisHash).getClusterHealth(), /unexpected_solana_genesis_hash/)
  for (const network of ['testnet', 'mainnet'] as const) {
    const expected = networks[network]
    const app = buildApp(cfg, service(network === 'mainnet' ? undefined : network, expected.genesisHash))
    try {
      const get = async (route: string) => {
        const res = await app.inject({ method: 'GET', url: '/api/indexer/v1/' + route })
        assert.equal(res.statusCode, 200)
        return res.json()
      }
      const health = await get('health')
      const info = await get('service-info')
      const { HealthResponse, ServiceInfoResponse } = (await get('openapi.json')).components.schemas
      for (const key of ['serviceId', 'network', 'chainId'] as const) {
        assert.equal(health[key], expected[key])
        assert.equal(info[key], expected[key])
        assert.deepEqual(HealthResponse.properties[key].enum, [expected[key]])
        assert.deepEqual(ServiceInfoResponse.properties[key].enum, [expected[key]])
      }
      assert.equal(health.genesisHash, expected.genesisHash)
      assert.deepEqual(HealthResponse.properties.genesisHash.enum, [expected.genesisHash])
      assert.equal(info.publicBaseUrl, expected.publicBaseUrl)
    } finally {
      await app.close()
    }
  }
  console.log('Testnet isolation, genesis checks and both API identities passed')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
