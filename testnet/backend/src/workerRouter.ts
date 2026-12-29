import type { IndexerService } from './indexerService'

type Input = {
  ip: string
  method: string
  url: string
  query: Record<string, string | string[]>
  params: Record<string, string>
  body?: unknown
}
type Handler = (request: Input, reply: FastifyReply) => Promise<unknown>
type ErrorHandler = (error: unknown, request: Input, reply: FastifyReply) => unknown
type Route = { method: string; path: string[]; run: Handler }

export class FastifyReply {
  private code = 200
  private headers = new Headers({'cache-control': 'no-store', 'x-content-type-options': 'nosniff'})
  response?: Response
  header(name: string, value: string) { this.headers.set(name, value); return this }
  status(code: number) { this.code = code; return this }
  send(data?: unknown) {
    const init = { status: this.code, headers: this.headers }
    this.response = this.code === 204 ? new Response(null, init) :
      typeof data === 'string' ? new Response(data, init) : Response.json(data, init)
    return this.response
  }
}

function reject(statusCode: number): never { throw { statusCode } }

async function parseBody(request: Request, maximum: number) {
  if (Number(request.headers.get('content-length') || 0) > maximum) reject(413)
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') reject(415)
  if (!request.body) reject(400)
  const reader = request.body.getReader()
  const bytes = new Uint8Array(maximum)
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (length + value.byteLength > maximum) {
      await reader.cancel()
      reject(413)
    }
    bytes.set(value, length)
    length += value.byteLength
  }
  try { return JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes.subarray(0, length))) }
  catch { reject(400) }
}

// Only successful genesis checks can be shared across requests, never live promises.
let healthyUntil = 0
const metadata = new Set(['/docs', '/openapi.json', '/api/indexer/v1/openapi.json',
  '/api/indexer/v1/metrics', '/api/indexer/v1/service-info', '/api/indexer/v1/health'])

export class WorkerRouter {
  private routes: Route[] = []
  private before!: Handler
  private onError!: ErrorHandler
  constructor(private bodyLimit: number, private service: IndexerService) {}
  addHook(_name: 'onRequest', hook: Handler) { this.before = hook }
  setErrorHandler(fn: ErrorHandler) { this.onError = fn }
  get(path: string, run: Handler) { this.routes.push({method: 'GET',path:path.split('/'),run}) }
  post(path: string, run: Handler) { this.routes.push({method:'POST',path:path.split('/'),run}) }

  async fetch(request: Request) {
    const reply = new FastifyReply()
    const url = new URL(request.url)
    const event: Input = {
      ip: request.headers.get('cf-connecting-ip') || 'unknown',
      method: request.method, url: url.pathname, params: Object.create(null), query: Object.create(null),
    }
    try {
      await this.before(event, reply)
      if (reply.response) return reply.response
      if (request.url.length > 4096) reject(400)
      const path = url.pathname.split('/')
      const route = this.routes.find(r => r.method === request.method && path.length === r.path.length &&
        r.path.every((field,i) => field.startsWith(':') ? path[i].length > 0 && path[i].length <= 128 : field === path[i]))
      if (!route) return reply.status(404).send({error:'not_found'})
      for (const [i, segment] of route.path.entries()) {
        if (segment.startsWith(':')) {
          try { event.params[segment.slice(1)] = decodeURIComponent(path[i]) } catch { reject(400) }
        }
      }
      for (const key of new Set(url.searchParams.keys())) {
        const list = url.searchParams.getAll(key)
        event.query[key] = list.length === 1 ? list[0] : list
      }
      if (request.method === 'POST') event.body = await parseBody(request, this.bodyLimit)
      if (!metadata.has(url.pathname) && Date.now() >= healthyUntil) {
        try { await this.service.getClusterHealth() }
        catch { return reply.status(503).send({error:'testnet_unavailable'}) }
        healthyUntil = Date.now() + 5000
      }
      const data = await route.run(event, reply)
      if (url.pathname === '/api/indexer/v1/health') healthyUntil = Date.now() + 5000
      return reply.response ?? reply.send(data)
    } catch (error) {
      if (url.pathname === '/api/indexer/v1/health') healthyUntil = 0
      this.onError(error, event, reply)
      return reply.response ?? reply.status(500).send({error:'internal_error'})
    }
  }
}
