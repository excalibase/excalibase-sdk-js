# Changelog

## 0.14.0

### Minor Changes

- b054e47: `db.graphql.subscribe` connects and subscribes again, after a random wait, when an accepted subscription's socket drops with 1001, 1006, 1011, 1012 or 1013, for as long as it is subscribed. New handlers: `disconnect`, and `reconnect` once the server has the subscription again (read the data once there: changes made in between are not sent again). It only comes back as the user it was accepted for, and refreshes an expired session first. `error` now means the subscription has ended. A token refresh that fails is tried again instead of being given up.

### Patch Changes

- b3ae3a2: A database's public `db-...` id works as `projectId`; tests and the README now say so.

## 0.13.1

### Patch Changes

- 157426c: A string inside a JSON value is always sent as a quoted, escaped GraphQL string. `{ kind: "doc" }` used to go out as `{ kind: doc }`, which GraphQL reads as an enum literal, so the engine could store or compare a different value than the one sent. This applies to objects and arrays at any depth, and to `jsonContains` and `containedBy` lists. Plain filter values and `in` lists on a client with no schema still send lowercase names bare, as before. A value that reuses the same object many times is now checked and serialized once per object instead of once per use, which was exponential for values built in code. Circular and over-deep values are still refused.

## 0.13.0

### Minor Changes

- c98ef39: `db.auth.signInAsGuest({ captchaToken? })` starts a session for a guest account with no address or password (role `guest`); `user().isGuest` says so. A guest keeps its id when it adds an address (`updateUser({ email })`, then the confirmation link) or a provider (`linkIdentity`); the SDK refreshes a guest's session first so those count as a recent sign-in. Refusals carry their code (`method_not_enabled`, `signup_disabled`, `rate_limited`, `captcha_required`, `captcha_failed`, `captcha_unavailable`).
- 2a4c8f8: `db.auth.linkIdentity({ provider, redirectTo })` and `linkEmail({ email, type })` add Google, GitHub or another address to the signed-in account through PKCE; `getUserIdentities()` lists them and `unlinkIdentity(identity)` removes one unless it is the last way in. Server refusals carry their code (`reauthentication_required`, `identity_already_exists`, `last_sign_in_method`, ...).
- 431ffb3: `db.auth.mfa` adds TOTP multi-factor sign-in: `enroll`, `challenge`, `verify`, `challengeAndVerify`, `unenroll`, `listFactors`, `getAuthenticatorAssuranceLevel`, `useRecoveryCode` and `regenerateRecoveryCodes`. A verified code or a recovery code rotates the session to `aal2`, stores it and fires the new `MFA_CHALLENGE_VERIFIED` event; the first verified factor returns ten one-time recovery codes. Refusals carry their code (`method_not_enabled`, `insufficient_aal`, `invalid_code`, `invalid_challenge`, `too_many_attempts`, `session_changed`, `invalid_response`).
- ef97781: `db.auth.signInWithOAuth({ provider, redirectTo })` and `exchangeCodeForSession(code)` sign end users in with Google or GitHub through PKCE; `hydrate()` finishes a sign-in that lands back on the page (`detectSessionInUrl`, default true).
- 5902b5b: `db.auth.signInWithOtp({ email, type, emailRedirectTo, shouldCreateUser })` emails a sign-in link or eight-digit code, and `verifyOtp({ type: "email", email, token })` / `verifyOtp({ type: "magiclink", token_hash })` signs in with it through PKCE; `hydrate()` finishes a link that lands back on the page.
- 26835ee: `db.auth.getUser()` reads the signed-in account with its `userMetadata` and `appMetadata`; `updateUser({ fullName, data, email, password, currentPassword })` changes it (a password change installs the fresh session it returns; an address change mails a link that `hydrate()` or `confirmEmailChange({ tokenHash })` confirms in the signed-in browser of that account, reporting a refused landed link as `EMAIL_CHANGE_FAILED` instead of throwing); `signOut({ scope: "global" | "others" })` ends every or every other session. Server refusals carry their code (`reauthentication_required`, `metadata_too_large`, `password_and_email_separately`, `email_exists`, ...).
- 3aaf15b: `db.auth.verifyEmail`, `resendVerification`, `resetPasswordForEmail` and `updatePasswordWithToken` wrap auth's existing email verification and password reset routes.
- bdd1bc6: `db.functions.<id>(args)` calls a function whose id has no dot, such as one named `invite` in Studio or with `deploy_function`; `db.functions.<a>.<b>(args)` still calls the id `a.b`.
- fb5f4ea: Numeric/decimal and bigint fields are now strings, in GraphQL and REST, on Postgres and MySQL: the API sends them as strings holding every digit (`"19.90"`, `"9223372036854775807"`), because a JavaScript number rounds past 2^53 and loses decimal digits. Generated types say `string` for `BigInteger`, `BigDecimal`, `BigInt` and `Long` columns. Filters and writes still accept a number or a string. If your code does arithmetic on these fields, convert first (`Number(row.price)` when rounding is fine, or a decimal library when it is not).

