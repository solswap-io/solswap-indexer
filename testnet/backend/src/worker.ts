import type { HistoryDB } from './poolHistory'
import { buildApp } from './index'
import assets from 'embedded:site'
import { advance } from './orderExecutor.js'
import { spotMarkets } from './dlmm'
import mints from '../deployment/mints.json'
const pairs = [...spotMarkets.values()].map(m => ({
  tokenSymbol:m.symbol, tokenMint:m.baseMint, xorSymbol:'XOR', xorMint:mints.xor, pool:m.address,
}))

export default {
  async fetch(request: Request, env?: { DB?: HistoryDB; TESTNET_ORDER_EXECUTOR?: string }): Promise<Response> {
    const url = new URL(request.url)
    const path = url.pathname
    if (path === '/api/orders/advance') {
      if (request.method !== 'POST') return new Response(null,{status:405})
      if (request.headers.get('Origin') !== url.origin || url.search ||
          (request.body && request.headers.get('Content-Length') !== '0')) return new Response(null,{status:403})
      try {
        const result = await advance(env?.DB,env?.TESTNET_ORDER_EXECUTOR,pairs)
        return Response.json(result,{status:result.status === 'unconfigured' ? 503 : 200,headers:{'Cache-Control':'no-store'}})
      } catch (error) {
        // Do not log signed transaction material, credentials or untrusted RPC error bodies.
        const message = error instanceof Error ? error.message : ''
        const stage = ['genesis','bad_executor','snapshot','pool','owner','unexpected_rpc','order_history','order_receipt'].find(s=>s===message)
        console.warn('testnet_order_check',stage ?? (error instanceof Error ? error.name : 'error'))
        return Response.json({status:'unavailable'},{status:503,headers:{'Cache-Control':'no-store'}})
      }
    }
    if (path.startsWith('/api/') || path === '/docs' || path === '/openapi.json') {
      return buildApp(env?.DB).fetch(request)
    }
    if (!['GET','HEAD'].includes(request.method)) return new Response(null, {status:405})
    // Resolve shared links from outside the app's hash router.
    if (['/trade', '/trade/overview', '/trade/swap', '/swap', '/defi', '/defi/overview'].includes(path)) {
      return Response.redirect(url.origin + '/#/trade/swap' + url.search, 302)
    }
    if (path === '/wallet/reports' || path === '/settings/reports' || path === '/stats' || path === '/bridge/overview' || /^\/ref\/[^/]+$/.test(path)) {
      return Response.redirect(url.origin + '/#' + path + url.search, 302)
    }
    const key = path === '/' ? '/index.html' : path
    if (!Object.hasOwn(assets,key)) return new Response('Not found', {status:404})
    const [type, encoded, etag] = assets[key]
    const headers = {
      'content-type':type,
      'cache-control':path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options':'nosniff',
      'referrer-policy':'no-referrer',
      'x-frame-options':'DENY',
      'content-security-policy':"frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
      etag
    }
    if (request.headers.get('if-none-match') === etag) return new Response(null,{status:304,headers})
    if (request.method === 'HEAD') return new Response(null,{headers})
    const raw = atob(encoded)
    const bytes = new Uint8Array(raw.length)
    for (let i=0;i<raw.length;i++) bytes[i] = raw.charCodeAt(i)
    return new Response(bytes,{headers})
  },
}
