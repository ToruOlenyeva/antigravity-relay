[English](ARCHITECTURE.en.md) | [简体中文](ARCHITECTURE.md)

# Antigravity Relay Architecture Design

This document details the dual-layer channel architecture, full-tier (`Free` / `Plus` / `Pro` / `Ultra` / `GCP`) quota probe matrix, 3-card inline quota accordion UI, reload-free personal reverse proxy with `SetCloudCodeURL` drift self-healing, abort-safe `429`/network backoff retry state machine, lossless `thoughtSignature` scrubbing, and HTTP API specifications for Antigravity Relay.

## 1. System Architecture and Runtime Model

This extension operates within the <b>Google Antigravity 2.0</b> desktop client environment and consists of two collaborating components:
- <b>Pre-Invocation Routing & Self-Healing Hook (relay-hook.cjs)</b>: Attached to host `PreInvocation` and `Stop` lifecycle events, ensuring the Sidecar daemon is online before every agent turn and combining `language_server.log` tail-byte drift detection to keep `SetCloudCodeURL` pointed at the local transparent reverse proxy.
- <b>Sidecar Daemon & Visual Control Panel (sidecars/panel/)</b>: Built on a native build-free decoupled frontend/backend architecture, dual-hosting on the host-assigned dynamic port and fixed port `8089`, while bootstrapping the local CloudCode reverse proxy (default port `8091` with fallback across `8091..8099` and ephemeral ports) plus a `2s` drift watchdog.

### 1.1 Modular Project Structure

```
antigravity-relay/
├── assets/                      # Vector brand logo and bilingual HD previews
├── docs/                        # Deep technical architecture documentation
├── lib/
│   └── proto-scrub.cjs          # Offline Protobuf thoughtSignature scrubbing engine
├── sidecars/
│   └── panel/                   # Native build-free decoupled Sidecar panel
│       ├── bridge/              # Cohesive backend domain sub-modules
│       │   ├── channel-catalog.mjs     # Tier detection, API error parsing, model catalog & normalization
│       │   ├── channel-switch.mjs      # GCP card upsert, pool switch, billing & quad-store switching
│       │   ├── cloudcode-discovery.mjs # CloudCode gzip transport, GCP discovery & response parsing
│       │   ├── cloudcode-proxy.mjs     # Local proxy, SetCloudCodeURL liveness watchdog & retry engine
│       │   ├── ls-rpc.mjs              # Incremental LS log byte-cursor parser, process scan & Connect-RPC
│       │   ├── net-proxy.mjs           # System proxy detect, non-pooled CONNECT & SOCKS5 tunnel adapter
│       │   ├── oauth-extract.mjs       # PE64 binary dynamic OAuth client extractor
│       │   ├── oauth-launcher.mjs      # Isolated OAuth, multi-instance launcher & telemetry
│       │   ├── plugin-updater.mjs      # Git/ZIP self-updater with dirty-worktree protection
│       │   ├── quota-probe.mjs         # Multi-channel probe orchestrator, in-flight dedup & 600s cooldown
│       │   ├── route-selector.mjs      # Model family resolver & two-layer personal router
│       │   ├── signature-scrub.mjs     # Offline SQLite Protobuf signature scrubber
│       │   ├── snapshot-reconcile.mjs  # Host appearance reader, token backfill & quota reconciliation
│       │   ├── token-vault.mjs         # Windows DPAPI at-rest token encryption/decryption engine
│       │   ├── wincred-auth.mjs        # Dual OAuth client router, WinCred P/Invoke & token refresh
│       │   └── wincred-ls.mjs          # Instance store sync (app_storage/state.vscdb) & compat barrel
│       ├── app.js               # Frontend interaction, custom dropdowns, lifecycle & sync engine
│       ├── i18n.js              # Strictly isolated English and Chinese dictionary
│       ├── index.html           # Frontend 3-card HTML skeleton structure
│       ├── ls-bridge.mjs        # Backend orchestrator, snapshot builder & barrel export facade
│       ├── main.mjs             # Backend dual-port HTTP router and SSE broadcaster
│       ├── store.mjs            # Atomic config persistence and stale model sanitizer
│       ├── styles.css           # Frontend adaptive light/dark and Modern/Classic stylesheet
│       ├── ui-channels-drawers.js # Channel cards, inline quota accordion & error diagnostic drawers
│       ├── ui-prefs.js          # Appearance styles, 4-tier font scale, host sync & updater UI module
│       ├── ui-routing.js        # Model routing, exhaustion fallback & auto-retry toggle controls
│       └── ui-session-quota.js  # Inline quota progress rings, model chips & multi-pool node builder
├── agy-relay-config.example.json # Sanitized example configuration file
├── hooks.json                   # Antigravity Hook configuration
├── open-panel.bat               # Standalone window quick launcher script
├── plugin.json                  # Antigravity plugin public manifest
├── relay-hook.cjs               # Session lifecycle Hook interceptor and drift detector
├── README.en.md                 # English documentation
└── README.md                    # Chinese documentation
```

