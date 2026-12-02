// 实例存储同步 (app_storage.json / state.vscdb Protobuf)、多开自检与兼容性统一导出门面

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  CHANNEL_ENVS_DIR,
  INSTANCES_ROOT_DIR,
  readRelayConfig,
  readInstanceDescriptor,
  ensureInstanceIsolatedHome
} from "../store.mjs";
import {
  DEFAULT_AGY_OAUTH_CLIENTS,
  getOAuthClientForChannel,
  loadOAuthClients,
  AGY_OAUTH_CLIENTS,
  AGY_OAUTH_CLIENT_ID,
  AGY_OAUTH_CLIENT_SECRET,
  AGY_OAUTH_SCOPES,
  AGY_GCP_OAUTH_SCOPES,
  AGY_AUTH_SUCCESS_URL,
  invalidateWinCredCache,
  readWinCredToken,
  writeWinCredToken,
  writeWinCredIsolatedForProcess,
  writeInstanceTokenFile,
  readInstanceToken,
  readInstanceGcpRegionFromConfig,
  awaitLsLogTokenApplied,
  writeInstanceCredentialAndAwaitSync,
  normalizeIsoExpiry,
  buildCleanChannelToken,
  refreshOAuthAccessToken
} from "./wincred-auth.mjs";
import {
  parseLsLogInfo,
  getDetectedClientVersion,
  getCloudCodeUserAgent,
  buildLoadCodeAssistMetadata,
  listRunningLanguageServerProcesses,
  inspectActiveFieldInstances,
  collectOtherInstancePidSet,
  discoverLanguageServer,
  callLsRpc
} from "./ls-rpc.mjs";

export {
  DEFAULT_AGY_OAUTH_CLIENTS,
  getOAuthClientForChannel,
  loadOAuthClients,
  AGY_OAUTH_CLIENTS,
  AGY_OAUTH_CLIENT_ID,
  AGY_OAUTH_CLIENT_SECRET,
  AGY_OAUTH_SCOPES,
  AGY_GCP_OAUTH_SCOPES,
  AGY_AUTH_SUCCESS_URL,
  invalidateWinCredCache,
  readWinCredToken,
  writeWinCredToken,
  writeWinCredIsolatedForProcess,
  writeInstanceTokenFile,
  readInstanceToken,
  readInstanceGcpRegionFromConfig,
  awaitLsLogTokenApplied,
  writeInstanceCredentialAndAwaitSync,
  normalizeIsoExpiry,
  buildCleanChannelToken,
  refreshOAuthAccessToken,
  parseLsLogInfo,
  getDetectedClientVersion,
  getCloudCodeUserAgent,
  buildLoadCodeAssistMetadata,
  listRunningLanguageServerProcesses,
  inspectActiveFieldInstances,
  collectOtherInstancePidSet,
  discoverLanguageServer,
  callLsRpc
};

