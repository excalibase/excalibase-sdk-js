/**
 * `db.storage.uploadFile` for a blob over 64 MiB: the resumable route
 * (tus 1.0.0) at /storage/v1/{projectId}/buckets/{bucket}/tus (EXC-1076).
 * A small tus server stands in for the platform.
 */

import { describe, test, expect } from "@jest/globals";
import { createClient, StorageError } from "../src";
import { memoryStorageAdapter } from "../src/storage";

const MIB = 1024 * 1024;
const BASE = "http://localhost:10000";
const TUS = `${BASE}/storage/v1/p/buckets/avatars/tus`;
const SIGNED_PUT = "https://files.test/put?sig=1";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodySize: number | null;
}

interface Plan {
  /** Answer the create with this status instead of 201. */
  createStatus?: number;
  /** For a PATCH (1-based, counted over all PATCHes): what goes wrong. */
  patch?: Record<number, "drop-stored" | "drop-lost" | "503" | "401" | "404" | "413" | "stuck">;
  /** The Location the create answers with; default: absolute on the API host. */
  location?: string;
  /** Every HEAD answers with this status. */
  headStatus?: number;
  /** Every HEAD claims this offset. */
  headOffset?: number;
}

function tusServer(plan: Plan = {}) {
  const calls: Call[] = [];
  let length = 0;
  let offset = 0;
  let patches = 0;
  const reply = (status: number, headers: Record<string, string> = {}, body = "") =>
    new Response(body === "" ? null : body, { status, headers });
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const lower = (name: string) => Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
    const body = init?.body as Blob | undefined;
    calls.push({ url, method, headers, bodySize: body ? body.size : null });
    if (method === "POST" && url === TUS) {
      if (plan.createStatus) return reply(plan.createStatus, {}, "the answer's reason");
      length = Number(lower("Upload-Length"));
      return reply(201, { Location: plan.location ?? `${TUS}/sealed-id`, "Tus-Resumable": "1.0.0" });
    }
    if (url !== `${TUS}/sealed-id`) return reply(404, {}, "no route");
    if (method === "HEAD") {
      if (plan.headStatus) return reply(plan.headStatus);
      return reply(200, { "Upload-Offset": String(plan.headOffset ?? offset), "Upload-Length": String(length) });
    }
    if (method === "PATCH") {
      patches += 1;
      const fault = plan.patch?.[patches];
      if (fault === "401" || fault === "404" || fault === "413") return reply(Number(fault), {}, "refused");
      if (fault === "503") return reply(503, { "Retry-After": "0" }, "busy");
      if (fault === "stuck") return reply(204, { "Upload-Offset": String(offset) });
      if (Number(lower("Upload-Offset")) !== offset) return reply(409, {}, "offset mismatch");
      if (fault !== "drop-lost") offset += body ? body.size : 0;
      if (fault === "drop-stored" || fault === "drop-lost") throw new TypeError("network lost");
      return reply(204, { "Upload-Offset": String(offset) });
    }
    return reply(405);
  }) as typeof fetch;
  return { fetchImpl, calls, held: () => offset };
}

function client(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
  return createClient({
    url: BASE,
    projectId: "p",
    key: "esk_pub_test",
    storage: memoryStorageAdapter(),
    fetch: fetchImpl,
    ...extra,
  });
}

const big = (size: number, type = "video/mp4") => new Blob([new ArrayBuffer(size)], { type });
const header = (call: Call, name: string) =>
  Object.entries(call.headers).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const patches = (calls: Call[]) => calls.filter((c) => c.method === "PATCH");
const OPTS = { bucket: "avatars", path: "7/big.mp4" };