```
+-----------------------------------------------------------------------+
|                       Google Antigravity 2.0 Host                     |
|  +---------------------------+       +-----------------------------+  |
|  |   language_server.exe     |       |   Auxiliary Pane / 8089     |  |
|  +-------------+-------------+       +--------------+--------------+  |
|                |                                    |                 |
+----------------|------------------------------------|-----------------+
                 | SetCloudCodeURL + 2s Drift Watch   | HTTP + SSE
                 v                                    v
+-----------------------------------------------------------------------+
|              Antigravity Relay Sidecar (Port 8089 & Proxy)            |
|  +-----------------------------------------------------------------+  |
|  |  Local Transparent Proxy (8091..8099 / Drift Watchdog / Retry)  |  |
|  |  - Dynamically swaps target personal Authorization: Bearer      |  |
|  |  - Strips JSON thoughtSignature in flight to prevent 400 errors |  |
|  |  - Abort-safe exponential backoff retry (429 / 5xx / socket)    |  |
|  +-----------------------------------------------------------------+  |
|  |  3-Card Unified UI (Signature / Accounts+Quotas / Model Routing)|  |
|  +-----------------------------------------------------------------+  |
|  |  Isolated OAuth PKCE Flow + Offline SQLite Protobuf Scrubber    |  |
|  +-----------------------------------------------------------------+  |
+-----------------------------------------------------------------------+
```

## 2. Full-Tier Detection Matrix, Quota Probes & Structured Error Diagnosis

### 2.1 Dynamic Client Version Handshake, LoadCodeAssist Fallback & Daily Quota Retrieval
`wincred-ls.mjs` and `cloudcode-discovery.mjs` / `quota-probe.mjs` extract the live client version from `language_server.log` (e.g., `Language server version: 2.29.0`) and pass `{ ideType: "JETSKI", ideVersion: "<clientVersion>", pluginType: "GEMINI", platform: "WINDOWS_AMD64" }` to `/v1internal:loadCodeAssist` (querying `https://cloudcode-pa.googleapis.com` first for personal accounts and automatically falling back to `https://daily-cloudcode-pa.googleapis.com` on non-200 or empty responses) to acquire a dedicated companion project ID (avoiding the `"aicode-consumers"` downgraded pool 429 trap). Personal quota retrieval then targets the Daily ledger (`https://daily-cloudcode-pa.googleapis.com`) via `/v1internal:fetchAvailableModels` and `/v1internal:retrieveUserQuotaSummary` (`GCP` channels query `cloudcode-pa.googleapis.com` directly):
- With native client headers and a valid companion project ID, upstream delivers all three official quota groups for paid `Pro` and `Ultra` accounts—`Gemini Models` (5-hour + weekly limits), `Claude and GPT Models` (5-hour + weekly limits), and `Gemini 4 Argon` (`bucketId: "gemini-argon-wtu-weekly"` weekly limit)—cached under `acc.cachedQuota` and `acc.cachedQuotaByPool.daily`.
- Handling Go `proto3` zero-value omission: when a bucket or model reports `remainingFraction === undefined` alongside a non-empty `resetTime`, the engine accurately evaluates remaining quota as `0%` (exhausted) rather than defaulting to `100%`.