export function syncInstanceAppStorage(
  userDataDir,
  email,
  isGcp = false,
  isIsolated = false,
  gcpProjectId = "",
  gcpBillingMode = "agent_platform",
  gcpLocation = "global"
) {
  if (!userDataDir) return;
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    const appStoragePath = path.join(userDataDir, "app_storage.json");
    let storageObj = {};
    if (fs.existsSync(appStoragePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(appStoragePath, "utf8"));
        if (parsed && typeof parsed === "object") {
          storageObj = parsed;
        }
      } catch {}
    }
    if (isIsolated) {
      const hadMainWindowArtifacts = Boolean(
        storageObj["comments"] ||
          storageObj["aux-pane-v2-session"] ||
          storageObj["aux-pane-session"]
      );
      delete storageObj["aux-pane-v2-session"];
      delete storageObj["aux-pane-session"];
      delete storageObj["comments"];
      delete storageObj["projectsConversationOrder"];
      delete storageObj["lastCreatedProjectId"];
      if (hadMainWindowArtifacts) {
        for (const k of Object.keys(storageObj)) {
          if (k.startsWith("antigravity-multi-conversation-layout-")) {
            delete storageObj[k];
          }
        }
      }
    }
    storageObj["ide-install-wizard-shown"] = "true";
    storageObj["didAskForNotificationPermission"] = "true";
    const cleanEmail = String(email || "").trim();
    if (cleanEmail) {
      storageObj["agy.onboarding.lastLoginUsername"] = cleanEmail;
    }
    delete storageObj["jetski.onboarding.lastLoginUsername"];
    delete storageObj["jetski.onboarding.lastLoginIsGcpTos"];
    delete storageObj["auth-session"];
    storageObj["agy.onboarding.lastLoginIsGcpTos"] = isGcp ? "true" : "false";
    storageObj["agy.onboarding.lastLoginStrategy"] = isGcp ? "gcp" : "google";
    const cleanPid = isGcp ? String(gcpProjectId || "").trim() : "";
    if (cleanPid) {
      storageObj["jetski.gcp.projectId"] = cleanPid;
      storageObj["jetski.gcp.billingMode"] = gcpBillingMode || "agent_platform";
      storageObj["jetski.gcp.location"] = gcpLocation || "global";
    } else {
      delete storageObj["jetski.gcp.projectId"];
      delete storageObj["jetski.gcp.billingMode"];
      delete storageObj["jetski.gcp.location"];
    }
    fs.writeFileSync(appStoragePath, JSON.stringify(storageObj, null, 2), "utf8");
    const targetHome = isIsolated ? ensureInstanceIsolatedHome(userDataDir) : HOME_DIR;
    const geminiCfgPath = path.join(targetHome, ".gemini", "config", "config.json");
    if (fs.existsSync(geminiCfgPath)) {
      try {
        const gCfg = JSON.parse(fs.readFileSync(geminiCfgPath, "utf8"));
        if (gCfg && typeof gCfg === "object") {
          if (!gCfg.userSettings || typeof gCfg.userSettings !== "object") {
            gCfg.userSettings = {};
          }
          if (cleanPid) {
            gCfg.userSettings.gcpRegion = gcpLocation || "global";
          } else {
            delete gCfg.userSettings.gcpRegion;
          }
          fs.writeFileSync(geminiCfgPath, JSON.stringify(gCfg, null, 2), "utf8");
        }
      } catch {}
    }
  } catch {}
}

function encodeProtoVarint(val) {
  let v = BigInt(val >= 0 ? val : 0);
  const bytes = [];
  while (v > 0x7fn) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v & 0x7fn));
  return Buffer.from(bytes);
}

function encodeProtoTag(fieldNumber, wireType) {
  return encodeProtoVarint((fieldNumber << 3) | wireType);
}

function encodeProtoBytesField(fieldNumber, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ""), "utf8");
  return Buffer.concat([encodeProtoTag(fieldNumber, 2), encodeProtoVarint(data.length), data]);
}

function encodeProtoStringField(fieldNumber, str) {
  return encodeProtoBytesField(fieldNumber, Buffer.from(String(str || ""), "utf8"));
}

function encodeProtoTimestampField(fieldNumber, unixSeconds) {
  const tsBody = Buffer.concat([encodeProtoTag(1, 0), encodeProtoVarint(Math.max(1, Math.floor(Number(unixSeconds) || 0)))]);
  return encodeProtoBytesField(fieldNumber, tsBody);
}

function buildTopicMapEntryBuffer(keyStr, innerBytes) {
  const innerB64 = Buffer.from(innerBytes).toString("base64");
  const valWrapper = encodeProtoStringField(1, innerB64);
  const entry = Buffer.concat([
    encodeProtoStringField(1, keyStr),
    encodeProtoBytesField(2, valWrapper)
  ]);
  return encodeProtoBytesField(1, entry);
}

