/**
 * `db.graphql.subscribe(document, handlers)` speaks graphql-transport-ws to the
 * project's realtime path. The token travels in `connection_init` (a browser
 * cannot set headers on a WebSocket).
 */
import { createClient, ConfigError } from "../src";
import { memoryStorageAdapter } from "../src/storage";

class FakeSocket {
  static last: FakeSocket | null = null;
  static opened = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  readyState = 0;
  closedWith: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocol?: string | string[],
  ) {
    FakeSocket.last = this;
    FakeSocket.opened++;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(code = 1000): void {
    this.closedWith = code;
    this.readyState = 3;
  }

  // test drivers
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(message: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  drop(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function client(extra: Record<string, unknown> = {}) {
  return createClient({
    url: "https://api.example.test",
    projectId: "proj-abc123",
    key: "esk_pub_live_abcdefghijklmnop",
    storage: memoryStorageAdapter(),
    autoRefreshToken: false,
    WebSocket: FakeSocket as unknown as typeof WebSocket,
    ...extra,
  });
}

function withSession(db: ReturnType<typeof client>): void {
  (db.auth as unknown as { session: unknown }).session = {
    accessToken: "jwt-xyz",
    refreshToken: null,
    tokenType: "Bearer",
    expiresAt: Date.now() + 60_000,
    user: null,
  };
}

const QUERY = "subscription { publicOrdersChanges { operation data } }";

describe("db.graphql.subscribe", () => {
  beforeEach(() => {
    FakeSocket.last = null;
  });

  it("opens the project's realtime path, authenticates in connection_init, then subscribes", () => {
    const db = client({ headers: { "X-Excalibase-Role": "staff" } });
    withSession(db);
    db.graphql.subscribe(QUERY, { next: () => undefined }, { since: 1 });

    const socket = FakeSocket.last!;
    expect(socket.url).toBe("wss://api.example.test/proj-abc123/graphql");
    expect(socket.protocol).toBe("graphql-transport-ws");
    socket.open();
    expect(socket.sent[0]).toEqual({
      type: "connection_init",
      payload: {
        Authorization: "Bearer jwt-xyz",
        headers: expect.objectContaining({
          "X-Excalibase-Role": "staff",
          "X-Excalibase-Publishable-Key": "esk_pub_live_abcdefghijklmnop",
        }),
      },
    });
    expect(socket.sent).toHaveLength(1);

    socket.receive({ type: "connection_ack" });
    expect(socket.sent[1]).toEqual({
      type: "subscribe",
      id: "1",
      payload: { query: QUERY, variables: { since: 1 } },
    });
  });

  it("delivers each next payload and answers pings", () => {
    const db = client();
    const seen: unknown[] = [];
    db.graphql.subscribe<{ publicOrdersChanges: { operation: string } }>(QUERY, {
      next: (data) => seen.push(data),
    });
    const socket = FakeSocket.last!;
    socket.open();
    expect(socket.sent[0]).toEqual({ type: "connection_init", payload: { headers: expect.any(Object) } });
    socket.receive({ type: "connection_ack" });
    socket.receive({ type: "ping" });
    socket.receive({ type: "next", id: "1", payload: { data: { publicOrdersChanges: { operation: "INSERT" } } } });
    socket.receive({ type: "next", id: "other", payload: { data: { ignored: true } } });
    expect(seen).toEqual([{ publicOrdersChanges: { operation: "INSERT" } }]);
    expect(socket.sent).toContainEqual({ type: "pong" });
  });

  it("unsubscribe completes the subscription and closes the socket", () => {
    const db = client();
    const sub = db.graphql.subscribe(QUERY, { next: () => undefined });
    const socket = FakeSocket.last!;
    socket.open();
    socket.receive({ type: "connection_ack" });
    sub.unsubscribe();
    expect(socket.sent).toContainEqual({ type: "complete", id: "1" });
    expect(socket.closedWith).toBe(1000);
    sub.unsubscribe();
    expect(socket.sent.filter((m) => m.type === "complete")).toHaveLength(1);
  });

  it("unsubscribe before the socket opens just closes it", () => {
    const db = client();
    const sub = db.graphql.subscribe(QUERY, { next: () => undefined });
    sub.unsubscribe();
    const socket = FakeSocket.last!;
    expect(socket.closedWith).toBe(1000);
    socket.open();
    expect(socket.sent).toEqual([]);
  });

  it("reports a subscription error, then stops", () => {
    const db = client();
    const errors: Error[] = [];
    db.graphql.subscribe(QUERY, { next: () => undefined, error: (e) => errors.push(e) });
    const socket = FakeSocket.last!;
    socket.open();
    socket.receive({ type: "connection_ack" });
    socket.receive({ type: "error", id: "1", payload: [{ message: "table not readable" }] });
    expect(errors.map((e) => e.message)).toEqual(["table not readable"]);
    expect(socket.closedWith).toBe(1000);
  });

  it("reports a refused connection with the server's reason", () => {
    const db = client();
    const errors: Error[] = [];
    db.graphql.subscribe(QUERY, { next: () => undefined, error: (e) => errors.push(e) });
    const socket = FakeSocket.last!;
    socket.open();
    socket.receive({ type: "connection_error", payload: { message: "Invalid or expired token: expired" } });
    socket.drop(1008, "Invalid or expired token: expired");
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toMatch(/expired/);
  });

  it("reports a socket that closes unexpectedly, and completes on a server complete", () => {
    const db = client();
    const errors: Error[] = [];
    let completed = 0;
    db.graphql.subscribe(QUERY, { next: () => undefined, error: (e) => errors.push(e) });
    FakeSocket.last!.open();
    FakeSocket.last!.drop(1006);
    expect(errors[0].message).toMatch(/1006/);

    db.graphql.subscribe(QUERY, { next: () => undefined, complete: () => completed++ });
    const second = FakeSocket.last!;
    second.open();
    second.receive({ type: "connection_ack" });
    second.receive({ type: "complete", id: "1" });
    second.drop(1000);
    expect(completed).toBe(1);
  });

  it("names the WebSocket option when the runtime has none", () => {
    const saved = (globalThis as { WebSocket?: unknown }).WebSocket;
    delete (globalThis as { WebSocket?: unknown }).WebSocket;
    try {
      const db = client({ WebSocket: undefined });
      expect(() => db.graphql.subscribe(QUERY, { next: () => undefined })).toThrow(ConfigError);
      expect(() => db.graphql.subscribe(QUERY, { next: () => undefined })).toThrow(/`WebSocket`/);
    } finally {
      if (saved !== undefined) (globalThis as { WebSocket?: unknown }).WebSocket = saved;
    }
  });
});

describe("db.graphql.subscribe after a dropped socket", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, "random").mockReturnValue(0.5);
    FakeSocket.last = null;
    FakeSocket.opened = 0;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  type Db = ReturnType<typeof client>;

  function signIn(db: Db, userId: number, token: string, expiresInMs = 3_600_000): void {
    (db.auth as unknown as { session: unknown }).session = {
      accessToken: token,
      refreshToken: `refresh-${token}`,
      tokenType: "Bearer",
      expiresAt: Date.now() + expiresInMs,
      user: { id: userId, email: "a@example.test", fullName: "A" },
    };
  }

  function signOut(db: Db): void {
    (db.auth as unknown as { session: unknown }).session = null;
  }

  function tokenResponse(token: string, userId = 1): Response {
    const body = {
      accessToken: token,
      refreshToken: `refresh-${token}`,
      tokenType: "Bearer",
      expiresIn: 3600,
      user: { id: userId, email: "a@example.test", fullName: "A" },
    };
    return new Response(JSON.stringify(body), { status: 200 });
  }

  function live(setup: (db: Db) => void = () => undefined, extra: Record<string, unknown> = {}) {
    const db = client(extra);
    setup(db);
    const errors: Error[] = [];
    const drops: number[] = [];
    let reconnects = 0;
    const sub = db.graphql.subscribe(QUERY, {
      next: () => undefined,
      error: (e) => errors.push(e),
      reconnect: () => reconnects++,
      disconnect: (close) => drops.push(close.code),
    });
    ack();
    return { db, sub, errors, drops, reconnects: () => reconnects };
  }

  function ack(): FakeSocket {
    const socket = FakeSocket.last!;
    socket.open();
    socket.receive({ type: "connection_ack" });
    return socket;
  }

  const wait = (ms: number) => jest.advanceTimersByTimeAsync(ms);
  const tokenSent = (socket: FakeSocket) =>
    (socket.sent[0].payload as { Authorization?: string }).Authorization;

  it.each([1001, 1006, 1011, 1012, 1013])("connects and subscribes again after %i, then says so", async (code) => {
    const { errors, drops, reconnects } = live();

    FakeSocket.last!.drop(code);
    expect(drops).toEqual([code]);
    expect(FakeSocket.opened).toBe(1);
    await wait(1000);
    expect(FakeSocket.opened).toBe(2);
    const second = ack();

    expect(second.sent.slice(1).map((m) => m.type)).toEqual(["subscribe", "ping"]);
    expect(reconnects()).toBe(0);
    second.receive({ type: "pong" });
    expect(reconnects()).toBe(1);
    expect(errors).toHaveLength(0);
  });

  it("keeps trying for as long as it is subscribed, never waiting more than 30 seconds", async () => {
    const { errors, drops } = live();
    const waits = [500, 1000, 2000, 4000, 8000, ...Array(20).fill(15000)];

    for (const [attempt, ms] of waits.entries()) {
      FakeSocket.last!.drop(1006);
      await wait(ms - 1);
      expect(FakeSocket.opened).toBe(attempt + 1);
      await wait(1);
      expect(FakeSocket.opened).toBe(attempt + 2);
    }
    expect(errors).toHaveLength(0);
    expect(drops).toEqual([1006]);
  });

  it("does not start the waits again for a connection that is accepted and drops at once", async () => {
    live();
    for (const ms of [500, 1000, 2000]) {
      FakeSocket.last!.drop(1012);
      await wait(ms);
      ack();
    }

    FakeSocket.last!.drop(1012);
    await wait(3999);

    expect(FakeSocket.opened).toBe(4);
  });

  it("starts the waits again once a connection has lasted", async () => {
    live();
    FakeSocket.last!.drop(1012);
    await wait(500);
    ack().receive({ type: "pong" });
    await wait(10_000);

    FakeSocket.last!.drop(1012);
    await wait(500);

    expect(FakeSocket.opened).toBe(3);
  });

  it("connects at once when the machine comes back online", async () => {
    const listeners = new Set<() => void>();
    const target = globalThis as unknown as Record<string, unknown>;
    target.addEventListener = (_: string, fn: () => void) => listeners.add(fn);
    target.removeEventListener = (_: string, fn: () => void) => listeners.delete(fn);
    try {
      const { sub } = live();
      FakeSocket.last!.drop(1006);

      listeners.forEach((fn) => fn());
      await wait(0);

      expect(FakeSocket.opened).toBe(2);
      sub.unsubscribe();
      expect(listeners.size).toBe(0);
    } finally {
      delete target.addEventListener;
      delete target.removeEventListener;
    }
  });

  it.each([1000, 1008, 4401, 4429, 4503])("does not connect again after %i", async (code) => {
    const { errors } = live();

    FakeSocket.last!.drop(code);
    await wait(60_000);

    expect(FakeSocket.opened).toBe(1);
    expect(errors).toHaveLength(1);
  });

  it.each([
    ["signs out", signOut],
    ["is replaced by another", (db: Db) => signIn(db, 2, "other")],
  ])("ends, and connects no more, when the user %s during the wait", async (_, change) => {
    const { db, errors } = live((c) => signIn(c, 1, "first"));
    FakeSocket.last!.drop(1012);

    change(db);
    await wait(60_000);

    expect(FakeSocket.opened).toBe(1);
    expect(errors[0].message).toMatch(/user changed/);
  });

  it("sends nothing as another user who signed in while the socket was connecting", async () => {
    const { db, errors } = live((c) => signIn(c, 1, "first"));
    FakeSocket.last!.drop(1012);
    await wait(1000);

    signIn(db, 2, "other");
    FakeSocket.last!.open();

    expect(FakeSocket.last!.sent).toHaveLength(0);
    expect(errors).toHaveLength(1);
  });

  it("goes on with a refreshed token of the same user", async () => {
    const { db, errors } = live((c) => signIn(c, 1, "first"));
    FakeSocket.last!.drop(1012);

    signIn(db, 1, "second");
    await wait(1000);

    expect(tokenSent(ack())).toBe("Bearer second");
    expect(errors).toHaveLength(0);
  });

  it("refreshes an expired session before connecting again, as after a sleep", async () => {
    const fetch = jest.fn(async () => tokenResponse("fresh"));
    const { db, errors } = live((c) => signIn(c, 1, "first"), { fetch });
    signIn(db, 1, "stale", -1000);

    FakeSocket.last!.drop(1006);
    await wait(1000);

    expect(tokenSent(ack())).toBe("Bearer fresh");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(0);
  });

  it("goes on trying when that refresh cannot reach the server", async () => {
    const fetch = jest.fn(async (): Promise<Response> => {
      throw new TypeError("offline");
    });
    const { db, errors } = live((c) => signIn(c, 1, "first"), { fetch });
    signIn(db, 1, "stale", -1000);
    FakeSocket.last!.drop(1006);
    await wait(1000);

    ack().receive({ type: "connection_error", payload: { message: "Invalid or expired token" } });
    await wait(0);
    fetch.mockImplementation(async () => tokenResponse("fresh"));
    await wait(60_000);

    expect(errors).toHaveLength(1);
  });

  it.each([
    ["connection_error", (s: FakeSocket) => {
      s.receive({ type: "connection_error", payload: { message: "Invalid or expired token: expired" } });
      s.drop(1008);
    }],
    ["close 4401", (s: FakeSocket) => s.drop(4401, "token_expired")],
  ])("after a %s reconnects when the session holds a newer token of the same user", async (_, expire) => {
    const { db, errors } = live((c) => signIn(c, 1, "first"));

    signIn(db, 1, "second");
    expire(FakeSocket.last!);
    await wait(1000);

    expect(tokenSent(ack())).toBe("Bearer second");
    expect(errors).toHaveLength(0);
  });

  it("after a close 4401 with no newer token ends with an error", async () => {
    const { errors } = live((c) => signIn(c, 1, "first"));

    FakeSocket.last!.drop(4401, "token_expired");
    await wait(60_000);

    expect(FakeSocket.opened).toBe(1);
    expect(errors[0].message).toMatch(/token_expired/);
  });

  it.each(["permissions_unavailable", "project_unavailable", "Too many subscriptions for this project"])(
    "tries again when the resubscribe is refused for now: %s",
    async (refusal) => {
      const { errors } = live();
      FakeSocket.last!.drop(1012);
      await wait(1000);
      const second = ack();

      second.receive({ type: "error", id: "1", payload: { message: refusal } });
      second.drop(1013, refusal);
      await wait(1000);

      expect(FakeSocket.opened).toBe(3);
      expect(errors).toHaveLength(0);
    },
  );

  it("ends when the resubscribe is refused for good", async () => {
    const { errors, reconnects } = live();
    FakeSocket.last!.drop(1012);
    await wait(1000);

    ack().receive({ type: "error", id: "1", payload: { message: "Unknown subscription: orders" } });
    await wait(60_000);

    expect(FakeSocket.opened).toBe(2);
    expect(errors[0].message).toMatch(/Unknown subscription/);
    expect(reconnects()).toBe(0);
  });

  it("unsubscribe while waiting opens nothing more", async () => {
    const { sub } = live();
    FakeSocket.last!.drop(1012);

    sub.unsubscribe();
    await wait(60_000);

    expect(FakeSocket.opened).toBe(1);
  });

  it("unsubscribe while the new socket is connecting stays quiet", async () => {
    const { sub, errors, reconnects } = live();
    FakeSocket.last!.drop(1012);
    await wait(1000);
    const connecting = FakeSocket.last!;

    sub.unsubscribe();
    connecting.open();
    connecting.drop(1006);
    await wait(60_000);

    expect(connecting.sent).toHaveLength(0);
    expect(connecting.closedWith).toBe(1000);
    expect(FakeSocket.opened).toBe(2);
    expect(errors).toHaveLength(0);
    expect(reconnects()).toBe(0);
  });

  it("treats an error with no close after it as a dropped socket, as Node's own WebSocket reports a refused one", async () => {
    const { errors, reconnects } = live();
    FakeSocket.last!.drop(1012);
    await wait(1000);

    FakeSocket.last!.onerror?.(new Error("connect ECONNREFUSED"));
    await wait(1000 + 1000);

    expect(FakeSocket.opened).toBe(3);
    ack().receive({ type: "pong" });
    expect(reconnects()).toBe(1);
    expect(errors).toHaveLength(0);
  });

  it("gives up on a socket the server does not answer on, and tries another", async () => {
    const { errors } = live();
    FakeSocket.last!.drop(1012);
    await wait(1000);
    const silent = FakeSocket.last!;

    await wait(20_000 + 2000);

    expect(silent.closedWith).toBe(1000);
    expect(FakeSocket.opened).toBe(3);
    expect(errors).toHaveLength(0);
  });

});
