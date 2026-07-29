/**
 * Tests for backend/src/services/healthMonitor.ts
 *
 * Acceptance criteria:
 *  ✓ Alert-threshold evaluation logic is covered
 *  ✓ Failure / recovery state transitions are covered
 *
 * Issue: #1234
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HealthMonitor,
  applyResult,
  evaluateStatus,
  type AlertThresholds,
  type HealthCheckResult,
  type ServiceState,
} from './healthMonitor';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeResult(overrides: Partial<HealthCheckResult> = {}): HealthCheckResult {
  return {
    serviceId: 'svc',
    status: 'healthy',
    latencyMs: 100,
    checkedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeState(overrides: Partial<ServiceState> = {}): ServiceState {
  return {
    serviceId: 'svc',
    currentStatus: 'healthy',
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastResult: null,
    ...overrides,
  };
}

const T: AlertThresholds = {
  failureThreshold: 3,
  recoveryThreshold: 2,
  maxLatencyMs: 5_000,
};

// ---------------------------------------------------------------------------
// evaluateStatus — alert-threshold evaluation logic  (AC #1)
// ---------------------------------------------------------------------------

describe('evaluateStatus', () => {
  describe('failure threshold', () => {
    it('keeps previous status when failures have not yet reached the threshold', () => {
      // 1 existing + 1 new = 2, threshold = 3 → still healthy
      const state = makeState({ consecutiveFailures: 1 });
      expect(evaluateStatus(makeResult({ status: 'unhealthy' }), state, T)).toBe('healthy');
    });

    it('marks unhealthy once consecutive failures reach the threshold', () => {
      // 2 existing + 1 new = 3 >= 3
      const state = makeState({ consecutiveFailures: 2 });
      expect(evaluateStatus(makeResult({ status: 'unhealthy' }), state, T)).toBe('unhealthy');
    });

    it('marks unhealthy immediately when threshold is 1', () => {
      const thresholds = { ...T, failureThreshold: 1 };
      expect(
        evaluateStatus(makeResult({ status: 'unhealthy' }), makeState(), thresholds)
      ).toBe('unhealthy');
    });

    it('stays unhealthy when already unhealthy and another failure occurs', () => {
      const state = makeState({ currentStatus: 'unhealthy', consecutiveFailures: 5 });
      expect(evaluateStatus(makeResult({ status: 'unhealthy' }), state, T)).toBe('unhealthy');
    });
  });

  describe('latency threshold', () => {
    it('returns degraded when latency exceeds maxLatencyMs', () => {
      expect(
        evaluateStatus(makeResult({ status: 'healthy', latencyMs: 6_000 }), makeState(), T)
      ).toBe('degraded');
    });

    it('returns healthy when latency equals the maxLatencyMs boundary', () => {
      expect(
        evaluateStatus(makeResult({ status: 'healthy', latencyMs: 5_000 }), makeState(), T)
      ).toBe('healthy');
    });

    it('returns healthy when latency is well below the threshold', () => {
      expect(
        evaluateStatus(makeResult({ status: 'healthy', latencyMs: 200 }), makeState(), T)
      ).toBe('healthy');
    });

    it('ignores null latency (check could not complete)', () => {
      expect(
        evaluateStatus(makeResult({ status: 'healthy', latencyMs: null }), makeState(), T)
      ).toBe('healthy');
    });
  });

  describe('recovery threshold', () => {
    it('stays unhealthy until consecutive successes reach the recovery threshold', () => {
      // 0 existing + 1 new = 1 < 2
      const state = makeState({ currentStatus: 'unhealthy', consecutiveSuccesses: 0 });
      expect(evaluateStatus(makeResult({ status: 'healthy' }), state, T)).toBe('unhealthy');
    });

    it('transitions to healthy when the recovery threshold is met', () => {
      // 1 existing + 1 new = 2 >= 2
      const state = makeState({ currentStatus: 'unhealthy', consecutiveSuccesses: 1 });
      expect(evaluateStatus(makeResult({ status: 'healthy' }), state, T)).toBe('healthy');
    });

    it('recovers immediately when recoveryThreshold is 1', () => {
      const thresholds = { ...T, recoveryThreshold: 1 };
      const state = makeState({ currentStatus: 'unhealthy', consecutiveSuccesses: 0 });
      expect(evaluateStatus(makeResult({ status: 'healthy' }), state, thresholds)).toBe('healthy');
    });
  });
});

// ---------------------------------------------------------------------------
// applyResult — state mutation logic
// ---------------------------------------------------------------------------

describe('applyResult', () => {
  it('resets consecutiveFailures to 0 on success', () => {
    const next = applyResult(
      makeResult({ status: 'healthy', latencyMs: 50 }),
      makeState({ consecutiveFailures: 2 }),
      T
    );
    expect(next.consecutiveFailures).toBe(0);
    expect(next.consecutiveSuccesses).toBe(1);
  });

  it('increments consecutiveFailures on failure', () => {
    const next = applyResult(
      makeResult({ status: 'unhealthy' }),
      makeState({ consecutiveFailures: 1 }),
      T
    );
    expect(next.consecutiveFailures).toBe(2);
    expect(next.consecutiveSuccesses).toBe(0);
  });

  it('stores the latest result', () => {
    const result = makeResult({ latencyMs: 42 });
    const next = applyResult(result, makeState(), T);
    expect(next.lastResult).toBe(result);
  });

  it('does not mutate the original state object', () => {
    const original = makeState({ consecutiveFailures: 0 });
    const snapshot = { ...original };
    applyResult(makeResult({ status: 'unhealthy' }), original, T);
    expect(original).toStrictEqual(snapshot);
  });
});

// ---------------------------------------------------------------------------
// HealthMonitor — scheduling, registration, failure/recovery transitions  (AC #2)
// ---------------------------------------------------------------------------

describe('HealthMonitor', () => {
  let monitor: HealthMonitor;

  beforeEach(() => {
    vi.useFakeTimers();
    monitor = new HealthMonitor({
      intervalMs: 10_000,
      thresholds: { failureThreshold: 3, recoveryThreshold: 2, maxLatencyMs: 5_000 },
    });
  });

  afterEach(() => {
    monitor.stop();
    vi.useRealTimers();
  });

  // --- Registration ---

  describe('register', () => {
    it('initialises service state as healthy', () => {
      monitor.register('api', vi.fn());
      const state = monitor.getState('api');
      expect(state?.currentStatus).toBe('healthy');
      expect(state?.consecutiveFailures).toBe(0);
    });

    it('returns undefined for unregistered services', () => {
      expect(monitor.getState('missing')).toBeUndefined();
    });
  });

  // --- runChecks ---

  describe('runChecks', () => {
    it('calls every registered check function and updates state', async () => {
      const fn = vi.fn().mockResolvedValue(makeResult({ serviceId: 'db', status: 'healthy' }));
      monitor.register('db', fn);

      const results = await monitor.runChecks();

      expect(fn).toHaveBeenCalledOnce();
      expect(results[0].currentStatus).toBe('healthy');
    });

    it('catches thrown errors and marks the service unhealthy', async () => {
      monitor.register('bad', () => Promise.reject(new Error('timeout')));
      const results = await monitor.runChecks();

      expect(results[0].lastResult?.status).toBe('unhealthy');
      expect(results[0].lastResult?.message).toBe('timeout');
    });

    it('marks service degraded when latency exceeds threshold', async () => {
      monitor.register('slow', vi.fn().mockResolvedValue(
        makeResult({ status: 'healthy', latencyMs: 9_000 })
      ));
      const results = await monitor.runChecks();
      expect(results[0].currentStatus).toBe('degraded');
    });

    // AC: failure/recovery state transitions
    it('transitions healthy → unhealthy after failureThreshold consecutive failures', async () => {
      const fn = vi.fn().mockResolvedValue(makeResult({ status: 'unhealthy', latencyMs: null }));
      monitor.register('flaky', fn);

      await monitor.runChecks(); // 1 failure
      await monitor.runChecks(); // 2 failures
      await monitor.runChecks(); // 3 failures → unhealthy

      expect(monitor.getState('flaky')?.currentStatus).toBe('unhealthy');
      expect(monitor.getState('flaky')?.consecutiveFailures).toBe(3);
    });

    it('transitions unhealthy → healthy after recoveryThreshold consecutive successes', async () => {
      const fn = vi
        .fn()
        .mockResolvedValueOnce(makeResult({ status: 'unhealthy' }))
        .mockResolvedValueOnce(makeResult({ status: 'unhealthy' }))
        .mockResolvedValueOnce(makeResult({ status: 'unhealthy' }))
        .mockResolvedValue(makeResult({ status: 'healthy', latencyMs: 50 }));

      const m = new HealthMonitor({
        thresholds: { failureThreshold: 3, recoveryThreshold: 2, maxLatencyMs: 5_000 },
      });
      m.register('recovering', fn);

      // Drive to unhealthy
      await m.runChecks();
      await m.runChecks();
      await m.runChecks();
      expect(m.getState('recovering')?.currentStatus).toBe('unhealthy');

      // First recovery check — still unhealthy (1 of 2 needed)
      await m.runChecks();
      expect(m.getState('recovering')?.currentStatus).toBe('unhealthy');

      // Second recovery check — now healthy
      await m.runChecks();
      expect(m.getState('recovering')?.currentStatus).toBe('healthy');
    });

    it('does not recover early (only one success with threshold=2 keeps unhealthy)', async () => {
      const m = new HealthMonitor({
        thresholds: { failureThreshold: 3, recoveryThreshold: 2, maxLatencyMs: 5_000 },
      });
      m.register('svc', vi.fn().mockResolvedValue(makeResult({ status: 'healthy' })));

      // Manually seed as unhealthy
      const seed = makeState({ currentStatus: 'unhealthy', consecutiveSuccesses: 0 });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (m as any).states.set('svc', seed);

      await m.runChecks();

      expect(m.getState('svc')?.currentStatus).toBe('unhealthy');
      expect(m.getState('svc')?.consecutiveSuccesses).toBe(1);
    });
  });

  // --- getAllStates ---

  describe('getAllStates', () => {
    it('returns empty array when no services are registered', () => {
      expect(monitor.getAllStates()).toEqual([]);
    });

    it('returns one entry per registered service', () => {
      monitor.register('a', vi.fn());
      monitor.register('b', vi.fn());
      expect(monitor.getAllStates()).toHaveLength(2);
    });
  });

  // --- start / stop scheduling ---

  describe('start / stop', () => {
    it('is not running before start()', () => {
      expect(monitor.isRunning()).toBe(false);
    });

    it('is running after start()', () => {
      monitor.start();
      expect(monitor.isRunning()).toBe(true);
    });

    it('stops after stop()', () => {
      monitor.start();
      monitor.stop();
      expect(monitor.isRunning()).toBe(false);
    });

    it('calling start() twice does not create a second timer', () => {
      monitor.start();
      monitor.start();
      expect(monitor.isRunning()).toBe(true);
      monitor.stop();
      expect(monitor.isRunning()).toBe(false);
    });

    it('fires runChecks on each interval tick', async () => {
      const fn = vi.fn().mockResolvedValue(makeResult({ serviceId: 'tick' }));
      monitor.register('tick', fn);
      monitor.start();

      // Advance one tick at a time (avoids the fake-timer infinite-loop guard)
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();

      expect(fn.mock.calls.length).toBeGreaterThanOrEqual(3);
    });
  });
});