export function buildStateVscdbSyncPayload(tokenObj, email = "", gcpProjectId = "") {
  const cleanEmail = String(email || tokenObj?.id_token_email || "").trim();
  const cleanPid = String(gcpProjectId || tokenObj?.project_id || "").trim();
  const accessToken = String(tokenObj?.token?.access_token || "").trim();
  const refreshToken = String(tokenObj?.token?.refresh_token || "").trim();
  const expiryStr = String(tokenObj?.token?.expiry || "").trim();
  const parsedMs = expiryStr ? new Date(expiryStr).getTime() : 0;
  const expirySec = Number.isFinite(parsedMs) && parsedMs > 0
    ? Math.floor(parsedMs / 1000)
    : Math.floor(Date.now() / 1000) + 3500;

  const oauthParts = [
    encodeProtoStringField(1, accessToken),
    encodeProtoStringField(2, "Bearer"),
    encodeProtoStringField(3, refreshToken),
    encodeProtoTimestampField(4, expirySec)
  ];
  const oauthTopicBuf = buildTopicMapEntryBuffer("oauthTokenInfoSentinelKey", Buffer.concat(oauthParts));
  const oauthTokenB64 = oauthTopicBuf.toString("base64");

  const userStatusInner = cleanEmail ? encodeProtoStringField(7, cleanEmail) : Buffer.alloc(0);
  const userStatusTopicBuf = buildTopicMapEntryBuffer("userStatusSentinelKey", userStatusInner);
  const userStatusB64 = userStatusTopicBuf.toString("base64");

  let enterprisePrefsB64 = "";
  if (cleanPid) {
    const entTopicBuf = buildTopicMapEntryBuffer("enterpriseGcpProjectId", encodeProtoStringField(1, cleanPid));
    enterprisePrefsB64 = entTopicBuf.toString("base64");
  }

  return {
    email: cleanEmail,
    gcpProjectId: cleanPid,
    isGcp: Boolean(cleanPid),
    accessToken,
    oauthTokenB64,
    userStatusB64,
    enterprisePrefsB64
  };
}

export function getChannelEnvSnapshotPath(channelId) {
  const raw = String(channelId || "").trim();
  if (!raw) return "";
  const safe = raw.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return path.join(CHANNEL_ENVS_DIR, `${safe}.json`);
}

export function extractEmailFromUserStatusB64(b64) {
  const raw = String(b64 || "").trim();
  if (!raw) return "";
  try {
    const buf = Buffer.from(raw, "base64");
    const emailRe = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
    const outerStr = buf.toString("utf8");
    const direct = emailRe.exec(outerStr);
    if (direct) return direct[0];
    const b64Chunks = outerStr.match(/[A-Za-z0-9+/]{12,}={0,2}/g) || [];
    for (const chunk of b64Chunks) {
      if (chunk === "userStatusSentinelKey") continue;
      try {
        const innerStr = Buffer.from(chunk, "base64").toString("utf8");
        const m = emailRe.exec(innerStr);
        if (m) return m[0];
      } catch {}
    }
  } catch {}
  return "";
}

const EXCLUDED_SNAPSHOT_SYNC_KEYS = new Set([
  "antigravityUnifiedStateSync.oauthToken",
  "antigravityUnifiedStateSync.userStatus",
  "antigravityUnifiedStateSync.enterprisePreferences"
]);

