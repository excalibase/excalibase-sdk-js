/**
 * One GraphQL subscription over graphql-transport-ws: open the socket,
 * authenticate in `connection_init` (a browser cannot set headers on a
 * WebSocket), wait for the ack, subscribe, deliver each `next`, and complete
 * on `unsubscribe()`. Each subscription has its own socket.
 *
 * A subscription that was accepted connects again when its socket drops for a
 * passing reason (the server restarting or full, the network). The wait is
 * random and grows with each failure, so that the clients of a restarted server
 * do not all return at once. Changes made while disconnected are not sent again.
 */
import { ConfigError, NetworkError } from "./errors";
import type { Subscription } from "./types";

export interface SubscriptionHandlers<T> {
  /** Each event's `data`. */
  next: (data: T) => void;
  /** The server refused the connection or the subscription, or the socket dropped for good. */
  error?: (error: Error) => void;
  /**
   * The subscription is back after a dropped socket. Changes made in between
   * were not delivered: read the data once again here.
   */
  reconnect?: () => void;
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
  WebSocket: WebSocketConstructor;
}

const PROTOCOL = "graphql-transport-ws";
const SUBSCRIPTION_ID = "1";
const OPEN = 1;
const NORMAL_CLOSE = 1000;
/** Going away, abnormal closure, server error, service restart, try again later. */
const PASSING_CLOSES: ReadonlySet<number> = new Set([1001, 1006, 1011, 1012, 1013]);
const MAX_ATTEMPTS = 10;
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;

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
  let socket: WebSocketLike;
  let finished = false;
  let accepted = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (code = NORMAL_CLOSE): void => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    socket.close(code);
  };
  const fail = (error: Error): void => {
    if (finished) return;
    finish();
    handlers.error?.(error);
  };
  const send = (message: Message): void => socket.send(JSON.stringify(message));

  const acknowledged = (): void => {
    send({ type: "subscribe", id: SUBSCRIPTION_ID, payload: subscribePayload(request) });
    attempts = 0;
    if (accepted) handlers.reconnect?.();
    accepted = true;
  };

  const receive = (data: unknown): void => {
    const message = parse(data);
    switch (message?.type) {
      case "connection_ack":
        acknowledged();
        break;
      case "ping":
        send({ type: "pong" });
        break;
      case "next":
        if (message.id === SUBSCRIPTION_ID) handlers.next(dataOf<T>(message.payload));
        break;
      case "error":
        if (message.id === SUBSCRIPTION_ID) fail(new NetworkError(errorText(message.payload, "subscription refused")));
        break;
      case "connection_error":
        fail(new NetworkError(errorText(message.payload, "connection refused")));
        break;
      case "complete":
        if (message.id === SUBSCRIPTION_ID) {
          finish();
          handlers.complete?.();
        }
        break;
      default:
        break;
    }
  };

  const closed = (event: { code: number; reason: string }): void => {
    if (finished) return;
    if (accepted && PASSING_CLOSES.has(event.code) && attempts < MAX_ATTEMPTS) {
      const longest = Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** attempts);
      attempts += 1;
      timer = setTimeout(open, Math.random() * longest);
      return;
    }
    const reason = event.reason ? `: ${event.reason}` : "";
    fail(new NetworkError(`realtime connection closed (${event.code}${reason})`));
  };

  function open(): void {
    const current = new request.WebSocket(request.url, PROTOCOL);
    socket = current;
    current.onopen = () => {
      if (!finished) send({ type: "connection_init", payload: request.connectionPayload() });
    };
    current.onmessage = (event) => {
      if (!finished) receive(event.data);
    };
    current.onerror = () => undefined; // onclose follows with the code
    current.onclose = closed;
  }

  open();

  return {
    unsubscribe: () => {
      if (finished) return;
      if (socket.readyState === OPEN) send({ type: "complete", id: SUBSCRIPTION_ID });
      finish();
    },
  };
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