### 2.2 Tier Classification (Unknown Fallback), Inline Accordions & Multi-Instance Isolation
`channel-catalog.mjs`, `cloudcode-discovery.mjs`, and `quota-probe.mjs` classify tiers, assemble live model whitelists, and normalize probe diagnostics from upstream metadata:
1. <b>Strict Native List Alignment, `dynamicModelRegistry` Self-Learning & `Unknown` Fallback</b>: Foreground active accounts read live available models directly from host `GetUserStatus` (`clientModelConfigs`), filtering out `disabled` / `Unavailable`; background probes strictly adhere to the `agentModelSorts` whitelist (excluding `\bsonar\b` telemetry nodes) and auto-learn placeholders plus `Orchestrator (Argon)` (`MODEL_PLACEHOLDER_M668` $\rightarrow$ `gemini-pro-orchestrator-g1-pro`) into `dynamicModelRegistry`, while enforcing `translate="no" class="notranslate"` on badges and falling back to `Unknown` when unverified.
2. <b>Isolated OAuth Refresh, Probe Resilience & 600s Routing Cooldown</b>: `buildCleanChannelToken` in `wincred-auth.mjs` preserves `refreshedForRt` matching `refresh_token`; `net-proxy.mjs` forces `agent: false` (plus `setNoDelay(true)`) on HTTP `CONNECT` requests so Node 26's default `keepAlive` globalAgent never pools half-closed tunnel sockets, falling back direct only on `ECONNREFUSED` / `ENOTFOUND` / `EHOSTUNREACH` / `ENETUNREACH` while retrying transient tunnel errors and returning `proxyFailed: true` instead of hanging on direct black-hole IPs; `callCloudCodeApi` negotiates `Accept-Encoding: gzip, deflate, br` (shrinking `fetchAvailableModels` from `~264KB` to `~15KB`) with a `12s` timeout, 1 retry, `2`-worker concurrency cap, per-channel in-flight Promise deduplication in `probeChannelQuotaSnapshot`, `15s` post-stream background refresh debouncing in `cloudcode-proxy.mjs`, and no redundant re-probing when `companionProjectId` is empty; `parseCloudCodeApiError` excludes `loadIneligibleInfo` under transient `network_error`, suppresses single background network hiccups when valid `cachedQuota` exists (`>= 2` threshold), stamps a `600000ms` cooldown on `#3501` / `VALIDATION_REQUIRED`, enforces a trusted Google verification host whitelist when extracting fallback `validationUrl` (`accounts`/`myaccount`/`support`/`one`/`payments`/`families.google.com`, rejecting `developers.google.com` doc links on `401` errors), and frontend `startIsolatedBrowserLogin` validates `res.ok`/`error` with explicit Toast feedback instead of swallowing errors; to prevent `VALIDATION_REQUIRED` accounts (where `fetchAvailableModels` returns `200` while `retrieveUserQuotaSummary` returns `403`) or transient empty summaries from clearing hard errors or collapsing dual-window views, `quota-probe.mjs` retries empty non-auth summaries with an alternate payload, gates `hasValidModelsOnly` against `401/403`/verification hard errors and pre-existing hard errors, and preserves same-tier `quotaGroups` on transient misses, reinforced by live LS group self-healing in `snapshot-reconcile.mjs`, non-empty group preservation in `store.mjs`, and bucket-level revision hashing in `main.mjs`.
3. <b>Three-Card Fused UI & CSS Grid Inline Quota Accordions</b>: Consolidates the dashboard into Session Thought Signature, Channels & Accounts, and Model Routing; each account card renders its inline quota drawer using CSS Grid (`grid-template-rows: 0fr <-> 1fr` with a `.account-quota-drawer-clip` overflow wrapper and `140ms cubic-bezier(0.2, 0, 0, 1)` timing), eliminating discrete `content-visibility` collapse stalls and keeping error drawers independent.
4. <b>Isolated Multi-Instance Launcher (`+ Multi-Instance`) & Hard Bucket Separation</b>: `oauth-launcher.mjs` isolates Chromium `userData` via `--user-data-dir=<path>` while preserving primary `writer_id`; OAuth logins and account deletions segregate personal (`oauthTokensByEmail`) and `GCP` (`gcpOAuthTokensByEmail`) credentials across physical buckets, with `store.mjs` validating channel type, `savedAt`, and rotated `refresh_token` during concurrent writes.