export function syncInstanceStateVscdb(userDataDir, tokenObj, email = "", gcpProjectId = "", prevChannelIdHint = "", opts = {}) {
  if (!userDataDir || !tokenObj) return false;
  try {
    const dbPath = path.join(userDataDir, "User", "globalStorage", "state.vscdb");
    if (!fs.existsSync(dbPath)) {
      if (!opts?.createIfMissing) return false;
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    const payload = buildStateVscdbSyncPayload(tokenObj, email, gcpProjectId);
    const targetChannelId = String(
      payload.email ? (payload.gcpProjectId ? `${payload.email}#gcp:${payload.gcpProjectId}` : `${payload.email}#personal`) : ""
    ).trim();

    try {
      fs.mkdirSync(CHANNEL_ENVS_DIR, { recursive: true });
    } catch {}

    const db = new DatabaseSync(dbPath);
    try {
      try { db.exec("PRAGMA busy_timeout = 5000;"); } catch {}
      db.exec("CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)");

      // 1. 归档旧通道在 state.vscdb 中的专属非身份偏好快照（严格核验归属并剔除三类身份态键）
      try {
        const authRow = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("antigravityAuthStatus");
        const gcaRow = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("google.geminicodeassist");
        const entRow = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("antigravityUnifiedStateSync.enterprisePreferences");
        const usRow = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get("antigravityUnifiedStateSync.userStatus");
        let prevEmail = "";
        let prevPid = "";
        if (authRow?.value) {
          const parsedAuth = JSON.parse(String(authRow.value));
          prevEmail = String(parsedAuth?.email || "").trim();
        }
        if (gcaRow?.value) {
          const parsedGca = JSON.parse(String(gcaRow.value));
          prevPid = String(parsedGca?.["geminicodeassist.project"] || "").trim();
        }
        const usEmail = extractEmailFromUserStatusB64(usRow?.value);
        const verifiedDbEmail = prevEmail || usEmail;
        const hintEmail = prevChannelIdHint ? prevChannelIdHint.split("#")[0].trim() : "";
        const hintMatchesDb =
          Boolean(prevChannelIdHint) &&
          (!verifiedDbEmail || verifiedDbEmail.toLowerCase() === hintEmail.toLowerCase()) &&
          (!usEmail || usEmail.toLowerCase() === hintEmail.toLowerCase());

        const prevIsGcp = hintMatchesDb
          ? Boolean(prevChannelIdHint.includes("#gcp:") || prevPid || entRow?.value)
          : Boolean(prevPid || entRow?.value);
        const dbPrevChannelId = verifiedDbEmail
          ? (prevIsGcp && prevPid ? `${verifiedDbEmail}#gcp:${prevPid}` : (!prevIsGcp ? `${verifiedDbEmail}#personal` : ""))
          : "";
        const prevChannelId = (hintMatchesDb && prevChannelIdHint !== targetChannelId)
          ? prevChannelIdHint
          : dbPrevChannelId;
        const canArchivePrev =
          Boolean(prevChannelId) &&
          prevChannelId !== targetChannelId &&
          (!prevEmail || !usEmail || prevEmail.toLowerCase() === usEmail.toLowerCase());

        if (canArchivePrev) {
          const prevSnapPath = getChannelEnvSnapshotPath(prevChannelId);
          const syncRows = db
            .prepare("SELECT key, value FROM ItemTable WHERE key LIKE 'antigravityUnifiedStateSync.%' OR key LIKE 'jetskiStateSync.%'")
            .all();
          const savedItems = {};
          for (const r of syncRows) {
            if (!r?.key || EXCLUDED_SNAPSHOT_SYNC_KEYS.has(r.key)) continue;
            savedItems[r.key] = String(r.value ?? "");
          }
          if (prevSnapPath && Object.keys(savedItems).length > 0) {
            const snapEmail = prevChannelId.split("#")[0] || verifiedDbEmail || "";
            const snapPid = prevChannelId.includes("#gcp:") ? prevChannelId.split("#gcp:")[1] : "";
            fs.writeFileSync(
              prevSnapPath,
              JSON.stringify({ channelId: prevChannelId, email: snapEmail, gcpProjectId: snapPid, updatedAt: Date.now(), items: savedItems }, null, 2),
              "utf8"
            );
          }
        }
      } catch {}

      // 2. 彻底净空 state.vscdb 中所有旧账号/旧通道的同步键，实现 100% 净室环境隔离
      db.prepare(
        "DELETE FROM ItemTable WHERE key LIKE 'antigravityUnifiedStateSync.%' OR key LIKE 'jetskiStateSync.%' OR key IN ('antigravityAuthStatus', 'google.geminicodeassist')"
      ).run();

      const upsert = db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)");

      // 3. 若目标通道已有独立环境快照（不含身份态键），恢复其专属非凭据快照
      if (targetChannelId) {
        const targetSnapPath = getChannelEnvSnapshotPath(targetChannelId);
        if (targetSnapPath && fs.existsSync(targetSnapPath)) {
          try {
            const snapObj = JSON.parse(fs.readFileSync(targetSnapPath, "utf8"));
            const emailMatches = !snapObj?.email || !payload.email || String(snapObj.email).toLowerCase() === payload.email.toLowerCase();
            if (snapObj && snapObj.channelId === targetChannelId && emailMatches && snapObj.items && typeof snapObj.items === "object") {
              for (const [k, v] of Object.entries(snapObj.items)) {
                if (EXCLUDED_SNAPSHOT_SYNC_KEYS.has(k)) continue;
                upsert.run(k, String(v));
              }
            }
          } catch {}
        }
      }

      // 4. 每次必写入目标通道全新纯净凭据、userStatus 与企业项目状态（绝不保留或还原旧账号身份）
      if (payload.oauthTokenB64) {
        upsert.run("antigravityUnifiedStateSync.oauthToken", payload.oauthTokenB64);
      }
      if (payload.userStatusB64) {
        upsert.run("antigravityUnifiedStateSync.userStatus", payload.userStatusB64);
      }
      if (payload.isGcp && payload.enterprisePrefsB64) {
        upsert.run("antigravityUnifiedStateSync.enterprisePreferences", payload.enterprisePrefsB64);
      } else {
        db.prepare("DELETE FROM ItemTable WHERE key = ?").run("antigravityUnifiedStateSync.enterprisePreferences");
      }

      const cleanGcaObj = payload.isGcp && payload.gcpProjectId
        ? { "geminicodeassist.project": payload.gcpProjectId }
        : {};
      upsert.run("google.geminicodeassist", JSON.stringify(cleanGcaObj));

      const cleanAuthStatusObj = {
        name: payload.email ? payload.email.split("@")[0] : "User",
        email: payload.email || "",
        apiKey: payload.accessToken || ""
      };
      upsert.run("antigravityAuthStatus", JSON.stringify(cleanAuthStatusObj));
    } finally {
      db.close();
    }
    return true;
  } catch {
    return false;
  }
}