### Patch Changes

- 0e81929: `db.auth.user()` is `null` after `signInWithApiKey()`: an anonymous session has no user, even when an older auth server answers a placeholder `{ id: 0 }`.
- 38382e5: Security fix: the query builder no longer lets caller data inject extra GraphQL. Column, operator, field, enum and `orderBy` names are checked against `^[_A-Za-z][_0-9A-Za-z]*$` and the builder throws a `ConfigError` on anything else; `null`, `true` and `false` are rejected as enum values; `orderBy` directions must be `asc` or `desc`; numbers, `limit`, `offset` and vector inputs must be numeric; the strings `true`, `false` and `null` are quoted instead of becoming keywords.

  REST changes, some of which can change which rows a call touches:
  - `contains` now sends `ilike.%value%`, so it matches substrings. Before, it matched the whole value. A REST `update` or `delete` that uses `contains` may now touch more rows than before. Check those calls.
  - `startsWith` and `endsWith` now use the engine's `startswith` and `endswith` operators. Before, they sent `like.value` with no wildcard, which matched only the exact value, so they now match more rows too.
  - `in`, `notIn` and `hasKeys` values containing a comma now throw a `ConfigError`, because the engine would split them into extra values. `arrayContains`, `arrayHasAll` and `arrayHasAny` quote values that hold commas, brackets, quotes or spaces.
  - `.or()` and `_or` throw a `ConfigError` over REST instead of being dropped silently, which used to make REST reads, updates and deletes match more rows than asked. Use the GraphQL transport for or-groups.
  - REST throws a `ConfigError` when one column has more than one filter (for example `created: { gte, lt }`, or several operators inside `not`), because the engine keeps only the first value per parameter and a range update or delete would match more rows than asked. Use the GraphQL transport for ranges. An empty `in` or `notIn` list also throws over REST, and REST reads now send `not` correctly.
  - `count()` now includes `.or()` conditions over GraphQL (it used to drop them) and throws over REST like the other REST calls.
  - The rule is that a condition is either sent or the call throws, so none is silently dropped any more. GraphQL `update` and `delete` now send `.or()` (they used to ignore it and could touch more rows than asked). A mutation with no filter at all, including `where({})`, throws on both transports. `not` must be an object with at least one operator; empty or non-object column filters throw; `_or` / `.or()` must be a non-empty array, and giving both `.or()` and `where({ _or })` throws. `.vector()` and `.aggregate()` throw over REST and when combined with each other; `.aggregate()` throws with `orderBy`, `limit` or `offset`; mutations throw with `orderBy`, `limit`, `offset`, `vector` or `aggregate` (and `insert` with `where`/`or`); `count()` throws with any of those.
  - `undefined` is never turned into `null` any more. In a filter it throws (an explicit `null` still means IS NULL), because `eq: undefined` used to become IS NULL on GraphQL and `eq.undefined` on REST. In insert and update rows, GraphQL now drops keys whose value is `undefined`, as REST already did, instead of setting the column to NULL; an update with no defined values throws. `undefined` nested inside a JSON value or array also throws, in GraphQL values and in REST filter values, inserts and updates (it used to become `{}`, `null` or an empty string over REST). A circular value, or one nested more than 1000 levels deep, throws a `ConfigError` on both transports; ordinary deep JSON such as rich-text documents is accepted.
  - `returning()` throws over REST writes, which cannot apply it; use the GraphQL transport. `first()` no longer sets a limit on your builder, so you can call `count()` on it afterwards.

  The README now says sessions are kept in `localStorage` by default and shows `memoryStorageAdapter()` as the alternative.