describe("db.storage.uploadFile, a blob over 64 MiB", () => {
  test("creates the upload, sends 8 MiB parts, and makes no confirm call", async () => {
    const { fetchImpl, calls, held } = tusServer();
    const size = 64 * MIB + 5;
    const file = await client(fetchImpl).storage.uploadFile(big(size), OPTS);

    const [create] = calls;
    expect(create.method).toBe("POST");
    expect(create.url).toBe(TUS);
    expect(header(create, "Tus-Resumable")).toBe("1.0.0");
    expect(header(create, "Upload-Length")).toBe(String(size));
    expect(header(create, "Upload-Metadata")).toBe(`key ${b64("7/big.mp4")},filetype ${b64("video/mp4")}`);
    expect(header(create, "X-Excalibase-Publishable-Key")).toBe("esk_pub_test");

    const sent = patches(calls);
    expect(sent).toHaveLength(9);
    expect(sent.slice(0, 8).every((c) => c.bodySize === 8 * MIB)).toBe(true);
    expect(sent[8].bodySize).toBe(5);
    expect(sent.map((c) => header(c, "Upload-Offset"))).toEqual(
      Array.from({ length: 9 }, (_, i) => String(i * 8 * MIB)),
    );
    expect(sent.every((c) => header(c, "Content-Type") === "application/offset+octet-stream")).toBe(true);
    expect(sent.every((c) => header(c, "Tus-Resumable") === "1.0.0")).toBe(true);
    expect(held()).toBe(size);
    expect(calls.some((c) => c.url.includes("confirm-upload") || c.url.includes("upload-url"))).toBe(false);
    expect(file).toEqual({ bucket: "avatars", path: "7/big.mp4", size, mimeType: "video/mp4" });
  });

  test("every request carries the caller's credentials, like the single-link path", async () => {
    const { fetchImpl, calls } = tusServer();
    await client(fetchImpl).storage.uploadFile(big(64 * MIB + 1), OPTS);
    for (const call of calls) expect(header(call, "X-Excalibase-Publishable-Key")).toBe("esk_pub_test");
  });

  test("the signed-in user's access token rides the create and every part", async () => {
    const server = tusServer();
    const withSignIn = (async (url: string, init?: RequestInit) => {
      if (url === `${BASE}/auth/p/p/token`) {
        return new Response(JSON.stringify({ accessToken: "user-token", refreshToken: "r", tokenType: "Bearer", expiresIn: 3600, user: { id: 7, email: "a@b.c", fullName: "A" } }));
      }
      return server.fetchImpl(url, init);
    }) as typeof fetch;
    const db = client(withSignIn, { autoRefreshToken: false });
    await db.auth.signInWithPassword({ email: "a@b.c", password: "pw" });
    await db.storage.uploadFile(big(64 * MIB + 1), OPTS);
    expect(server.calls).toHaveLength(10);
    for (const call of server.calls) expect(header(call, "Authorization")).toBe("Bearer user-token");
  });

  test("a type-less blob is declared as application/octet-stream", async () => {
    const { fetchImpl, calls } = tusServer();
    await client(fetchImpl).storage.uploadFile(big(64 * MIB + 1, ""), OPTS);
    expect(header(calls[0], "Upload-Metadata")).toBe(`key ${b64("7/big.mp4")},filetype ${b64("application/octet-stream")}`);
  });

  test("a key with non-ASCII characters is sent as UTF-8", async () => {
    const { fetchImpl, calls } = tusServer();
    await client(fetchImpl).storage.uploadFile(big(64 * MIB + 1), { bucket: "avatars", path: "7/ảnh đẹp.mp4" });
    expect(header(calls[0], "Upload-Metadata")).toContain(`key ${b64("7/ảnh đẹp.mp4")}`);
  });
});

describe("db.storage.uploadFile, the size switch", () => {
  test("a blob of exactly 64 MiB keeps the single-link path", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/upload-url")) return new Response(JSON.stringify({ uploadId: "u", url: SIGNED_PUT }));
      if (url === SIGNED_PUT) return new Response("");
      return new Response(JSON.stringify({ key: "7/big.mp4", size: 64 * MIB, mimeType: "video/mp4", createdAt: "t", updatedAt: "t" }));
    }) as typeof fetch;
    await client(fetchImpl).storage.uploadFile(big(64 * MIB), OPTS);
    expect(calls.some((c) => c.includes("/tus"))).toBe(false);
    expect(calls).toContain(`PUT ${SIGNED_PUT}`);
  });

  test("a blob one byte over 64 MiB goes through the resumable route", async () => {
    const { fetchImpl, calls } = tusServer();
    await client(fetchImpl).storage.uploadFile(big(64 * MIB + 1), OPTS);
    expect(calls[0].url).toBe(TUS);
    expect(calls.some((c) => c.url.includes("upload-url") || c.method === "PUT")).toBe(false);
  });
});