export function sanitizeAllIsolatedInstancesAppStorage() {
  if (process.env.AGY_RELAY_SKIP_STARTUP_SANITIZE === "1") return;
  try {
    if (!fs.existsSync(INSTANCES_ROOT_DIR)) return;
    const cfg = readRelayConfig();
    const runningProcs = listRunningLanguageServerProcesses(true);
    const runningPidSet = new Set(runningProcs.map((p) => p.pid));
    const dirs = fs.readdirSync(INSTANCES_ROOT_DIR, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const instDir = path.join(INSTANCES_ROOT_DIR, d.name);
      const desc = readInstanceDescriptor(instDir);
      const lsLogPrimary = parseLsLogInfo(path.join(instDir, "logs", "language_server.log"));
      const lsLogAlt = parseLsLogInfo(path.join(instDir, "logs", "google.antigravity", "language_server.log"));
      const normInstDir = instDir.toLowerCase();
      const isRunning =
        (desc?.lsPid && runningPidSet.has(Number(desc.lsPid))) ||
        (lsLogPrimary?.pid && runningPidSet.has(Number(lsLogPrimary.pid))) ||
        (lsLogAlt?.pid && runningPidSet.has(Number(lsLogAlt.pid))) ||
        runningProcs.some((p) => p.commandLine.toLowerCase().includes(normInstDir));
      if (isRunning) continue;

      if (desc && desc.email) {
        const chId = desc.activeChannelId || (desc.gcpProjectId ? `${desc.email}#gcp:${desc.gcpProjectId}` : `${desc.email}#personal`);
        const accObj = cfg?.accounts?.[chId];
        syncInstanceAppStorage(
          instDir,
          desc.email,
          Boolean(desc.gcpProjectId),
          true,
          desc.gcpProjectId || "",
          accObj?.gcpBillingMode || "agent_platform",
          accObj?.gcpLocation || "global"
        );
        const chTok = cfg?.__meta__?.channelTokensById?.[chId] || accObj?.storedToken;
        if (chTok) {
          const cleanTok = buildCleanChannelToken(
            chTok,
            desc.gcpProjectId || "",
            (accObj?.gcpBillingMode || "agent_platform") === "agent_platform" ? (accObj?.gcpLocation || "global") : "",
            false,
            accObj?.gcpBillingMode || "agent_platform"
          );
          writeInstanceTokenFile(instDir, cleanTok);
          syncInstanceStateVscdb(instDir, cleanTok, desc.email, desc.gcpProjectId || "", "", { createIfMissing: true });
        } else {
          ensureInstanceIsolatedHome(instDir);
        }
      }
    }
  } catch {}
}

