/**
 * Small in-memory TTL cache for public, read-heavy API responses.
 *
 * The cache is deliberately process-local: DiplomaMate runs as one
 * Render instance, and the cached payloads are public data with short
 * TTLs plus explicit invalidation on writes/syncs. Authenticated
 * responses keep the existing `Cache-Control: no-store` behaviour in
 * server.ts; this module only decides whether a public Cache-Control
 * header may be attached.
 */

export type CacheClock = () => number;

export interface TtlCacheOptions {
  /** Maximum live entries kept; oldest entries are evicted first. */
  maxEntries?: number;
  /** Injectable clock for deterministic tests. */
  now?: CacheClock;
}

export interface TtlCacheEntry<T> {
  value: T;
  storedAt: number;
  expiresAt: number;
}

const DEFAULT_MAX_ENTRIES = 1000;

export class TtlCache<T = unknown> {
  private readonly entries = new Map<string, TtlCacheEntry<T>>();
  private readonly maxEntries: number;
  private readonly now: CacheClock;

  constructor(options: TtlCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.now = options.now ?? Date.now;
  }

  get(key: string): T | undefined {
    return this.getEntry(key)?.value;
  }

  getEntry(key: string): TtlCacheEntry<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  has(key: string): boolean {
    return this.getEntry(key) !== undefined;
  }

  set(key: string, value: T, ttlMs: number): void {
    if (!key || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
    // Reinsertion makes the entry the newest for eviction purposes.
    this.entries.delete(key);
    const storedAt = this.now();
    this.entries.set(key, {
      value,
      storedAt,
      expiresAt: storedAt + ttlMs
    });
    this.pruneExpired();
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  /** Exact invalidation. Returns the number of entries removed. */
  invalidateExact(key: string): number {
    return this.entries.delete(key) ? 1 : 0;
  }

  /** Prefix invalidation. Returns the number of entries removed. */
  invalidatePrefix(prefix: string): number {
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Invalidate an exact key when one exists; otherwise treat the
   * argument as a prefix. Route code uses the explicit methods above
   * where the intent matters.
   */
  invalidate(keyOrPrefix: string): number {
    if (this.entries.has(keyOrPrefix)) return this.invalidateExact(keyOrPrefix);
    return this.invalidatePrefix(keyOrPrefix);
  }

  clear(): void {
    this.entries.clear();
  }

  pruneExpired(): number {
    const now = this.now();
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  get size(): number {
    this.pruneExpired();
    return this.entries.size;
  }
}

function normalizeCacheKeyPart(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeCacheKeyPart);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const item = record[key];
      if (item !== undefined) normalized[key] = normalizeCacheKeyPart(item);
    }
    return normalized;
  }
  return value === undefined ? null : value;
}

/**
 * Stable cache key for a route plus its output-changing inputs.
 * Object keys are sorted recursively, so equivalent query objects do
 * not create duplicate entries merely because Express parsed their
 * parameters in a different order.
 */
export function stableCacheKey(route: string, parts: unknown = {}): string {
  return `${route}:${JSON.stringify(normalizeCacheKeyPart(parts))}`;
}

export interface CacheRequestHeaders {
  authorization?: string | string[];
  cookie?: string | string[];
}

function headerText(value: string | string[] | undefined): string {
  return Array.isArray(value) ? value.join('; ') : String(value || '');
}

/**
 * Mirrors the authenticated-response test in server.ts: an
 * Authorization header or the session cookie means the response must
 * keep `no-store`, even when the body itself is public data.
 */
export function hasAuthenticatedCacheMarker(
  headers: CacheRequestHeaders,
  sessionCookieName: string
): boolean {
  return Boolean(
    headerText(headers.authorization) ||
      headerText(headers.cookie).includes(`${sessionCookieName}=`)
  );
}

export function publicCacheControl(ttlSeconds: number): string {
  return `public, max-age=${Math.max(0, Math.floor(ttlSeconds))}, stale-while-revalidate=300`;
}

/**
 * Cache-Control value for a cacheable public GET, or null when the
 * request carries auth markers and the existing no-store header must
 * be left untouched.
 */
export function cacheControlForPublicGet(
  headers: CacheRequestHeaders,
  sessionCookieName: string,
  ttlSeconds: number
): string | null {
  if (hasAuthenticatedCacheMarker(headers, sessionCookieName)) return null;
  return publicCacheControl(ttlSeconds);
}