## 0.12.0

### Minor Changes

- 439ae4a: `db.storage` uploads, lists, downloads and deletes files through the platform's app storage API under the bucket's access rules, with no function to deploy: `uploadFile(blob, { bucket, path })`, `list`, `getDownloadUrl`, `download`, `remove`; refusals throw `StorageError`. The earlier function-based upload is `uploadViaFunctions(blob)`.
- ead8157: In a browser, a request refused by CORS throws `CorsError` (a `NetworkError` with `code: "cors_blocked"`) that names the page's origin and says to add it in Studio → Settings → Allowed origins. An offline browser, a same-origin call or a server runtime keeps the plain `NetworkError`.

### Patch Changes

- 95955d7: `json-schema-to-typescript` is no longer installed with the SDK: the `excalibase-codegen` CLI bundles it, so client users get a smaller install and the CLI works as before. A script that signs in already exits on its own (the refresh timer is unref'd); `db.auth.stopAutoRefresh()` stops it explicitly.
- 7014a43: A Node script that signs in with the SDK now exits when it finishes: the token-refresh timer no longer keeps the process alive.

## 0.11.0

### Minor Changes

- 8934081: One client per project: `createClient({ url, projectId, key })` takes the platform's base URL and builds every service path the edge serves — GraphQL and REST at `/{projectId}/graphql` and `/{projectId}/api/v1`, end-user auth at `/auth/{orgSlug}/{projectId}`, functions and file uploads at `/functions/v1/{projectId}`. Apps no longer need a custom `fetch` that rewrites URLs.
  - BREAKING: GraphQL and REST calls now name the project in the path (they went to `{url}/graphql` and `{url}/api/v1`, which the platform does not serve). A `projectId` of the form `"{orgSlug}/{projectId}"` is still read, as the org and the project, so `db.projectId` is now the project id alone; functions and uploads go to `/functions/v1/{projectId}`.
  - BREAKING: `projectId` must be one path segment of letters, digits, `-` or `_` (or the `org/project` form); a `url` that already ends in a service path or in the project id is refused with a `ConfigError` saying what to pass.
  - `key` is the new name of the API key option; `publishableKey` still works. `orgSlug` is an optional option (auth's org segment, defaulting to the project id).
  - New: `db.graphql.subscribe(document, { next, error, complete }, variables)` for realtime over the project's WebSocket (graphql-transport-ws, token in `connection_init`), with a `WebSocket` option for runtimes without a global one; `db.functionsEndpoint(name)` and `db.realtimeEndpoint()`.
  - `excalibase-codegen` requires `--project` and introspects `{url}/{project}/graphql`.

## 0.10.0

### Minor Changes

- BREAKING: `db.storage.uploadFile` speaks the staged upload protocol. The mint mutation now receives `{ contentType, size }` and must return `{ url, storageId, uploadId }`; the blob is PUT with both `Content-Type` and `Content-Length`; a completion mutation (default `system.completeUpload`, override with `opts.completeRef`) is called with `{ storageId, uploadId }` before the `storageId` is returned. The fallback that read a `storageId` from the PUT response is removed. A PUT refused with HTTP 403 means the bytes did not match the declared size or type.

## 0.9.1

### Patch Changes

- 14b167d: Correct package keywords to reflect the full SDK surface — REST, storage, auth, and MySQL — not just GraphQL/Postgres.

All notable changes to `@excalibase/sdk`.

## 0.9.0

### BREAKING

- **Removed `.watch()` reactive subscriptions.** Every
  `db.functions.<module>.<name>(args)` call now returns a plain `Promise`
  instead of a `LazyQuery`. The `.watch()` method, the multiplexed
  WebSocket, the read-key envelope, and the SDK-side dependency tracker
  all go away.
- `createClient` no longer accepts `wsUrl`. The field is removed from
  `CreateClientOptions`; passing it is a type error.
- `DbClient.functions_closeReactive()` is gone. Apps that previously
  called it on teardown can remove the call.

### Removed

- `src/functions/reactive_ws.ts` (whole module — `ReactiveWebSocket`,
  `SubError`, the graphql-transport-ws subprotocol implementation).
- Public type exports: `LazyQuery`, `FunctionsSubscription`,
  `ReactiveWebSocket`, `SubError`.
- `docs/reactive-queries.md`.
- `test/functions-watch.test.ts`.

### Migration

```ts
// Before:
const sub = db.functions.posts.list({}).watch();
sub.onUpdate((rows) => render(rows));

// After: re-fetch when you know the data changed. The graphql
// subscription endpoint (`db.graphql.subscribe(...)`) and the REST CDC
// WebSocket (`/api/v1/realtime`) are the supported reactive substrates;
// re-invoke the function inside the subscription's onUpdate.
```

## 0.8.0 — 2026-05-15

### BREAKING

- **`.watch()` reactive subscriptions speak the collection-CDC protocol on
  graphql's existing `/graphql` WebSocket.** The previous
  function-subscription protocol (`{op:"subscribe-function", ...}` →
  `{op:"function-result"}`) is gone — it never existed on the graphql side
  in the new architecture, so any client that spoke it was broken in
  practice. The orchestrator now lives in the SDK:
  1. HTTP-invoke the function with `X-Excalibase-Envelope: v1` to receive
     `{result, reads}`.
  2. Open one WS per `db` client to `ws(s)://<graphql-host>/graphql` with
     the `graphql-transport-ws` subprotocol; perform the
     `connection_init` / `connection_ack` handshake.
  3. Send one lightweight subscribe frame per dependency:
     `{id, type:"subscribe", source, collection}`.
  4. On any `{type:"next", id, op, doc}` for a watched table, re-invoke
     the function over HTTP, SHA-256-hash the result, dedup, and fire
     `onUpdate` only when the hash differs.
  5. Bursts coalesce per sub: at most one invoke is in flight; a trailing
     invoke fires once if events arrived during the running one.

- **`createClient({ wsUrl })` format changed.** The previous value pointed
  at graphql's `/api/v1/realtime` endpoint. The new value is graphql's
  `/graphql` endpoint (same one used for queries / mutations) — both
  function-reactive subscriptions and collection-level CDC subscriptions
  multiplex onto a single WS over the `graphql-transport-ws` subprotocol.

  ```diff
   const db = createClient({
     url: "http://localhost:10000",
     projectId: "acme/prod",
     publishableKey: "esk_pub_live_...",
  -  wsUrl: "ws://localhost:10000/api/v1/realtime",
  +  wsUrl: "ws://localhost:10000/graphql",
   });
  ```

  No `.watch()` call-site changes are required. Upgrading the SDK without
  updating `wsUrl` will surface as a `SubError({code:"auth_timeout"})`
  because the old endpoint never sends `connection_ack` for an
  unrecognized handshake.

- **Wire protocol change (post-handshake).**

  | Direction       | Old frame                                     | New frame                                                           |
  | --------------- | --------------------------------------------- | ------------------------------------------------------------------- |
  | Client → Server | `{op:"subscribe-function", ...}`              | `{id, type:"subscribe", source, collection}`                        |
  | Client → Server | `{op:"unsubscribe-function", subId}`          | `{id, type:"complete"}`                                             |
  | Server → Client | `{op:"function-result", subId, data}`         | `{type:"next", id, op, doc}` (consumed; SDK orchestrates re-invoke) |
  | Server → Client | `{op:"function-error", subId, code, message}` | `{type:"error", id, payload:{message}}` (logged)                    |

- **HTTP envelope opt-in.** `await db.functions.x.y(args)` still posts
  without `X-Excalibase-Envelope` and unwraps `{data}` for back-compat.
  `.watch()` and its CDC-triggered re-invokes always send the envelope
  header; the server must return `{result, reads}` in that case.

### Internals

- `FunctionsNamespace._invokeWithEnvelope(...)` is now the entry the
  reactive orchestrator uses; `_postFunction` is the shared transport.
- `ReactiveWebSocket` now takes an `invoke` callback instead of speaking
  the function-subscription wire op directly. The `projectId` option is
  no longer used by the WS layer — projects are encoded in the function
  URL on the HTTP side.

### Migration

```diff
 const db = createClient({
   url: "http://localhost:10000",
   projectId: "acme/prod",
   publishableKey: "esk_pub_live_...",
-  wsUrl: "ws://localhost:10000/api/v1/realtime",
+  wsUrl: "ws://localhost:10000/graphql",
 });

 const sub = db.functions.posts.list({}).watch();
 sub.onUpdate((posts) => render(posts));
```

## 0.7.0 — 2026-05-13

### BREAKING

- **Relaxed `createClient` `projectId` regex.** The previous regex only
  accepted the slash form `{orgSlug}/{projectName}`. Provisioning emits
  opaque project ids (e.g. `proj-fuekhuce64`) that don't carry a slash,
  so external consumers (e2e suite, dev CLI) had to bypass `createClient`
  and construct `FunctionsNamespace` directly. The new regex is
  `^[a-zA-Z0-9_\-./]{1,128}$` — both forms are now accepted.

  For opaque ids the `db.orgSlug` and `db.projectName` fields both fall
  back to the full id (rather than `undefined`). `db.authEndpoint()` and
  every other internal consumer continue to produce well-formed URLs.

  Existing slash-form callers (`projectId: "acme/prod"`) are
  unaffected — the regex still matches, and the split-on-`/` derivation
  still yields the original two segments.

  This is marked BREAKING because callers that previously passed an
  invalid id (e.g. `bad@id`) and relied on the ConfigError to fire will
  still throw — but the _message_ changed to mention the new regex.

### Added

- **`FunctionsNamespace` is a first-class public export.** The class was
  always re-exported from `src/index.ts`, but Phase 9b.H now pins this
  via an explicit unit test (direct `new FunctionsNamespace(opts)`
  construction with `wsUrl` + `jwtProvider`, exercising the Proxy +
  `.watch()` shape). External callers — the reactive e2e suite and the
  upcoming dev-CLI — depend on this contract.

## 0.6.0 — 2026-05-13

### Added

- **`db.storage.uploadFile(blob, opts?)`** — Convex-shape file-storage
  client. Wraps the direct-upload pattern in one call: the SDK invokes a
  developer-authored mutation that mints a signed PUT URL via
  `ctx.storage.generateUploadUrl()`, PUTs the blob bytes directly to
  that URL, and returns `{ storageId }`.

  ```ts
  const blob = await fetch("/local/file.png").then((r) => r.blob());
  const { storageId } = await db.storage.uploadFile(blob);
  await db.functions.messages.sendImage({ storageId, author: "alice" });
  ```

  By convention the SDK calls `api.system.generateUploadUrl`. Override
  via `opts.ref`:

  ```ts
  await db.storage.uploadFile(blob, {
    ref: { moduleName: "photos", exportName: "signUpload" },
  });
  ```

### BREAKING

- **`db.storage` is now the file-storage client** (Phase 10). The auth-
  session persistence adapter moves to `db.tokenStorage`. The
  `createClient({ storage })` option still configures the token adapter
  for backwards-compat, but reading `db.storage` now returns the file
  client. Callers that read the token adapter off `db.storage` need to
  switch to `db.tokenStorage` — a one-line rename in app code.

## 0.5.0 — 2026-05-12

### BREAKING

- **`db.functions.<m>.<n>().watch()` now connects to the graphql server's
  `/api/v1/realtime` WebSocket** (was a Deno-runtime sibling port). One WS
  per `db` client is multiplexed across function-level subscriptions and
  collection-level CDC subscriptions on the same endpoint.
- **Wire protocol change.** Before sending any subscribe frames, the SDK
  performs a GraphQL-WS-style auth handshake:
  - Client → Server: `{"type":"connection_init","payload":{"Authorization":"Bearer <jwt>"}}`
  - Server → Client: `{"type":"connection_ack"}`
    If no ack arrives within 5 s (or the server closes before ack), every
    pending subscription receives `SubError({code:"auth_timeout"})`.
- **Frame op-names renamed:**
  - `{op:"subscribe", ...}` → `{op:"subscribe-function", subId, projectId, ref, args}`
  - `{op:"unsubscribe", ...}` → `{op:"unsubscribe-function", subId}`
  - `{op:"result", ...}` → `{op:"function-result", subId, data, pageStatus?}`
  - `{op:"error", ...}` → `{op:"function-error", subId, code, message}`
- **No more `?token=<jwt>` query param.** The JWT is sent in the
  `connection_init` payload instead.
- **No more application-level `ping`/`pong` frames.** graphql uses native
  WebSocket ping/pong, which browsers and the `ws` library handle
  transparently.
- **`wsUrl` format changed.** Old format pointed at a Deno sibling port:
  `ws://localhost:<wsPort>/functions/v1/{projectId}/_watch`. New format:
  `ws://<graphql-host>/api/v1/realtime`.

### Migration

```diff
 const db = createClient({
   url: "http://localhost:10000",
   projectId: "acme/prod",
   publishableKey: "esk_pub_live_...",
-  wsUrl: "ws://localhost:10001/functions/v1/acme/prod/_watch",
+  wsUrl: "ws://localhost:10000/api/v1/realtime",
 });
```

No call-site changes are required — `db.functions.x.y(args).watch()` works
exactly the same. The protocol change is internal to the SDK. Users who
upgrade the SDK without updating `wsUrl` will see `auth_timeout` errors
because the old Deno sibling port does not understand `connection_init`.

## 0.4.0 — 2026-05-12

### BREAKING

- **Removed `db.nosql.collection(...)` and `db.collection(...)`.** The
  collection-style namespace and its top-level shortcut, deprecated in
  0.3.0, are gone. Migrate to typed functions via
  `db.functions.<module>.<name>(args)` — bundles can declare
  `schema.ts` for collection/index creation at deploy time, matching the
  Convex shape the rest of the SDK now follows.
- **Removed `db.init(schema)`.** Schema declaration moved to function
  bundles (`schema.ts`); admin/runbook flows that need a side-channel use
  the internal-only `POST /internal/nosql/schema/sync` endpoint on the
  graphql server.
- **Removed exports** `NoSqlNamespace`, `CollectionClient`,
  `defineSchema`, `defineCollection`, `resetNoSqlDeprecationWarning`,
  `SchemaDeclaration`, `CollectionDef`, `NoSqlIndexDef`, `FindOptions`,
  `UpdateOp`. They no longer have a backing surface on the server.

### Migration

```ts
// Before (0.3.x)
await db.nosql.collection("posts").insertOne({ title: "Hello" });
const posts = await db.nosql.collection("posts").find({ status: "draft" });

// After (0.4.x)
await db.functions.db.insert({ collection: "posts", doc: { title: "Hello" } });
const posts = await db.functions.db.find({
  collection: "posts",
  filter: { status: "draft" },
});
```

## 0.3.0 — 2026-05-11

### Added

- `db.functions.<module>.<name>(args)` — typed HTTP RPC namespace backed by a
  two-level `Proxy`. Each call POSTs to
  `${url}/functions/v1/${projectId}/${moduleName}.${exportName}` with
  `{ args }`. The response `{ data }` is unwrapped; `{ error, issues? }`
  throws `FunctionsError`.
- `createClient<Database, Functions>` — second generic for the new
  `db.functions` namespace. Defaults to `DefaultFunctions` (any module/export).
  Pair with codegen output for full call-signature types.
- `excalibase-codegen functions` — new CLI subcommand. Reads
  `GET /api/projects/{projectId}/functions/_metadata` and emits
  `functions.types.ts` mapping `module → export → FunctionRef<Args, unknown>`.
  Args interfaces are compiled from each export's `argsJsonSchema` via
  `json-schema-to-typescript`.
- `FunctionsNamespace`, `FunctionsError`, `FunctionRef`, `DefaultFunctions`,
  `ValidationIssue` — public types re-exported from `index`.

### Deprecated

- `db.nosql.collection(...)` and `db.collection(...)` now emit a one-shot
  `console.warn` pointing to `db.functions`. The collection API itself
  remains functional — removal is scheduled for the next major release.

### Notes

- `TResult` on `FunctionRef<TArgs, TResult>` is `unknown` for this release;
  return-type metadata lands once the runtime starts emitting it.
- `json-schema-to-typescript` moved from `devDependencies` to `dependencies`
  so `npx excalibase-codegen functions` resolves it at user dev time.
