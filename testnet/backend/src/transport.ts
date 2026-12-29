import { TESTNET_RPC } from './solanaIdentity'

export const TESTNET_HISTORY_RPC = 'https://api.testnet.solana.com'

// Only the bundled Solana reader constructs these requests. Do not forward
// browser headers, cookies, redirects or arbitrary destinations upstream.
export async function readTestnet(url: RequestInfo | URL, init?: RequestInit) {
  if (String(url) !== TESTNET_RPC || init?.method !== 'POST' || typeof init.body !== 'string') {
    throw new Error('unexpected_rpc_request')
  }
  return readPinned(TESTNET_RPC,init.body)
}

// Allnodes no longer lists the three older secondary pool creations. This
// archive reader is used only for public history on those release pools.
export async function readPoolArchive(url: RequestInfo | URL, init?: RequestInit) {
  if (String(url) !== TESTNET_HISTORY_RPC || init?.method !== 'POST' || typeof init.body !== 'string') {
    throw new Error('unexpected_archive_request')
  }
  const body = JSON.parse(init.body)
  for (const call of Array.isArray(body) ? body : [body]) {
    if (call.method === 'getGenesisHash') continue
    if (!['getSignaturesForAddress','getTransaction'].includes(call.method) ||
        call.params?.[1]?.commitment !== 'finalized') throw new Error('unexpected_archive_call')
  }
  return readPinned(TESTNET_HISTORY_RPC,init.body)
}

async function readPinned(endpoint: string, body: string) {
  try {
    const result = await globalThis.fetch(endpoint, {
      method:'POST', redirect:'error', headers:{'Content-Type':'application/json',Accept:'application/json'},
      body, signal: AbortSignal.timeout(12000)
    })
    if (!result.ok) {
      const detail = (await result.text()).slice(0,512)
      const reason = /access denied|blocked|forbidden/i.test(detail) ? 'denied' :
        /rate limit|too many/i.test(detail) ? 'rate_limit' :
        /cloudflare/i.test(detail) ? 'gateway' : 'rpc_http'
      throw Object.assign(new Error(reason), {status:result.status})
    }
    return result
  } catch (error) {
    const e = error as Error & {status?:number}
    const reason = e.status ? e.message : /illegal invocation/i.test(e.message) ? 'invalid_fetch_context' :
      /timeout/i.test(e.message) ? 'timeout' : 'transport_failure'
    console.error('testnet_rpc_failure', {reason, status:e.status, type:e.name})
    throw error
  }
}