### 2.3 Native Dual OAuth Client Selection & `SearchGCPProjects` Discovery
To mirror Antigravity's native GCP project picker, `wincred-ls.mjs`, `oauth-launcher.mjs`, and `cloudcode-discovery.mjs` implement native client routing and discovery:
1. <b>PE64 Dual OAuth Client Routing, 3-Tier Backward-Compatible Extraction & MCP Filtering</b>: `getOAuthClientForChannel(channelType)` selects the consumer client (`1071006060591-`) for personal channels and the Cloud Resource Manager enabled GCP-TOS client (`884354919052-`) for `GCP` channels, while explicitly filtering out unrelated MCP Google Pay clients (`1098991175725-`). Under the hood, [oauth-extract.mjs](../sidecars/panel/bridge/oauth-extract.mjs) executes a 3-tier backward-compatible chain (<b>Tier 1</b> register-agnostic Go x64 initializer matching `rcx` in `<= 2.37.0`, `rdx` in `2.38.0+`, and `r8..r15`; <b>Tier 2</b> `.rdata` RVA collection paired by `.text` `RIP-relative LEA` proximity with 35-byte clamping against packed non-NUL strings; <b>Tier 3</b> bounded `.rdata` window fallback) so both legacy and upgraded clients remain compatible.
2. <b>`AGY_GCP_OAUTH_SCOPES` Separation</b>: Bypass GCP OAuth flows use `AGY_GCP_OAUTH_SCOPES` (dropping the consumer-only `aicode` scope while retaining `cloud-platform` and identity scopes), and `refreshOAuthAccessToken(refreshToken, preferChannelType)` prioritizes the matching client first.
3. <b>Native `SearchGCPProjects` Alignment & Inline Authorize-and-Scan Prompt</b>: `fetchCloudResourceV3Projects` calls `GET /v3/projects:search?query=state%3AACTIVE&pageSize=100` (without `X-Goog-User-Project`), retains genuine AI Studio projects (`gen-lang-client-` prefix in `channel-catalog.mjs` and `app.js`), and classifies consumer-token `403` errors as `reason: "gcp_oauth_required"` to render the inline "Authorize GCP & Scan" button in the Add GCP drawer.

## 3. Dual-Layer Channel Architecture: Primary Reload Switch vs Reload-Free Personal Routing

### 3.1 Layer 1: Primary Channel Activation, Quad-Store Auth Sync & Dual-Mode Signature Scrubbing
When a user clicks "Activate" on any channel card in Channels & Accounts:
1. <b>Antigravity 2.29+ / 2.43.1+ Dual-Track Quad-Store Auth Sync & Single-Instance Restart</b>: Explicitly stamps `auth_method: "consumer"` or `auth_method: "gcp"`, reads `gemini:antigravity-unified` first with fallback to `gemini:antigravity`, and dual-writes both `gemini:antigravity-unified` (with `"unified": true`) and legacy `gemini:antigravity` via Win32 `CredWriteW` (including isolated instances) alongside `state.vscdb` Protobuf Sentinel, `google.geminicodeassist`, and `app_storage.json`; the offline restart script preserves `HashSet` returns with `return ,$set` and `[int[]]` coercion to reliably terminate target processes before detached WMI relaunch and pre-start credential re-application.
2. <b>Session Signature Detection & Lossless Offline Protobuf Scrubbing</b>: Inspects `.db` and `.db-wal` signature ownership alongside `transcript.jsonl` stats (with `readOk` lock verification); the Clear Signature menu supports active-session or project-wide mismatched cleanup followed immediately by `PRAGMA wal_checkpoint(TRUNCATE);` to prevent WAL bounce-back.

