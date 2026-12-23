/**
 * One GraphQL subscription over graphql-transport-ws: open the socket,
 * authenticate in `connection_init` (a browser cannot set headers on a
 * WebSocket), wait for the ack, subscribe, deliver each `next`, and complete
 * on `unsubscribe()`. Each subscription has its own socket.
 *
 * A subscription that was accepted connects again when its socket drops for a
 * passing reason (the server restarting or full, the network), for as long as
 * it is subscribed. The wait is random and grows with each failure, so that the
 * clients of a restarted server do not all return at once. It only comes back
 * as the user it was accepted for. Changes made while disconnected are not sent
 * again.
 */
import { AuthError, ConfigError, NetworkError } from "./errors";
import type { Subscription } from "./types";

export interface SubscriptionHandlers<T> {
  /** Each event's `data`. */
  next: (data: T) => void;
  /** The subscription has ended for a reason that trying again would not cure. */
  error?: (error: Error) => void;
  /**
   * The subscription is back after a dropped socket. Changes made in between
   * were not delivered: read the data once again here.
   */
  reconnect?: () => void;
  /** The socket of a live subscription dropped; it is being connected again. */
  disconnect?: (close: { code: number; reason: string }) => void;
  /** The server ended the subscription. */
  complete?: () => void;
}

/** The parts of a WebSocket the subscription uses; the browser's and the `ws` package's both fit. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
}

export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocketLike;

export interface SubscribeRequest {
  url: string;
  query: string;
  variables?: Record<string, unknown>;
  /** Built when the socket opens, so it carries the session current at that moment. */
  connectionPayload: () => Record<string, unknown>;
  /** Who is signed in now: a subscription only reconnects for the one it was accepted for. */
  identity: () => string;
  /** The access token the next connection would send. */
  accessToken: () => string | null;
  /** Refreshes the session first if its token has expired, for instance after the machine slept. */
  renew: () => Promise<void>;
  WebSocket: WebSocketConstructor;
}

const PROTOCOL = "graphql-transport-ws";
const SUBSCRIPTION_ID = "1";
const OPEN = 1;
const NORMAL_CLOSE = 1000;
/** Going away, abnormal closure, server error, service restart, try again later. */
const PASSING_CLOSES: ReadonlySet<number> = new Set([1001, 1006, 1011, 1012, 1013]);
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;
/** A connection has to last this long before the waits start again from the shortest. */
const STABLE_AFTER_MS = 10_000;
/** A socket the server has not accepted by then will not be. */
const ACCEPT_WITHIN_MS = 20_000;
/** How long a close may follow an error before the socket is taken to be gone without one. */
const CLOSE_AFTER_ERROR_MS = 1_000;
const TOKEN_EXPIRED_CLOSE = 4401;
/** Refusals of a subscription that pass by themselves. */
const PASSING_REFUSALS = /^(permissions_unavailable|project_unavailable|project_paused|Too many subscriptions)/;

interface Message {
  type?: string;
  id?: string;
  payload?: unknown;
}

export function resolveWebSocket(explicit: unknown): WebSocketConstructor {
  const ctor = explicit ?? (globalThis as { WebSocket?: unknown }).WebSocket;
  if (typeof ctor !== "function") {
    throw new ConfigError(
      "This runtime has no WebSocket. Pass one as the `WebSocket` option of createClient, e.g. `import WebSocket from \"ws\"`.",
    );
  }
  return ctor as WebSocketConstructor;
}

export function subscribe<T>(request: SubscribeRequest, handlers: SubscriptionHandlers<T>): Subscription {
  const live = new LiveSubscription(request, handlers);
  return { unsubscribe: () => live.unsubscribe() };
}

/** The browser's online event, where there is one. */
function network(): {
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
} {
  return globalThis as unknown as ReturnType<typeof network>;
}

/** One subscription across as many sockets as it takes. */
class LiveSubscription<T> {
  private socket: WebSocketLike | null = null;
  private finished = false;
  /** Who the server first accepted this subscription for; null until then. */
  private owner: string | null = null;
  private connectingAs = "";
  private sentToken: string | null = null;
  private resubscribing = false;
  private disconnected = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private acceptTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly online = (): void => {
    if (this.retryTimer === undefined) return;
    clearTimeout(this.retryTimer);
    void this.connectAgain();
  };

  constructor(
    private readonly request: SubscribeRequest,
    private readonly handlers: SubscriptionHandlers<T>,
  ) {
    network().addEventListener?.("online", this.online);
    this.open();
  }

  unsubscribe(): void {
    if (this.finished) return;
    if (this.socket?.readyState === OPEN) this.send({ type: "complete", id: SUBSCRIPTION_ID });
    this.finish();
  }

  private open(): void {
    const socket = new this.request.WebSocket(this.request.url, PROTOCOL);
    this.socket = socket;
    const current = (): boolean => !this.finished && this.socket === socket;
    socket.onopen = () => {
      if (current()) this.authenticate();
    };
    socket.onmessage = (event) => {
      if (current()) this.receive(event.data);
    };
    const gone = (): void => {
      if (current()) this.closed({ code: 1006, reason: "" });
    };
    this.acceptTimer = setTimeout(gone, ACCEPT_WITHIN_MS);
    // onclose follows with the code, except in Node's own WebSocket, which reports a refused connection only here.
    socket.onerror = () => {
      setTimeout(gone, CLOSE_AFTER_ERROR_MS);
    };
    socket.onclose = (event) => {
      if (current()) this.closed(event);
    };
  }

