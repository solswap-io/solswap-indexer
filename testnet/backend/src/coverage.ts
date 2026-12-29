import mints from '../deployment/mints.json'
export const splNative = 'So11111111111111111111111111111111111111112'
export const token2022Native = '9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP'
export const walletCoverage = {
  scope: 'testnet-sol-and-deployment-associated-accounts',
  completeWalletInventory: false,
  splMints: [...Object.values(mints), splNative],
  token2022Mints: [token2022Native],
} as const
