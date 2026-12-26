/**
 * Resumable upload (tus 1.0.0) for a blob too big for one signed link: the
 * project's route `{url}/storage/v1/{projectId}/buckets/{bucket}/tus` takes the
 * file in parts, each its own request, and records the object when the last
 * part lands. There is no confirm call.
 *
 * Requests carry the same headers as every other `db.storage` call (the
 * signed-in user's access token, or the API key). The upload's address is read
 * from the create's `Location`, but only its path: the host is always the
 * SDK's own `url`, so the caller's credentials never travel to another host.
 */

import { StorageError } from "./client";

const MIB = 1024 * 1024;
/** A blob over this goes up in parts; the single-link path takes up to it. */
export const TUS_THRESHOLD_BYTES = 64 * MIB;
/** Each part stays under the 10 MiB the platform takes in one request. */
export const TUS_PART_BYTES = 8 * MIB;
/** A part that fails this many times in a row ends the upload. */
export const TUS_MAX_ATTEMPTS = 3;
/** The longest wait the server's Retry-After can ask for. */
const MAX_RETRY_WAIT_MS = 5000;
const TUS_VERSION = "1.0.0";

export interface TusDeps {
  readonly url: string;
  readonly projectId: string;
  readonly fetchImpl: typeof fetch;
  readonly headersFactory: () => Record<string, string>;
}

export interface TusTarget {
  readonly bucket: string;
  readonly key: string;
  readonly mimeType: string;
}

// A failure worth another try after asking the server where it is.
class Retryable {
  constructor(
    readonly error: StorageError,
    readonly waitMs = 0,
  ) {}
}

/** Send `blob` in parts; resolves when the server holds every byte. */
export async function tusUpload(deps: TusDeps, blob: Blob, target: TusTarget): Promise<void> {
  const mount = `/storage/v1/${encodeURIComponent(deps.projectId)}/buckets/${encodeURIComponent(target.bucket)}/tus`;
  const uploadUrl = await createUpload(deps, mount, blob.size, target);
  let offset = 0;
  let failures = 0;
  let resync = false;
  while (offset < blob.size) {
    try {
      if (resync) {
        offset = await heldOffset(deps, uploadUrl, blob.size);
        resync = false;
        continue;
      }
      offset = await sendPart(deps, uploadUrl, blob, offset);
      failures = 0;
    } catch (err) {
      if (!(err instanceof Retryable)) throw err;
      failures += 1;
      if (failures >= TUS_MAX_ATTEMPTS) throw err.error;
      resync = true;
      if (err.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, err.waitMs));
    }
  }
}

async function createUpload(deps: TusDeps, mount: string, size: number, target: TusTarget): Promise<string> {
  const resp = await deps.fetchImpl(`${deps.url}${mount}`, {
    method: "POST",
    headers: {
      ...deps.headersFactory(),
      "Tus-Resumable": TUS_VERSION,
      "Upload-Length": String(size),
      "Upload-Metadata": `key ${b64(target.key)},filetype ${b64(target.mimeType)}`,
    },
  });
  if (!resp.ok) throw await refusal("POST", "create", resp);
  const id = uploadId(resp.headers.get("Location"), deps.url, mount);
  if (id === null) {
    throw new StorageError("db.storage: the server did not name the upload (no usable Location)", resp.status);
  }
  return `${deps.url}${mount}/${id}`;
}

// The id is whatever follows the route in the Location's path.
function uploadId(location: string | null, base: string, mount: string): string | null {
  if (!location) return null;
  let path: string;
  try {
    path = new URL(location, `${base}/`).pathname;
  } catch {
    return null;
  }
  const at = path.indexOf(`${mount}/`);
  if (at < 0) return null;
  const id = path.slice(at + mount.length + 1);
  return id.length > 0 ? id : null;
}

async function heldOffset(deps: TusDeps, uploadUrl: string, size: number): Promise<number> {
  const resp = await attempt(() =>
    deps.fetchImpl(uploadUrl, { method: "HEAD", headers: { ...deps.headersFactory(), "Tus-Resumable": TUS_VERSION } }),
  );
  if (!resp.ok) throw await classify("HEAD", "offset", resp);
  const held = Number(resp.headers.get("Upload-Offset"));
  if (!Number.isInteger(held) || held < 0 || held > size) {
    throw new StorageError("db.storage: the server holds an offset that does not fit the file", resp.status);
  }
  return held;
}

async function sendPart(deps: TusDeps, uploadUrl: string, blob: Blob, offset: number): Promise<number> {
  const part = blob.slice(offset, Math.min(offset + TUS_PART_BYTES, blob.size));
  const resp = await attempt(() =>
    deps.fetchImpl(uploadUrl, {
      method: "PATCH",
      headers: {
        ...deps.headersFactory(),
        "Tus-Resumable": TUS_VERSION,
        "Upload-Offset": String(offset),
        "Content-Type": "application/offset+octet-stream",
      },
      body: part,
    }),
  );
  if (!resp.ok) throw await classify("PATCH", "part", resp);
  const next = Number(resp.headers.get("Upload-Offset"));
  // A part that did not move the offset forward is a failure, or a broken
  // server would be asked for the same part for ever.
  if (!Number.isInteger(next) || next <= offset || next > blob.size) {
    throw new Retryable(new StorageError("db.storage: the server did not take the part", resp.status));
  }
  return next;
}

// A network failure carries no status; the connection may have dropped after
// the server kept the part, so it is asked where it is.
async function attempt(send: () => Promise<Response>): Promise<Response> {
  try {
    return await send();
  } catch (cause) {
    throw new Retryable(new StorageError("db.storage: the connection to the upload route failed", null, cause));
  }
}

// What a later try can fix: a busy or failing server, a part the server
// counted differently (409), a timeout or a rate limit. A refusal (401, 403,
// 404, 413...) will not change.
async function classify(method: string, step: string, resp: Response): Promise<Retryable | StorageError> {
  const error = await refusal(method, step, resp);
  const retry = resp.status >= 500 || resp.status === 409 || resp.status === 408 || resp.status === 429;
  return retry ? new Retryable(error, retryAfterMs(resp)) : error;
}

async function refusal(method: string, step: string, resp: Response): Promise<StorageError> {
  const text = await resp.text().catch(() => "");
  return new StorageError(
    `db.storage: ${method} tus ${step} answered HTTP ${resp.status}: ${text.slice(0, 200)}`,
    resp.status,
  );
}

function retryAfterMs(resp: Response): number {
  const seconds = Number(resp.headers.get("Retry-After"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, MAX_RETRY_WAIT_MS) : 0;
}

// tus metadata values are base64 of the UTF-8 bytes.
function b64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary);
}