### 3.2 Layer 2: Local Reverse Proxy, Drift Self-Healing & Auto-Retry Engine
When running in any personal channel, the bottom Model Routing card performs zero-reload compute routing across personal accounts (`GCP` stays completely isolated):
1. <b>`SetCloudCodeURL` Proxy Mounting, Liveness Gate, v2.43.1+ Silent Drift Self-Healing & De-4 Family Equivalence</b>: The embedded proxy binds across `[8091..8099, 0]`, uniformly accepts any valid loopback port (`1024..65535`), and enforces a `/__agy_proxy_ping` (`350ms` timeout) liveness gate before calling `SetCloudCodeURL` to prevent dead-port `connectex` failures. To counter Antigravity v2.43.1+ silent resets from autonomous `/v1internal:loadCodeAssist` or `UseAICodeMendel` where HTTP 429 omits direct URLs in logs: ① the local proxy schedules a `200ms` delayed forced `SetCloudCodeURL` remount after autonomous `loadCodeAssist` (`> 8s` since last sync, `15s` debounce); ② the shared 64KB tail-byte detector `hasLsDriftedToDirectCloudCodeUrl` anchors only on `SetCloudCodeURL` and local inference endpoints (never `loadCodeAssist`) while flagging `UseAICodeMendel routing switch changed`, `Auth succeeded, refreshing features`, `HTTP 429` / `RESOURCE_EXHAUSTED (code 429)`, and `connectex` errors; ③ a `2s` `statSync` Sidecar watchdog (`4s` debounce) and `45s` keepalive TTL re-mount promptly; ④ `channel-catalog.mjs`, `route-selector.mjs`, `cloudcode-proxy.mjs`, and `relay-hook.cjs` treat `Gemini 4 X` and `Gemini X` as equivalent families so model renames preserve routing without mismatches.
2. <b>Two-Layer Reset Auto-Poll & Lowest-Tier-First Exhaustion Fallback</b>: Full-pool auto-poll (`auto_poll`) sorts eligible personal accounts first by ascending weekly reset time and second by ascending 5-hour reset time (sticking to the active account within the same reset window); when `routing.tierFallbackToAny` is enabled, exhausted or rate-limited tier/account targets fall back from the lowest eligible tier upward (`Free -> Plus -> Trial Pro -> Paid Pro -> Ultra`, preserving reset-time ordering within the same tier) to conserve higher paid quotas.
3. <b>Abort-Safe `429` / `5xx` / Network Backoff Retry Engine (`autoRetryOnTransientError`)</b>: Controlled by the second capsule switch in Model Routing (default `true`). Before response headers are sent, binds `req.on("aborted")` and `res.on("close")` to abort pending sleeps cleanly (`sleepAbortable`) across three bounded retry budgets: ① socket errors/timeouts up to 3 retries `[800, 1800, 3200]ms`; ② upstream `500/502/503/504` up to 3 retries `[1000, 2200, 4000]ms`; ③ post-failover `429` when all eligible pool accounts return rate-limited, up to 2 retries using clamped `Retry-After` (`[500, 6000]ms`) or `[1500, 3000]ms` after clearing `excludedIds`.
4. <b>Intercepting `/v1internal:fetchAvailableModels` & Respecting Empirical Boundaries</b>: Injects target account quota percentages when the active personal account hits `0%` on a routed model; strictly preserves gateway, process auth-cache, and Tink key-domain separation between `GCP` and personal channels.

## 4. HTTP API Specifications

All endpoints are served identically from both the host-assigned internal Sidecar port and `http://127.0.0.1:8089`.

### 4.1 Get Live System Snapshot and Quota State
- <b>Route</b>: `GET /api/status`
- <b>Query Parameters</b>: `force=1` (bypasses cache for live probes), `light=1` (lightweight sync reusing `30s` RPC cache).
- <b>Response</b>: Full JSON snapshot containing `lsOnline`, `activeAccount`, `availableModels`, `quotaGroups`, `accounts`, `routing`, `stateRevision`, `configMtimeMs`, and `oauthPending`.

