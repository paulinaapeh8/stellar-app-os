/**
 * Tests for backend/src/services/TwoFactorLockoutInit.ts
 *
 * Acceptance criteria:
 *  ✓ A lockout store is registered on twoFactorService after init
 *  ✓ The correct store implementation is selected per environment
 *
 * Issue: #1233
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createLockoutStore,
  initLockoutStore,
  InMemoryLockoutStore,
  RedisLockoutStore,
  type TwoFactorService,
  type RedisClient,
} from './TwoFactorLockoutInit';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTwoFactorService(): TwoFactorService {
  return { lockoutStore: null };
}

/** Minimal in-memory Redis stub */
function makeRedisClient(): RedisClient {
  const data: Record<string, string> = {};
  const locks: Record<string, boolean> = {};

  return {
    incr: vi.fn(async (key: string) => {
      const next = parseInt(data[key] ?? '0', 10) + 1;
      data[key] = String(next);
      return next;
    }),
    get: vi.fn(async (key: string) => data[key] ?? null),
    del: vi.fn(async (key: string) => {
      const had = key in data || key in locks ? 1 : 0;
      delete data[key];
      delete locks[key];
      return had;
    }),
    set: vi.fn(async (key: string, _v: string, _opts: { PX: number }) => {
      locks[key] = true;
      return 'OK' as string | null;
    }),
    exists: vi.fn(async (key: string) => (locks[key] ? 1 : 0)),
  };
}

// ---------------------------------------------------------------------------
// initLockoutStore — AC: store is registered on twoFactorService
// ---------------------------------------------------------------------------

describe('initLockoutStore', () => {
  it('registers a lockout store on twoFactorService after init', () => {
    const service = makeTwoFactorService();
    expect(service.lockoutStore).toBeNull();

    initLockoutStore(service);

    expect(service.lockoutStore).not.toBeNull();
  });

  it('replaces a previously registered store on subsequent calls', () => {
    const service = makeTwoFactorService();
    initLockoutStore(service);
    const first = service.lockoutStore;

    initLockoutStore(service);

    expect(service.lockoutStore).not.toBeNull();
    expect(service.lockoutStore).not.toBe(first);
  });

  // --- AC: correct implementation per environment ---

  describe('environment-based store selection', () => {
    const originalEnv = process.env.NODE_ENV;
    afterEach(() => { process.env.NODE_ENV = originalEnv; });

    it('uses InMemoryLockoutStore in test environment (NODE_ENV=test)', () => {
      process.env.NODE_ENV = 'test';
      const service = makeTwoFactorService();

      initLockoutStore(service);

      expect(service.lockoutStore).toBeInstanceOf(InMemoryLockoutStore);
    });

    it('uses InMemoryLockoutStore in test env even when Redis client is provided', () => {
      process.env.NODE_ENV = 'test';
      const service = makeTwoFactorService();

      initLockoutStore(service, makeRedisClient());

      expect(service.lockoutStore).toBeInstanceOf(InMemoryLockoutStore);
    });

    it('uses RedisLockoutStore in production when Redis client is provided', () => {
      process.env.NODE_ENV = 'production';
      const service = makeTwoFactorService();

      initLockoutStore(service, makeRedisClient());

      // AC: Redis-backed implementation is selected in non-test environments
      expect(service.lockoutStore).toBeInstanceOf(RedisLockoutStore);
    });

    it('falls back to InMemoryLockoutStore in production when no Redis client', () => {
      process.env.NODE_ENV = 'production';
      const service = makeTwoFactorService();

      initLockoutStore(service, null);

      expect(service.lockoutStore).toBeInstanceOf(InMemoryLockoutStore);
    });
  });
});

// ---------------------------------------------------------------------------
// createLockoutStore — factory
// ---------------------------------------------------------------------------

describe('createLockoutStore', () => {
  const originalEnv = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = originalEnv; });

  it('returns InMemoryLockoutStore when NODE_ENV is test', () => {
    process.env.NODE_ENV = 'test';
    expect(createLockoutStore()).toBeInstanceOf(InMemoryLockoutStore);
  });

  it('returns InMemoryLockoutStore when no Redis client is passed', () => {
    process.env.NODE_ENV = 'production';
    expect(createLockoutStore(null)).toBeInstanceOf(InMemoryLockoutStore);
  });

  it('returns RedisLockoutStore when a Redis client is provided in non-test env', () => {
    process.env.NODE_ENV = 'production';
    expect(createLockoutStore(makeRedisClient())).toBeInstanceOf(RedisLockoutStore);
  });
});

// ---------------------------------------------------------------------------
// InMemoryLockoutStore
// ---------------------------------------------------------------------------

