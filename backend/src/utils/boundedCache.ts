export interface BoundedTtlCacheOptions {
  maxEntries: number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * Bounded LRU + TTL cache with shared in-flight Promise deduplication.
 * - Evicts the least-recently-used entry when maxEntries is reached.
 * - Deletes expired entries on read and never serves stale entries.
 * - Deduplicates concurrent loads per key via `inFlight` map without polling loops.
 * - Never poisons cache on rejected promises.
 */
export class BoundedTtlCache<T = unknown> {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();

  constructor(options: BoundedTtlCacheOptions | number) {
    const max = typeof options === 'number' ? options : options.maxEntries;
    if (!Number.isFinite(max) || max < 1) {
      throw new Error(`BoundedTtlCache maxEntries must be >= 1 (got ${max})`);
    }
    this.maxEntries = Math.floor(max);
  }

  get size(): number {
    return this.entries.size;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }

    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }

    // Refresh LRU order (delete + re-insert moves key to tail)
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    if (ttlMs <= 0 || value === null || value === undefined) {
      return;
    }

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      // First purge expired entries; if still at capacity, evict least-recently-used (head)
      const now = Date.now();
      for (const [k, v] of this.entries.entries()) {
        if (v.expiresAt <= now) {
          this.entries.delete(k);
        }
      }
      if (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.entries.delete(oldestKey);
        }
      }
    }

    this.entries.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  getOrLoad<R extends T = T>(
    key: string,
    ttlMs: number,
    loader: () => Promise<R>
  ): Promise<R> {
    const cached = this.get(key);
    if (cached !== undefined) {
      return Promise.resolve(cached as R);
    }

    const existingInFlight = this.inFlight.get(key);
    if (existingInFlight) {
      return existingInFlight as Promise<R>;
    }

    const promise = (async () => {
      try {
        const value = await loader();
        if (value !== null && value !== undefined && ttlMs > 0) {
          this.set(key, value, ttlMs);
        }
        return value;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }
}
