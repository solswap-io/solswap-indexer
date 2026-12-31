import assert from 'node:assert/strict'
import { PublicKey } from '@solana/web3.js'
import { SOLANA_TESTNET_GENESIS_HASH } from '../solanaIdentity'
import { spotArtifact, fixture } from './spot-fixture'
import { spotRelease } from './spot-release'
import { verifySpotAccounts } from './spot-accounts'

const release = spotRelease(spotArtifact())
const slot = 256
const now = BigInt(Math.floor(Date.now() / 1000))
const registry = release.other.registry
const dlmm = release.routePrograms.dlmm
const bytes = (str: string) => new PublicKey(str).toBuffer()

async function run() {
  const originalFetch = globalThis.fetch
  let state = fixture()
  const calls: string[] = []
  let accounts = 19
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), release.rpc)
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    const { id, method, params } = JSON.parse(String(init.body))
    calls.push(method)
    if (method === 'getGenesisHash') return Response.json({ jsonrpc: '2.0', id, result: state.genesis })
    assert.equal(method, 'getMultipleAccounts')
    assert.equal(params[1].commitment, 'finalized')
    assert.equal(params[0].length, accounts)
    const value = params[0].map((key: string) => {
      const row = state.values.get(key)
      if (!row) return null
      return { owner: row.owner, lamports: 10, executable: false, rentEpoch: 0,
        data: [row.data.toString('base64'), 'base64'] }
    })
    return Response.json({ jsonrpc: '2.0', id, result: { context: { slot }, value } })
  }
  async function reject(change: (test: typeof state) => void, error: RegExp) {
    state = fixture()
    calls.length = 0
    change(state)
    await assert.rejects(verifySpotAccounts(release), error)
  }
  try {
    const result = await verifySpotAccounts(release)
    assert.deepEqual(calls, ['getGenesisHash', 'getMultipleAccounts'])
    assert.equal(result.finalizedSlot, slot)
    assert.deepEqual(result.disabled, ['perps', 'options', 'primitives'])
    assert.equal(result.reserveXorRaw, ((1n << 56n) + 1n).toString())
    assert.equal(result.lpFeeBps, 30)
    assert.equal(result.baseDecimals, 6)
    assert.equal(result.quoteDecimals, 9)
    for (const name of ['usdc', 'usdt', 'kusd', 's3', 's3_lp']) {
      await reject(t => { t.values.get(release.mints[name])!.data[44] = 9 }, /six decimals/)
    }
    for (const name of ['s3', 's3_lp']) {
      await reject(t => { t.values.get(release.mints[name])!.data[4] ^= 1 }, /authority/)
      await reject(t => { t.values.get(release.mints[name])!.data[46] = 1 }, /authority/)
    }
    await reject(t => { t.values.get(release.ssMint)!.data[45] = 0 }, /invalid_mainnet_ss_mint/)
    await reject(t => { t.values.get(release.quoteMint)!.data[0] = 2 }, /invalid_mainnet_xor_mint/)
    state = fixture()
    state.values.delete(state.creation.key)
    await verifySpotAccounts(release)
    await reject(t => { t.genesis = SOLANA_TESTNET_GENESIS_HASH }, /genesis/)
    assert.deepEqual(calls, ['getGenesisHash'])
    await reject(t => t.clock.writeBigInt64LE(now - 300n, 32), /Stale/)
    await reject(t => t.cfg.fill(0, 67, 75), /Registry/)
    await reject(t => { t.cfg[66] = 0 }, /Registry/)
    await reject(t => { t.values.get(t.reg.key)!.owner = dlmm }, /registry account/)
    await reject(t => t.record.writeBigInt64LE(now - 1n, 34), /guardian/)
    await reject(t => bytes(release.payer).copy(t.record, 2), /guardian/)
    for (const id of [1, 6, 7, 13]) {
      await reject(t => { t.status.get(id)![6] ^= 1 }, /switch/)
      await reject(t => { t.status.get(id)![9] ^= 128 }, /switch/)
      await reject(t => bytes(registry).copy(t.status.get(id)!, 10), /switch/)
    }
    await reject(t => { t.pool[1] ^= 1 }, /pool account/)
    await reject(t => { t.policy[2] = 1 }, /pool creation/)
    await reject(t => { t.settings[34] ^= 1 }, /configuration mismatch/)
    await reject(t => t.pool.fill(0, 366, 374), /Unseeded/)
    await reject(t => t.pool.writeUInt16LE(501, 356), /pool terms/)
    await reject(t => t.pool.writeUInt16LE(65, 360), /pool terms/)
    for (const i of [0, 1]) {
      await reject(t => t.vaults[i].writeBigUInt64LE(1n, 64), /invalid_dlmm_vault/)
      await reject(t => { t.vaults[i][108] = 2 }, /invalid_dlmm_vault/)
      await reject(t => { t.vaults[i][32] ^= 1 }, /invalid_dlmm_vault/)
    }
    // A vote acts through the executor of the governance program. The program itself can never sign.
    await reject(t => bytes(release.other.governance).copy(t.cfg, 2), /Registry/)

    // The launch with six programs: dlmm and treasury on, the other eleven modules explicitly off.
    const spot = spotRelease(spotArtifact('spot'))
    const rejectSpot = async (change: (test: typeof state) => void, error: RegExp) => {
      state = fixture(spot)
      change(state)
      await assert.rejects(verifySpotAccounts(spot), error)
    }
    accounts = 28
    state = fixture(spot)
    assert.deepEqual((await verifySpotAccounts(spot)).disabled, ['perps', 'options', 'primitives', 'batch', 'farms',
      'launchpad', 'cover', 'crankRewards', 'rfq', 'stableswap', 'referrals'])
    for (const [id, row] of state.status) {
      assert.equal(row[6], id === 1 || id === 3 ? 1 : 0)
      await rejectSpot(t => { t.status.get(id)![6] ^= 1 }, /switch/)
      await rejectSpot(t => { t.status.get(id)![9] ^= 128 }, /switch/)
      await rejectSpot(t => bytes(registry).copy(t.status.get(id)!, 10), /switch/)
    }
    console.log('Verified spot registry, guardian, explicit derivative disables, SS/XOR pool terms and full-width reserves')
  } finally {
    globalThis.fetch = originalFetch
  }
}

run().catch(error => { console.error(error); process.exitCode = 1 })