  private authenticate(): void {
    if (this.userChanged()) return;
    this.connectingAs = this.request.identity();
    this.sentToken = this.request.accessToken();
    this.send({ type: "connection_init", payload: this.request.connectionPayload() });
  }

  private receive(data: unknown): void {
    const message = parse(data);
    switch (message?.type) {
      case "connection_ack":
        this.acknowledged();
        break;
      case "ping":
        this.send({ type: "pong" });
        break;
      case "pong":
        this.confirmed();
        break;
      case "next":
        if (message.id === SUBSCRIPTION_ID) this.handlers.next(dataOf<T>(message.payload));
        break;
      case "error":
        if (message.id === SUBSCRIPTION_ID) this.refused(errorText(message.payload, "subscription refused"));
        break;
      case "connection_error":
        this.connectionRefused(errorText(message.payload, "connection refused"));
        break;
      case "complete":
        if (message.id === SUBSCRIPTION_ID) {
          this.finish();
          this.handlers.complete?.();
        }
        break;
      default:
        break;
    }
  }

  private acknowledged(): void {
    clearTimeout(this.acceptTimer);
    this.send({ type: "subscribe", id: SUBSCRIPTION_ID, payload: subscribePayload(this.request) });
    this.stableTimer = setTimeout(() => (this.attempts = 0), STABLE_AFTER_MS);
    if (this.owner === null) {
      this.owner = this.connectingAs;
      return;
    }
    // The server handles messages in order, so its pong says the subscription before the ping is in place.
    this.resubscribing = true;
    this.send({ type: "ping" });
  }

  private confirmed(): void {
    if (!this.resubscribing) return;
    this.resubscribing = false;
    this.disconnected = false;
    this.handlers.reconnect?.();
  }

  private refused(reason: string): void {
    if (this.resubscribing && PASSING_REFUSALS.test(reason)) this.retry();
    else this.fail(new NetworkError(reason));
  }

  private connectionRefused(reason: string): void {
    const error = new NetworkError(reason);
    if (this.owner !== null && /token/i.test(reason)) void this.signInAgain(error);
    else this.fail(error);
  }

  private closed(close: { code: number; reason: string }): void {
    const reason = close.reason ? `: ${close.reason}` : "";
    const error = new NetworkError(`realtime connection closed (${close.code}${reason})`);
    if (this.owner === null) {
      this.fail(error);
    } else if (close.code === TOKEN_EXPIRED_CLOSE && close.reason === "token_expired") {
      void this.signInAgain(error);
    } else if (PASSING_CLOSES.has(close.code)) {
      this.lost(close);
      this.retry();
    } else {
      this.fail(error);
    }
  }

  private lost(close: { code: number; reason: string }): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.handlers.disconnect?.({ code: close.code, reason: close.reason });
  }

  /** The server would not take the token: go on only with a newer one of the same user. */
  private async signInAgain(error: Error): Promise<void> {
    const refusedToken = this.sentToken;
    this.drop();
    await this.request.renew().catch(() => undefined);
    if (this.finished || this.userChanged()) return;
    if (this.request.accessToken() === refusedToken) {
      this.fail(error);
      return;
    }
    this.lost({ code: TOKEN_EXPIRED_CLOSE, reason: "token_expired" });
    this.retry();
  }

  private retry(): void {
    this.drop();
    const longest = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** this.attempts);
    this.attempts += 1;
    this.retryTimer = setTimeout(() => void this.connectAgain(), Math.random() * longest);
  }

  private async connectAgain(): Promise<void> {
    this.retryTimer = undefined;
    // A refresh that fails for now is not the end: the server judges the token, and the next attempt refreshes again.
    await this.request.renew().catch(() => undefined);
    if (this.finished || this.userChanged()) return;
    this.open();
  }

  /** Ends the subscription when the user it was accepted for has signed out or another has signed in. */
  private userChanged(): boolean {
    if (this.owner === null || this.request.identity() === this.owner) return false;
    this.fail(new AuthError("the signed-in user changed, so the subscription ended", "session_changed"));
    return true;
  }

  /** Lets the current socket go: nothing it still says is heard. */
  private drop(code = NORMAL_CLOSE): void {
    const socket = this.socket;
    this.socket = null;
    this.resubscribing = false;
    clearTimeout(this.stableTimer);
    clearTimeout(this.acceptTimer);
    socket?.close(code);
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    clearTimeout(this.retryTimer);
    network().removeEventListener?.("online", this.online);
    this.drop();
  }

  private fail(error: Error): void {
    if (this.finished) return;
    this.finish();
    this.handlers.error?.(error);
  }

  private send(message: Message): void {
    this.socket?.send(JSON.stringify(message));
  }
}

function subscribePayload(request: SubscribeRequest): Record<string, unknown> {
  return request.variables === undefined
    ? { query: request.query }
    : { query: request.query, variables: request.variables };
}

function parse(data: unknown): Message | null {
  try {
    const parsed: unknown = JSON.parse(String(data));
    return parsed != null && typeof parsed === "object" ? (parsed as Message) : null;
  } catch {
    return null;
  }
}

function dataOf<T>(payload: unknown): T {
  return (payload as { data?: T } | undefined)?.data as T;
}

function errorText(payload: unknown, fallback: string): string {
  const first = Array.isArray(payload) ? payload[0] : payload;
  const message = (first as { message?: unknown } | undefined)?.message;
  return typeof message === "string" && message.length > 0 ? message : fallback;
}
