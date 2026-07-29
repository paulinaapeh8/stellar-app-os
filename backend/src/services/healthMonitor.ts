/**
 * healthMonitor — backend/src/services/healthMonitor.ts
 *
 * Manages periodic health checks against registered services, evaluates
 * alert thresholds, and tracks failure / recovery state transitions.
 *
 * This is the live, actually-imported implementation (not the orphaned
 * module copy at backend/src/modules/health/services/healthMonitor.ts).
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ServiceStatus = 'healthy' | 'degraded' | 'unhealthy';

export interface HealthCheckResult {
  serviceId: string;
  status: ServiceStatus;
  /** Round-trip latency in ms, or null when the check could not complete. */
  latencyMs: number | null;
  checkedAt: string; // ISO timestamp
  message?: string;
}

export interface ServiceState {
  serviceId: string;
  currentStatus: ServiceStatus;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastResult: HealthCheckResult | null;
}

export interface AlertThresholds {
  /** Consecutive failures before the service is marked unhealthy. */
  failureThreshold: number;
  /** Consecutive successes needed to recover from unhealthy → healthy. */
  recoveryThreshold: number;
  /** Latency above this (ms) marks the result as degraded. */
  maxLatencyMs: number;
}

export type HealthCheckFn = (serviceId: string) => Promise<HealthCheckResult>;

export interface MonitorOptions {
  intervalMs?: number;
  thresholds?: Partial<AlertThresholds>;
}

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

const DEFAULT_THRESHOLDS: AlertThresholds = {
  failureThreshold: 3,
  recoveryThreshold: 2,
  maxLatencyMs: 5_000,
};

// ---------------------------------------------------------------------------
// Pure evaluation helpers (exported for direct unit-testing)
// ---------------------------------------------------------------------------

/**
 * Determine the effective service status given a raw result, the previous
 * service state, and the configured thresholds.
 */
export function evaluateStatus(
  result: HealthCheckResult,
  previous: ServiceState,
  thresholds: AlertThresholds
): ServiceStatus {
  // --- Failure path ---
  if (result.status === 'unhealthy') {
    const newFailures = previous.consecutiveFailures + 1;
    return newFailures >= thresholds.failureThreshold ? 'unhealthy' : previous.currentStatus;
  }

  // --- Latency breach → degraded (does not count as a failure) ---
  if (result.latencyMs !== null && result.latencyMs > thresholds.maxLatencyMs) {
    return 'degraded';
  }

  // --- Recovery path: require N consecutive successes to leave unhealthy ---
  if (previous.currentStatus === 'unhealthy') {
    const newSuccesses = previous.consecutiveSuccesses + 1;
    return newSuccesses >= thresholds.recoveryThreshold ? 'healthy' : 'unhealthy';
  }

  return 'healthy';
}

/**
 * Apply a check result to the current service state and return the next
 * state immutably.
 */
export function applyResult(
  result: HealthCheckResult,
  current: ServiceState,
  thresholds: AlertThresholds
): ServiceState {
  const nextStatus = evaluateStatus(result, current, thresholds);
  const failed = result.status === 'unhealthy';

  return {
    serviceId: current.serviceId,
    currentStatus: nextStatus,
    consecutiveFailures: failed ? current.consecutiveFailures + 1 : 0,
    consecutiveSuccesses: failed ? 0 : current.consecutiveSuccesses + 1,
    lastResult: result,
  };
}

// ---------------------------------------------------------------------------
// HealthMonitor class
// ---------------------------------------------------------------------------

export class HealthMonitor {
  private readonly services = new Map<string, HealthCheckFn>();
  private readonly states = new Map<string, ServiceState>();
  private readonly thresholds: AlertThresholds;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: MonitorOptions = {}) {
    this.intervalMs = options.intervalMs ?? 30_000;
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...options.thresholds };
  }

  /** Register a service and initialise its state as healthy. */
  register(serviceId: string, checkFn: HealthCheckFn): void {
    this.services.set(serviceId, checkFn);
    this.states.set(serviceId, {
      serviceId,
      currentStatus: 'healthy',
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      lastResult: null,
    });
  }

  getState(serviceId: string): ServiceState | undefined {
    return this.states.get(serviceId);
  }

  getAllStates(): ServiceState[] {
    return Array.from(this.states.values());
  }

  /** Run all registered checks immediately and return the updated states. */
  async runChecks(): Promise<ServiceState[]> {
    const updated: ServiceState[] = [];

    await Promise.all(
      Array.from(this.services.entries()).map(async ([serviceId, checkFn]) => {
        let result: HealthCheckResult;
        try {
          result = await checkFn(serviceId);
        } catch (err) {
          result = {
            serviceId,
            status: 'unhealthy',
            latencyMs: null,
            checkedAt: new Date().toISOString(),
            message: err instanceof Error ? err.message : String(err),
          };
        }

        const current = this.states.get(serviceId)!;
        const next = applyResult(result, current, this.thresholds);
        this.states.set(serviceId, next);
        updated.push(next);
      })
    );

    return updated;
  }

  /** Start the background polling loop. Idempotent. */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.runChecks();
    }, this.intervalMs);
  }

  /** Stop the background polling loop. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  isRunning(): boolean {
    return this.timer !== null;
  }
}