### 4.2 Real-Time State Broadcast (SSE), Embedded Version Check & Watchdogs
- <b>Standalone SSE Stream</b>: `GET /api/events` pushes `0ms` updates on `127.0.0.1:8089`; host gateway streams cap at `<= 2` concurrent clients and recycle cleanly after `20s`.
- <b>Embedded Version Probe</b>: `GET /api/state-version` returns `revision`, `frontendVersion`, `configMtimeMs`, `oauthPending`, and `lastOAuthEventId`, keeping `plugin://` embeds visibility-gated to preserve Chromium's 6-connection pool.
- <b>Liveness Watchdog & Zero-Write No-Op Guard</b>: `main.mjs` probes `ANTIGRAVITY_LS_ADDRESS` via TCP every `5s`; `store.mjs` and `relay-hook.cjs` short-circuit identical disk writes while `wincred-ls.mjs` reads `language_server.log` incrementally.

### 4.3 Channel, Instance & Diagnostic Management Endpoints
- <b>Save Currently Logged-In Account</b>: `POST /api/save-current-account`
- <b>Start Isolated OAuth Login</b>: `POST /api/start-oauth-login`
- <b>Cancel Pending OAuth Login</b>: `POST /api/cancel-oauth-login`
- <b>Switch Active GCP Billing Project</b>: `POST /api/switch-project` (Payload: `{ "projectId": "my-proj" }`)
- <b>Discover Accessible GCP Projects</b>: `POST /api/discover-gcp-projects` (Payload: `{ "email": "user@gmail.com" }`)
- <b>Add Independent Personal Channel</b>: `POST /api/add-personal-channel` (Payload: `{ "email": "user@gmail.com" }`)
- <b>Add Independent GCP Channel Card</b>: `POST /api/add-gcp-channel` (Payload includes `email`, `projectId`, `gcpBillingMode`, `gcpLocation`)
- <b>Update Account Project Binding or Alias</b>: `POST /api/update-account` (Payload includes `accountId`, `gcpProjectId`, `gcpBillingMode`, `gcpLocation`, `alias`)
- <b>Activate Target Channel</b>: `POST /api/switch-account` (Payload: `{ "accountId": "user@gmail.com#personal", "scrubSignatures": true, "conversationId": "<uuid>" }`)
- <b>Check Ephemeral Model Compute Route</b>: `POST /api/route-channel` (Payload: `{ "accountId": "user@gmail.com#personal" }`)
- <b>Launch Isolated Multi-Instance</b>: `POST /api/launch-instance` (Payload: `{ "accountId": "user@gmail.com#gcp:my-proj" }`)
- <b>Dual-Mode Thought Signature Scrub</b>: `POST /api/scrub-signatures` (Payload: `{ "mode": "current" | "mismatched", "conversationId": "<uuid>" }`)
- <b>Probe Channel Quota and Diagnostic State</b>: `POST /api/probe-channel-quota` (Payload: `{ "channelId": "user@gmail.com#personal" }`)
- <b>Open Google Verification or Help URL in System Browser</b>: `POST /api/open-external-url` (HTTPS allowlist for Google domains)
- <b>Switch Personal Quota Ledger Compatibility Endpoint</b>: `POST /api/switch-quota-pool` (Payload: `{ "pool": "daily" | "prod" }`)
- <b>Delete Target Channel Snapshot</b>: `POST /api/delete-account` (Payload: `{ "accountId": "user@gmail.com#personal" }`)

### 4.4 Model Routing, Localization & Self-Updater Endpoints
- <b>Save Model Routing & Global Toggle Rules</b>: `POST /api/save-routing` (Payload includes `modelId`, `variantIds`, `targetSpec`, `routeScope`, `tierFallbackToAny`, `autoRetryOnTransientError`, `autoRelayOnLowQuota`)
- <b>Switch UI Language and Persist Metadata</b>: `POST /api/set-language` (Payload: `{ "lang": "zh" }` or `{ "lang": "en" }`)
- <b>Plugin Self-Updater Endpoints</b>: `GET /api/updater-status`, `POST /api/updater-check`, `POST /api/updater-config` (`manual` / `auto` / `off`), `POST /api/updater-apply`