describe('InMemoryLockoutStore', () => {
  let store: InMemoryLockoutStore;

  beforeEach(() => { store = new InMemoryLockoutStore(); });

  describe('incrementFailures', () => {
    it('starts at 0 and increments on each call', async () => {
      expect(await store.incrementFailures('u1')).toBe(1);
      expect(await store.incrementFailures('u1')).toBe(2);
      expect(await store.incrementFailures('u1')).toBe(3);
    });

    it('tracks failures independently per user', async () => {
      await store.incrementFailures('alice');
      await store.incrementFailures('alice');
      await store.incrementFailures('bob');

      expect(await store.getFailureCount('alice')).toBe(2);
      expect(await store.getFailureCount('bob')).toBe(1);
    });
  });

  describe('getFailureCount', () => {
    it('returns 0 for unknown users', async () => {
      expect(await store.getFailureCount('ghost')).toBe(0);
    });

    it('returns the current count after increments', async () => {
      await store.incrementFailures('u2');
      await store.incrementFailures('u2');
      expect(await store.getFailureCount('u2')).toBe(2);
    });
  });

  describe('resetFailures', () => {
    it('resets the failure count to 0', async () => {
      await store.incrementFailures('u3');
      await store.incrementFailures('u3');
      await store.resetFailures('u3');
      expect(await store.getFailureCount('u3')).toBe(0);
    });

    it('clears an active lockout', async () => {
      await store.lockOut('u3', 60_000);
      expect(await store.isLockedOut('u3')).toBe(true);
      await store.resetFailures('u3');
      expect(await store.isLockedOut('u3')).toBe(false);
    });

    it('is idempotent for unknown users', async () => {
      await expect(store.resetFailures('nobody')).resolves.not.toThrow();
    });
  });

  describe('lockOut / isLockedOut', () => {
    it('marks a user locked out for the given duration', async () => {
      await store.lockOut('u4', 60_000);
      expect(await store.isLockedOut('u4')).toBe(true);
    });

    it('returns false for users who have never been locked out', async () => {
      expect(await store.isLockedOut('clean')).toBe(false);
    });

    it('returns false after the lockout window expires', async () => {
      vi.useFakeTimers();
      await store.lockOut('u5', 1_000);
      expect(await store.isLockedOut('u5')).toBe(true);

      vi.advanceTimersByTime(1_500);
      expect(await store.isLockedOut('u5')).toBe(false);
      vi.useRealTimers();
    });
  });
});

// ---------------------------------------------------------------------------
// RedisLockoutStore
// ---------------------------------------------------------------------------

describe('RedisLockoutStore', () => {
  let redis: ReturnType<typeof makeRedisClient>;
  let store: RedisLockoutStore;

  beforeEach(() => {
    redis = makeRedisClient();
    store = new RedisLockoutStore(redis);
  });

  describe('incrementFailures', () => {
    it('delegates to redis.incr and returns the incremented count', async () => {
      expect(await store.incrementFailures('u1')).toBe(1);
      expect(redis.incr).toHaveBeenCalledWith('lockout:failures:u1');
    });

    it('increments correctly across multiple calls', async () => {
      expect(await store.incrementFailures('u2')).toBe(1);
      expect(await store.incrementFailures('u2')).toBe(2);
    });
  });

  describe('getFailureCount', () => {
    it('returns 0 for a key that has never been set', async () => {
      expect(await store.getFailureCount('unknown')).toBe(0);
      expect(redis.get).toHaveBeenCalledWith('lockout:failures:unknown');
    });

    it('returns the stored count after increments', async () => {
      await store.incrementFailures('u3');
      await store.incrementFailures('u3');
      expect(await store.getFailureCount('u3')).toBe(2);
    });
  });

  describe('resetFailures', () => {
    it('calls redis.del for both the failure and lock keys', async () => {
      await store.resetFailures('u4');
      expect(redis.del).toHaveBeenCalledWith('lockout:failures:u4');
      expect(redis.del).toHaveBeenCalledWith('lockout:locked:u4');
    });
  });

  describe('isLockedOut', () => {
    it('returns false when no lock key exists', async () => {
      expect(await store.isLockedOut('u5')).toBe(false);
      expect(redis.exists).toHaveBeenCalledWith('lockout:locked:u5');
    });

    it('returns true after lockOut is called', async () => {
      await store.lockOut('u5', 60_000);
      expect(await store.isLockedOut('u5')).toBe(true);
    });
  });

  describe('lockOut', () => {
    it('calls redis.set with the correct key and PX option', async () => {
      await store.lockOut('u6', 30_000);
      expect(redis.set).toHaveBeenCalledWith('lockout:locked:u6', '1', { PX: 30_000 });
    });
  });

  describe('custom keyPrefix', () => {
    it('uses the provided prefix for all keys', async () => {
      const custom = new RedisLockoutStore(redis, '2fa:');
      await custom.incrementFailures('u7');
      expect(redis.incr).toHaveBeenCalledWith('2fa:failures:u7');
    });
  });
});
