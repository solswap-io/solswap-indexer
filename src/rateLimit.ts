export type RateLimitResult = {
  allowed: boolean
  limit: number
  remaining: number
  resetAt: number
  scope: 'client' | 'global' | 'capacity'
}

type Bucket = { count: number; resetAt: number }
type ClientBucket = Bucket & { key: string; next?: ClientBucket }

export type BoundedRateLimiterOptions = {
  windowMs: number
  max: number
  maxKeys: number
  globalWindowMs: number
  globalMax: number
}

/** Fixed-window limiter with bounded identity state and a process-wide backstop. */
export class BoundedRateLimiter {
  private readonly clients = new Map<string, ClientBucket>()
  private global: Bucket = { count: 0, resetAt: 0 }
  private oldest?: ClientBucket
  private newest?: ClientBucket
  private lastCheck = 0

  constructor(private readonly options: BoundedRateLimiterOptions) {}

  check(key: string, now = Date.now()): RateLimitResult {
    // Keep fixed-window expiries in insertion order even if the wall clock steps back.
    now = Math.max(now, this.lastCheck)
    this.lastCheck = now
    this.cleanup(now)
    if (this.global.resetAt <= now) {
      this.global = { count: 0, resetAt: now + this.options.globalWindowMs }
    }
    this.global.count += 1
    if (this.global.count > this.options.globalMax) {
      return {
        allowed: false,
        limit: this.options.globalMax,
        remaining: 0,
        resetAt: this.global.resetAt,
        scope: 'global',
      }
    }

    let bucket = this.clients.get(key)
    if (!bucket) {
      if (this.clients.size >= this.options.maxKeys) {
        return {
          allowed: false,
          limit: this.options.max,
          remaining: 0,
          resetAt: this.oldest?.resetAt ?? this.global.resetAt,
          scope: 'capacity',
        }
      }
      bucket = { key, count: 0, resetAt: now + this.options.windowMs }
      if (this.newest) this.newest.next = bucket
      else this.oldest = bucket
      this.newest = bucket
      this.clients.set(key, bucket)
    }
    bucket.count += 1
    return {
      allowed: bucket.count <= this.options.max,
      limit: this.options.max,
      remaining: Math.max(0, this.options.max - bucket.count),
      resetAt: bucket.resetAt,
      scope: 'client',
    }
  }

  get trackedKeyCount(): number {
    return this.clients.size
  }

  private cleanup(now: number): void {
    // Hits never extend the window. Each bucket enters and leaves the queue once.
    while (this.oldest && this.oldest.resetAt <= now) {
      this.clients.delete(this.oldest.key)
      this.oldest = this.oldest.next
    }
    if (!this.oldest) this.newest = undefined
  }
}
