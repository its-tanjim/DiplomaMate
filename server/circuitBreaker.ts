/**
 * Minimal circuit breaker for outbound service calls.
 *
 * State machine:
 * - closed: calls pass; consecutive failures are counted.
 * - open: calls fail fast until the cooldown elapses.
 * - half-open: exactly one probe call is admitted. Probe success
 *   closes the breaker; probe failure re-opens it for another
 *   cooldown.
 *
 * The clock is injectable so the state transitions can be tested
 * deterministically without waiting for real cooldowns.
 */

export type CircuitBreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  name: string;
  /** Consecutive failures required to open the breaker. */
  failureThreshold?: number;
  /** How long an open breaker rejects calls before probing. */
  cooldownMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Receives one line per state transition. Defaults to console.warn. */
  logger?: (message: string) => void;
}

export interface CircuitBreakerSnapshot {
  name: string;
  state: CircuitBreakerState;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownMs: number;
  openedAt: number | null;
  nextRetryAt: number | null;
  probeInFlight: boolean;
}

export const CIRCUIT_BREAKER_FAILURE_THRESHOLD = 3;
export const CIRCUIT_BREAKER_COOLDOWN_MS = 30 * 60 * 1000;

export class CircuitBreaker {
  readonly name: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly logger: (message: string) => void;

  private state: CircuitBreakerState = 'closed';
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private probeInFlight = false;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = Math.max(
      1,
      Math.floor(options.failureThreshold ?? CIRCUIT_BREAKER_FAILURE_THRESHOLD)
    );
    this.cooldownMs = Math.max(0, Math.floor(options.cooldownMs ?? CIRCUIT_BREAKER_COOLDOWN_MS));
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? ((message) => console.warn(message));
  }

  private transition(next: CircuitBreakerState, detail: string): void {
    if (this.state === next) return;
    const previous = this.state;
    this.state = next;
    this.logger(`[CircuitBreaker:${this.name}] ${previous} -> ${next}: ${detail}`);
  }

  private refreshOpenState(): void {
    if (this.state !== 'open' || this.openedAt === null) return;
    if (this.now() - this.openedAt >= this.cooldownMs) {
      this.transition('half-open', 'cooldown elapsed; next call is the probe');
    }
  }

  /**
   * Ask permission to make one outbound call. In half-open state the
   * first caller becomes the single probe; concurrent callers are
   * rejected until that probe records success or failure.
   *
   * `bypassOpen` is for an explicit operator-triggered probe (for
   * example an admin forcing a BTEB sync): it admits one probe even
   * before the cooldown has elapsed.
   */
  tryAcquire(options: { bypassOpen?: boolean } = {}): boolean {
    this.refreshOpenState();
    if (this.state === 'closed') return true;
    if (this.state === 'open') {
      if (!options.bypassOpen) return false;
      this.transition('half-open', 'operator bypass admitted one probe');
    }
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.probeInFlight = false;
    this.openedAt = null;
    this.transition('closed', 'call succeeded');
  }

  recordFailure(): void {
    const wasProbe = this.state === 'half-open' || this.probeInFlight;
    this.probeInFlight = false;
    this.consecutiveFailures += 1;
    if (wasProbe || this.consecutiveFailures >= this.failureThreshold) {
      this.openedAt = this.now();
      this.consecutiveFailures = Math.max(this.consecutiveFailures, this.failureThreshold);
      this.transition(
        'open',
        wasProbe
          ? 'probe failed; calls paused for the cooldown'
          : `${this.consecutiveFailures} consecutive failures; calls paused for the cooldown`
      );
    }
  }

  getState(): CircuitBreakerState {
    this.refreshOpenState();
    return this.state;
  }

  snapshot(): CircuitBreakerSnapshot {
    this.refreshOpenState();
    const nextRetryAt =
      this.state === 'open' && this.openedAt !== null
        ? this.openedAt + this.cooldownMs
        : this.state === 'half-open'
          ? this.now()
          : null;
    return {
      name: this.name,
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      cooldownMs: this.cooldownMs,
      openedAt: this.openedAt,
      nextRetryAt,
      probeInFlight: this.probeInFlight
    };
  }

  /** Human-readable pause message for status surfaces. */
  pausedMessage(subject: string): string {
    const snap = this.snapshot();
    const retryText = snap.nextRetryAt
      ? ` It will retry after ${new Date(snap.nextRetryAt).toISOString()}.`
      : '';
    return `${subject} paused after repeated failures.${retryText}`;
  }

  reset(): void {
    this.state = 'closed';
    this.consecutiveFailures = 0;
    this.openedAt = null;
    this.probeInFlight = false;
  }
}
