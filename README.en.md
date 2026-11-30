[English](README.en.md) | [简体中文](README.md)

<div align="center">
  <img src="assets/logo.svg" alt="Antigravity Relay Logo" width="72" height="72" />
  <h1>Antigravity Relay</h1>
  <p>
    <b>Native Multi-Account Quota Monitor, Isolated Channel Pool & Zero-Reload Model Router for Google Antigravity 2.0</b><br>
    Full-tier detection (Free / Plus / Pro / Ultra / GCP), inline quota accordions, drift-healing proxy, 429/network auto-retry, and seamless personal relay.
  </p>
  <p>
    <a href="https://antigravity.google/"><img src="https://img.shields.io/badge/Google%20Antigravity%202.0-Plugin-4285F4?style=flat-square&logo=google&logoColor=white" alt="Google Antigravity 2.0 Plugin" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D%2018-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" /></a>
    <a href="docs/ARCHITECTURE.en.md"><img src="https://img.shields.io/badge/Dependencies-Zero-brightgreen?style=flat-square" alt="Zero Dependencies" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-orange?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/ToruOlenyeva/antigravity-relay/stargazers"><img src="https://img.shields.io/github/stars/ToruOlenyeva/antigravity-relay?style=flat-square&logo=github" alt="GitHub Stars" /></a>
  </p>
</div>

> <b>End single-account quota anxiety and cross-channel signature errors</b>: A multi-account pool and compute routing plugin built for <b>Google Antigravity 2.0</b>. Manage personal accounts (<code>Free</code> / <code>Plus</code> / <code>Pro</code> / <code>Ultra</code>) alongside <code>GCP</code> project channels inside one client, unified into three ultra-compact cards with inline quota drawers, <code>SetCloudCodeURL</code> drift self-healing, and <code>429</code> / transient network auto-retry.

<div align="center">
  <img src="assets/preview-en.png" width="840" alt="Antigravity Relay Preview" />
</div>

---

## ✨ Key Features

- <b>Three-Card Layout & Inline Quota Accordions</b>: Consolidates the dashboard into three focused cards—Session Thought Signature, Channels & Accounts, and Model Routing; click any account row trigger to smoothly expand or collapse its inline quota drawer (Gemini, Claude/GPT, Orchestrator rings, reset countdowns, and available models) plus clickable error diagnostic drawers.
- <b>Full-Tier Detection & Native Model Alignment</b>: Identifies <code>Free</code>, <code>Plus</code>, <code>Pro</code>, <code>Ultra</code>, and <code>GCP</code> channels (falling back to <code>Unknown</code> when unverified) via dynamic client-version handshakes and CloudCode probes; aligns strictly with Antigravity <code>GetUserStatus</code> / <code>agentModelSorts</code> whitelists and <code>dynamicModelRegistry</code> while guarding badges with <code>translate="no"</code>.
- <b>Zero-Reload Personal Proxy & Drift Self-Healing</b>: Runs an embedded local reverse proxy (default port <code>8091</code> with <code>8091..8099</code> and ephemeral fallback) to hot-swap <code>Bearer Token</code> and companion project IDs; adds <code>language_server.log</code> tail-byte drift detection plus a 3s Sidecar watchdog to re-mount <code>SetCloudCodeURL</code> immediately whenever host reconnects or <code>[AuthProvider]</code> resets upstream URLs.
- <b>Dual-Layer Reset Polling & Tier Exhaustion Fallback</b>: Route any model via Follow Active, Auto-Poll Eligible, Pin Account, or Tier Priority, sorting eligible accounts by Weekly Reset first then 5h Reset, controlled by the persistent Tier Exhaustion Auto-Fallback capsule switch.
- <b>Auto-Retry on 429 & Transient Network Errors</b>: Features a dedicated persistent toggle in the Model Routing card (enabled by default); when pool failover exhausts on <code>429</code>, upstream returns <code>500/502/503/504</code>, or sockets drop/time out, retries with abort-safe exponential backoff and <code>Retry-After</code> handling without spinning on cancelled client requests.
- <b>Lossless Signature Scrubbing, Isolated Instances & 4-Store Sync</b>: Inspects conversation signature ownership and provides dual-mode scrubbing with <code>wal_checkpoint(TRUNCATE)</code> anti-rebound protection, paired with <code>+ Multi-Instance</code> directory isolation and Antigravity <code>WinCred</code> + <code>state.vscdb</code> 4-store sync.
- <b>Dual UI Styles, Host Font Sync & In-Panel Updater</b>: Includes a Preferences tab supporting Modern borderless and Classic card styles, Light/Dark/System themes, 4-step host-aligned scaling, and one-click Git/ZIP self-updates.

