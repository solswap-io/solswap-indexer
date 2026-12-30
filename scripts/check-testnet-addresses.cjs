// Reconcile the indexer's mainnet denylist with the public release artifacts.
// Retain historical deployments when the current testnet address book changes.
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const { PublicKey } = require('@solana/web3.js')

const [programsRoot, webRoot] = process.argv.slice(2)
if (!programsRoot || !webRoot) throw new Error('Expected paths to the programs and web repositories')
const read = (root, name) => JSON.parse(readFileSync(join(root, name), 'utf8'))
const snapshot = read(__dirname, '../src/testnetAddresses.json')
const web = read(webRoot, 'scripts/testnet_release_ids.json')
const tokens = read(webRoot, 'src/solana/whitelist/testnet.json')
const deployed = 'docs/deployments/testnet-2026-12-26/'
const deployedPrograms = read(programsRoot, deployed + 'program-ids.json')
assert.deepEqual(web.deployments?.['2026-12-26'], deployedPrograms, 'Web testnet program IDs differ from the applied release')
// Include the public deployment authority and the separate testnet order program.
// Both predate their inclusion in the programs/web address books.
const addresses = new Set([
  '6dFZf4qLcfQyL4vYQX8HfdvxSq3A3zxkfbYSQ1idMCyY',
  '6tDpj46pPRtJz2ZmMcpqKCSf8JWs3f64rB2tz1qac87C',
  ...Object.values(read(programsRoot, 'scripts/testnet_programs.json')),
  ...Object.values(read(programsRoot, 'scripts/testnet_mints.json')),
  ...Object.values(deployedPrograms),
  ...Object.values(read(programsRoot, deployed + 'mints.json')),
  ...Object.values(read(programsRoot, deployed + 'external-programs.json').programs),
  ...Object.values(web.programs), ...Object.values(web.mints), ...Object.keys(tokens),
  ...Object.values(web.deployments).flatMap(programs => Object.values(programs)),
  ...Object.values(tokens).flat().filter(token => token.symbol !== 'SOL').map(token => token.address),
])
for (const address of [...addresses, ...snapshot]) {
  if (new PublicKey(address).toBase58() !== address) throw new Error('Non-canonical testnet address')
}
const merged = [...new Set([...addresses, ...snapshot])].sort()
if (process.argv[4] === '--print') {
  console.log(JSON.stringify(merged, null, 2))
} else {
  assert.deepEqual(snapshot, merged, 'Update src/testnetAddresses.json after reviewing the new public testnet addresses')
  console.log('Checked ' + addresses.size + ' public testnet addresses against ' + snapshot.length + ' blocked addresses')
}
