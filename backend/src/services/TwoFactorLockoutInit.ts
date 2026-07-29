/**
 * TwoFactorLockoutInit
 *
 * Wires the pluggable lockout store into twoFactorService at startup.
 *
 * Environment rules:
 *  - NODE_ENV === 'test' or no Redis client provided → InMemoryLockoutStore
 *  - All other environments with a Redis client → RedisLockoutStore
 */

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface LockoutStore {
  incrementFailures(userId: string): Promise<number>;
  getFailureCount(userId: string): Promise<number>;
  resetFailures(userId: string): Promise<void>;
  isLockedOut(userId: string): Promise<boolean>;
  lockOut(userId: string, durationMs: number): Promise<void>;
}

export interface TwoFactorService {
  lockoutStore: LockoutStore | null;
}

// Minimal Redis client shape required by RedisLockoutStore
export interface RedisClient {
  incr(key: string): Promise<number>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<number>;
  set(key: string, value: string, options: { PX: number }): Promise<string | null>;
  exists(key: string): Promise<number>;
}

// ---------------------------------------------------------------------------
// InMemoryLockoutStore  (test / fallback)
// ---------------------------------------------------------------------------

export class InMemoryLockoutStore implements LockoutStore {
  private failures = new Map<string, number>();
  private lockouts = new Map<string, number>(); // userId → expiry timestamp (ms)

  async incrementFailures(userId: string): Promise<number> {
    const next = (this.failures.get(userId) ?? 0) + 1;
    this.failures.set(userId, next);
    return next;
  }

  async getFailureCount(userId: string): Promise<number> {
    return this.failures.get(userId) ?? 0;
  }

  async resetFailures(userId: string): Promise<void> {
    this.failures.delete(userId);
    this.lockouts.delete(userId);
  }

  async isLockedOut(userId: string): Promise<boolean> {
    const expiry = this.lockouts.get(userId);
    if (expiry === undefined) return false;
    if (Date.now() < expiry) return true;
    this.lockouts.delete(userId);
    return false;
  }

  async lockOut(userId: string, durationMs: number): Promise<void> {
    this.lockouts.set(userId, Date.now() + durationMs);
  }
}

// ---------------------------------------------------------------------------
// RedisLockoutStore  (production)
// ---------------------------------------------------------------------------

export class RedisLockoutStore implements LockoutStore {
  private readonly prefix: string;

  constructor(
    private readonly redis: RedisClient,
    keyPrefix = 'lockout:'
  ) {
    this.prefix = keyPrefix;
  }

  private failKey(userId: string) {
    return `${this.prefix}failures:${userId}`;
  }

  private lockKey(userId: string) {
    return `${this.prefix}locked:${userId}`;
  }

  async incrementFailures(userId: string): Promise<number> {
    return this.redis.incr(this.failKey(userId));
  }

  async getFailureCount(userId: string): Promise<number> {
    const val = await this.redis.get(this.failKey(userId));
    return val ? parseInt(val, 10) : 0;
  }

  async resetFailures(userId: string): Promise<void> {
    await this.redis.del(this.failKey(userId));
    await this.redis.del(this.lockKey(userId));
  }

  async isLockedOut(userId: string): Promise<boolean> {
    return (await this.redis.exists(this.lockKey(userId))) === 1;
  }

  async lockOut(userId: string, durationMs: number): Promise<void> {
    await this.redis.set(this.lockKey(userId), '1', { PX: durationMs });
  }
}

// ---------------------------------------------------------------------------
// Factory + init
// ---------------------------------------------------------------------------

/**
 * Returns the appropriate store for the current environment.
 * Pass a Redis client to get RedisLockoutStore in non-test envs.
 */
export function createLockoutStore(redis?: RedisClient | null): LockoutStore {
  if (process.env.NODE_ENV === 'test' || !redis) {
    return new InMemoryLockoutStore();
  }
  return new RedisLockoutStore(redis);
}

/**
 * Call once at application startup to attach the lockout store to
 * twoFactorService before any authentication handlers run.
 */
export function initLockoutStore(
  twoFactorService: TwoFactorService,
  redis?: RedisClient | null
): void {
  twoFactorService.lockoutStore = createLockoutStore(redis);
}
