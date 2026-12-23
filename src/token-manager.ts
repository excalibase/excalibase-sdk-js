import type { Session } from "./types";

const FIRST_RETRY_MS = 5_000;
const LONGEST_RETRY_MS = 5 * 60_000;

export type RefreshFn = () => Promise<Session | null>;

export interface TokenManagerOptions {
  session: Session | null;
  refresh: RefreshFn;
  onRefreshed?: (session: Session | null) => void;
  onError?: (error: unknown) => void;
  leadTimeMs?: number;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/**
 * Schedules a token refresh at (expiresAt - leadTime). The refresh callback
 * is responsible for performing the actual network exchange (password
 * refresh_token flow OR api_key re-exchange) and returning the new session.
 */
export class TokenManager {
  private session: Session | null;
  private readonly refresh: RefreshFn;
  private readonly onRefreshed?: (session: Session | null) => void;
  private readonly onError?: (error: unknown) => void;
  private readonly leadTimeMs: number;
  private readonly now: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private handle: unknown = null;
  private stopped = false;
  private started = false;
  private failures = 0;

  constructor(opts: TokenManagerOptions) {
    this.session = opts.session;
    this.refresh = opts.refresh;
    this.onRefreshed = opts.onRefreshed;
    this.onError = opts.onError;
    this.leadTimeMs = opts.leadTimeMs ?? 60_000;
    this.now = opts.now ?? (() => Date.now());
    this.setTimeoutFn = opts.setTimeout ?? defaultSetTimeout;
    this.clearTimeoutFn = opts.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  start(): void {
    this.stopped = false;
    this.started = true;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.handle !== null) {
      this.clearTimeoutFn(this.handle);
      this.handle = null;
    }
  }

  setSession(session: Session | null): void {
    this.session = session;
    if (this.handle !== null) {
      this.clearTimeoutFn(this.handle);
      this.handle = null;
    }
    if (this.started && !this.stopped) {
      this.schedule();
    }
  }

  getSession(): Session | null {
    return this.session;
  }

  private schedule(): void {
    if (this.handle !== null) {
      this.clearTimeoutFn(this.handle);
      this.handle = null;
    }
    if (this.stopped || !this.started || this.session == null) {
      return;
    }
    const msUntilRefresh = Math.max(0, this.session.expiresAt - this.now() - this.leadTimeMs);
    this.handle = this.setTimeoutFn(() => {
      this.handle = null;
      void this.runRefresh();
    }, msUntilRefresh);
  }

  private async runRefresh(): Promise<void> {
    if (this.stopped) return;
    try {
      const next = await this.refresh();
      if (this.stopped) return;
      this.failures = 0;
      this.session = next;
      this.onRefreshed?.(next);
      this.schedule();
    } catch (error) {
      this.onError?.(error);
      this.scheduleRetry();
    }
  }

  /** A refresh that failed (network down, server restarting) is tried again, less often each time. */
  private scheduleRetry(): void {
    // A session set while the failed refresh was running already has its own timer.
    if (this.stopped || !this.started || this.session == null || this.handle !== null) return;
    const wait = Math.min(LONGEST_RETRY_MS, FIRST_RETRY_MS * 2 ** this.failures);
    this.failures += 1;
    this.handle = this.setTimeoutFn(() => {
      this.handle = null;
      void this.runRefresh();
    }, wait);
  }
}

// A refresh timer must never keep a Node script alive; browsers return a number, which has no unref.
function defaultSetTimeout(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref(): void }).unref();
  }
  return handle;
}

export function computeExpiresAt(expiresInSeconds: number, now: number = Date.now()): number {
  return now + Math.max(0, expiresInSeconds) * 1000;
}