---

## 🔄 Core Workflow Architecture

```mermaid
flowchart TD
    A["User sends a prompt / invokes subagent"] --> B{"Resolve Active Primary Channel"}
    B -- "Personal Tier (Free / Plus / Pro / Ultra)" --> C["Mount Local Proxy via SetCloudCodeURL + 3s Drift Watchdog"]
    C --> D["Apply Per-Model Route (Follow Active / Auto-Poll / Tier / Account)"]
    D --> E["Hot-Swap Bearer Token + Strip JSON thoughtSignature + 429/5xx Backoff Retry"]
    E --> F["Zero-Reload CloudCode Inference & Async Quota Refresh"]
    B -- "Click Activate (incl. GCP <-> Personal)" --> G["Overwrite 4-Store Credentials + Offline SQLite Scrubbing + Restart LS"]
```

---

## 🚀 Quick Installation

Built with pure native Node.js and <b>Zero External Dependencies</b>—clone and run without <code>npm install</code>.

### 1. Clone into the Antigravity plugins directory

<b>macOS / Linux</b>:
```bash
git clone https://github.com/ToruOlenyeva/antigravity-relay.git ~/.gemini/config/plugins/antigravity-relay
```

<b>Windows (PowerShell)</b>:
```powershell
git clone https://github.com/ToruOlenyeva/antigravity-relay.git "$env:USERPROFILE\.gemini\config\plugins\antigravity-relay"
```

<b>Windows (CMD)</b>:
```cmd
git clone https://github.com/ToruOlenyeva/antigravity-relay.git %USERPROFILE%\.gemini\config\plugins\antigravity-relay
```

### 2. Activate & Launch

Restart Google Antigravity or enable Antigravity Relay in Plugin Settings to open it inside the right auxiliary pane.

---

## 📖 User Guide

### 1. Inline Quota Drawers, Error Diagnostics & Signature Scrubbing
Open the Relay panel in the Antigravity right auxiliary pane:
- <b>Click Any Account for Live Quotas</b>: Each row keeps Activate, Remove, and compact error pills inline; click the expand trigger on any account to toggle its inline quota accordion (weekly/5h rings and model chips) without cluttering the top view.
- <b>Session Thought Signatures</b>: The top card tracks signature ownership (<code>GCP</code> / <code>Personal</code> / <code>None</code>) and provides a dual-mode scrub menu for either the current chat or mismatched project history.

### 2. Channel Pool, Bypass OAuth & Isolated Multi-Instance
- <b>Save Current / + Add Account</b>: Capture the active session credentials or launch a local-port Google OAuth 2.0 + PKCE browser flow with zero interruption to running chats.
- <b>Activate & + Multi-Instance</b>: Switch primary channels with 4-store sync and single-instance restart, or spin up an isolated complementary user-data-dir instance with automatic cross-channel interlocks.

### 3. Zero-Reload Personal Routing, Fallback & Auto-Retry
- The bottom Model Routing card aggregates all supported personal-pool models while keeping <code>GCP</code> billing channels strictly isolated.
- Keep both Auto-Fallback and 429/Network Auto-Retry enabled so exhausted tiers automatically fail over and transient rate limits or socket drops recover seamlessly.

### 4. Preferences & Standalone Window Mode
- Switch to the Preferences tab to customize theme, Modern/Classic style, host font scaling, and updater mode, or launch <code>open-panel.bat</code> / visit <code>http://127.0.0.1:8089</code> as a standalone window.

---

## 📚 Technical Documentation

| Module | Technical Scope & Details | Link |
| :--- | :--- | :--- |
| <b>System Architecture</b> | 3-card inline quota UI, drift-healing proxy, 429/5xx retry engine, dual-layer signature scrubbing & HTTP API specs | [Read Architecture Doc](docs/ARCHITECTURE.en.md) |
| <b>Example Config Profile</b> | Sanitized JSON template covering multi-tier personal accounts, GCP channels & routing rules | [View Example Config](agy-relay-config.example.json) |

---

## 🤝 Contributors

- <b>[Toru Olenyeva](https://github.com/ToruOlenyeva)</b>
- <b>[Google Antigravity](https://antigravity.google/)</b>

---

## 📄 License

Open-sourced under the [<b>MIT License</b>](LICENSE).