describe("db.storage.uploadFile, a dropped part", () => {
  const size = 64 * MIB + 5;

  test("the server kept the part: HEAD says so and the part is not sent twice", async () => {
    const { fetchImpl, calls, held } = tusServer({ patch: { 3: "drop-stored" } });
    await client(fetchImpl).storage.uploadFile(big(size), OPTS);
    const heads = calls.filter((c) => c.method === "HEAD");
    expect(heads).toHaveLength(1);
    expect(header(heads[0], "Tus-Resumable")).toBe("1.0.0");
    expect(header(heads[0], "X-Excalibase-Publishable-Key")).toBe("esk_pub_test");
    const offsets = patches(calls).map((c) => Number(header(c, "Upload-Offset")));
    expect(offsets).toEqual([0, 8, 16, 24, 32, 40, 48, 56, 64].map((n) => n * MIB));
    expect(held()).toBe(size);
  });

  test("the server lost the part: HEAD gives the old offset and the part is sent again", async () => {
    const { fetchImpl, calls, held } = tusServer({ patch: { 3: "drop-lost" } });
    await client(fetchImpl).storage.uploadFile(big(size), OPTS);
    const offsets = patches(calls).map((c) => Number(header(c, "Upload-Offset")));
    expect(offsets.slice(0, 4)).toEqual([0, 8 * MIB, 16 * MIB, 16 * MIB]);
    expect(held()).toBe(size);
  });

  test("a 503 busy answer is retried", async () => {
    const { fetchImpl, held } = tusServer({ patch: { 2: "503" } });
    await client(fetchImpl).storage.uploadFile(big(size), OPTS);
    expect(held()).toBe(size);
  });

  test("a part that keeps failing stops after three attempts with a StorageError", async () => {
    const { fetchImpl, calls } = tusServer({ patch: { 1: "503", 2: "503", 3: "503" } });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err.status).toBe(503);
    expect(patches(calls)).toHaveLength(3);
  });

  test("the failure count restarts after a part gets through", async () => {
    const { fetchImpl, held } = tusServer({ patch: { 1: "503", 2: "503", 4: "503", 5: "503" } });
    await client(fetchImpl).storage.uploadFile(big(size), OPTS);
    expect(held()).toBe(size);
  });

  test("a server that answers without moving the offset is not asked forever", async () => {
    const { fetchImpl, calls } = tusServer({ patch: { 1: "stuck", 2: "stuck", 3: "stuck" } });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(patches(calls).length).toBeLessThanOrEqual(3);
  });

  test("a HEAD that claims more bytes than the file has ends the upload", async () => {
    const { fetchImpl, calls } = tusServer({ patch: { 1: "drop-lost" }, headOffset: size + 1 });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err.message).toContain("does not fit the file");
    expect(patches(calls)).toHaveLength(1);
  });

  test("a HEAD that is refused ends the upload with that status", async () => {
    const { fetchImpl } = tusServer({ patch: { 1: "drop-lost" }, headStatus: 404 });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err.status).toBe(404);
  });
});

describe("db.storage.uploadFile, refusals map to StorageError", () => {
  const size = 64 * MIB + 5;

  test.each([401, 403, 404, 413])("the create answered %i", async (status) => {
    const { fetchImpl, calls } = tusServer({ createStatus: status });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err.status).toBe(status);
    expect(err.message).toContain(`HTTP ${status}`);
    expect(err.message).toContain("the answer's reason");
    expect(calls).toHaveLength(1);
  });

  test.each(["401", "404", "413"] as const)("a part answered %s: no retry, no HEAD", async (fault) => {
    const { fetchImpl, calls } = tusServer({ patch: { 2: fault } });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err.status).toBe(Number(fault));
    expect(patches(calls)).toHaveLength(2);
    expect(calls.some((c) => c.method === "HEAD")).toBe(false);
  });

  test("a create answer without a Location is an error", async () => {
    const { fetchImpl } = tusServer({ location: "" });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(err.message).toContain("did not name the upload");
  });

  test("a Location on another host is never sent the caller's credentials", async () => {
    const { fetchImpl, calls } = tusServer({ location: "https://evil.test/storage/v1/p/buckets/avatars/tus/sealed-id" });
    await client(fetchImpl).storage.uploadFile(big(size), OPTS);
    expect(calls.every((c) => c.url.startsWith(BASE))).toBe(true);
  });

  test("a Location that is not this bucket's upload route is refused", async () => {
    const { fetchImpl, calls } = tusServer({ location: `${BASE}/storage/v1/other/buckets/avatars/tus/sealed-id` });
    const err = await client(fetchImpl).storage.uploadFile(big(size), OPTS).catch((e) => e);
    expect(err).toBeInstanceOf(StorageError);
    expect(calls).toHaveLength(1);
  });

  test("a relative Location resolves against the SDK's url", async () => {
    const { fetchImpl, calls } = tusServer({ location: "/storage/v1/p/buckets/avatars/tus/sealed-id" });
    await client(fetchImpl).storage.uploadFile(big(size), OPTS);
    expect(patches(calls)[0].url).toBe(`${TUS}/sealed-id`);
  });

  test("an empty path is still refused before any request", async () => {
    const { fetchImpl, calls } = tusServer();
    await expect(client(fetchImpl).storage.uploadFile(big(size), { bucket: "avatars", path: "" })).rejects.toBeInstanceOf(StorageError);
    expect(calls).toHaveLength(0);
  });
});