if (process.env.AGY_RELAY_SKIP_STARTUP_SANITIZE !== "1") {
  sanitizeAllIsolatedInstancesAppStorage();
}

export function scheduleDetachedLanguageServerRestart(
  tokenToLock = null,
  activeLsHint = null,
  isGcpTarget = false,
  proxyUrlHint = "",
  restoreCredAfterSwitch = null
) {
  const activeLs = activeLsHint || discoverLanguageServer(false);
  invalidateWinCredCache();

  try {
    if (tokenToLock && !restoreCredAfterSwitch) {
      writeWinCredToken(tokenToLock);
    }
    if (activeLs) {
      const rawProxyHint = String(proxyUrlHint || "").trim();
      const proxyHintMatch = /^http:\/\/127\.0\.0\.1:(\d{4,5})$/i.exec(rawProxyHint);
      const proxyHintPort = proxyHintMatch ? Number(proxyHintMatch[1]) : 0;
      const validProxyHint = (proxyHintPort >= 1024 && proxyHintPort <= 65535) ? rawProxyHint : "";
      const targetUrl = isGcpTarget
        ? "https://cloudcode-pa.googleapis.com"
        : (validProxyHint || "https://cloudcode-pa.googleapis.com");
      callLsRpc(activeLs, "SetCloudCodeURL", { url: targetUrl }).catch(() => {});
      if (restoreCredAfterSwitch) {
        try {
          writeWinCredToken(restoreCredAfterSwitch);
        } catch {}
        setTimeout(() => {
          callLsRpc(activeLs, "SetCloudCodeURL", { url: targetUrl }).catch(() => {});
          callLsRpc(activeLs, "GetUserStatus", {}).catch(() => {});
          callLsRpc(activeLs, "RetrieveUserQuotaSummary", {}).catch(() => {});
        }, 1150);
        setTimeout(() => {
          callLsRpc(activeLs, "GetUserStatus", {}).catch(() => {});
          callLsRpc(activeLs, "RetrieveUserQuotaSummary", {}).catch(() => {});
        }, 2100);
      } else {
        setTimeout(() => {
          if (tokenToLock) writeWinCredToken(tokenToLock);
          callLsRpc(activeLs, "GetUserStatus", {}).catch(() => {});
          callLsRpc(activeLs, "RetrieveUserQuotaSummary", {}).catch(() => {});
        }, 400);
        setTimeout(() => {
          callLsRpc(activeLs, "GetUserStatus", {}).catch(() => {});
          callLsRpc(activeLs, "RetrieveUserQuotaSummary", {}).catch(() => {});
        }, 1500);
      }
    }
  } catch {}
}
