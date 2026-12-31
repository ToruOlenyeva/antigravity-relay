// OAuth 客户端选型、Windows CredMan P/Invoke、实例令牌读写与 Token 刷新模块

import https from "node:https";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  HOME_DIR,
  JETSKI_TOKEN_FILE,
  readRelayConfig,
  resolveCurrentInstanceContext,
  getInstanceTokenFilePath,
  ensureInstanceIsolatedHome
} from "../store.mjs";
import { getDynamicOAuthClientsSync } from "./oauth-extract.mjs";
import { createProxiedHttpsAgent } from "./net-proxy.mjs";

export const DEFAULT_AGY_OAUTH_CLIENTS = [];

export function getOAuthClientForChannel(channelType = "personal") {
  const clients = loadOAuthClients();
  const loginClients = clients.filter((c) => c && c.clientId && !/^1098991175725-/i.test(c.clientId));
  const pool = loginClients.length > 0 ? loginClients : clients;
  if (channelType === "gcp") {
    return (
      pool.find((c) => /^884354919052-/i.test(c.clientId)) ||
      pool.find((c) => !/^1071006060591-/i.test(c.clientId)) ||
      pool[0] ||
      { clientId: "", clientSecret: "" }
    );
  }
  return (
    pool.find((c) => /^1071006060591-/i.test(c.clientId)) ||
    pool[0] ||
    { clientId: "", clientSecret: "" }
  );
}

export function loadOAuthClients() {
  const merged = [];
  const addClient = (c) => {
    if (!c || !c.clientId || !c.clientSecret) return;
    if (!merged.some((x) => x.clientId === c.clientId && x.clientSecret === c.clientSecret)) {
      merged.push({ clientId: String(c.clientId).trim(), clientSecret: String(c.clientSecret).trim() });
    }
  };
  if (process.env.AGY_OAUTH_CLIENT_ID && process.env.AGY_OAUTH_CLIENT_SECRET) {
    addClient({ clientId: process.env.AGY_OAUTH_CLIENT_ID, clientSecret: process.env.AGY_OAUTH_CLIENT_SECRET });
  }
  try {
    const cfg = readRelayConfig();
    if (Array.isArray(cfg?.__meta__?.oauthClients)) {
      for (const c of cfg.__meta__.oauthClients) addClient(c);
    }
  } catch {}
  for (const c of getDynamicOAuthClientsSync()) addClient(c);
  return merged;
}

export const AGY_OAUTH_CLIENTS = loadOAuthClients();
export const AGY_OAUTH_CLIENT_ID = AGY_OAUTH_CLIENTS[0]?.clientId || "";
export const AGY_OAUTH_CLIENT_SECRET = AGY_OAUTH_CLIENTS[0]?.clientSecret || "";
export const AGY_OAUTH_SCOPES = [
  "openid", "email", "profile", "https://www.googleapis.com/auth/aicode", "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"
];
export const AGY_GCP_OAUTH_SCOPES = [
  "openid", "email", "profile", "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile"
];
export const AGY_AUTH_SUCCESS_URL = "https://antigravity.google/auth-success?app=antigravity";

const WINCRED_UNIFIED_TARGET = "gemini:antigravity-unified";
const WINCRED_UNIFIED_USER = "antigravity-unified";
const WINCRED_LEGACY_TARGET = "gemini:antigravity";
const WINCRED_LEGACY_USER = "antigravity";

function buildUnifiedWinCredPayload(tokenObj) {
  if (!tokenObj || typeof tokenObj !== "object") return tokenObj;
  return { ...tokenObj, unified: true };
}

const WINCRED_CSHARP = `
using System;
using System.Runtime.InteropServices;
using System.Text;

public class WinCred {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredRead(string target, uint type, int reservedFlag, out IntPtr credentialPtr);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredFree", SetLastError = true)]
    public static extern bool CredFree([In] IntPtr cred);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("ntdll.dll")]
    public static extern int NtSuspendProcess(IntPtr processHandle);

    [DllImport("ntdll.dll")]
    public static extern int NtResumeProcess(IntPtr processHandle);

    public static string Read(string target) {
        IntPtr credPtr;
        if (!CredRead(target, 1, 0, out credPtr)) return null;
        try {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(credPtr, typeof(CREDENTIAL));
            if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return "";
            byte[] bytes = new byte[cred.CredentialBlobSize];
            Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
            return Encoding.UTF8.GetString(bytes);
        } finally {
            CredFree(credPtr);
        }
    }

    public static bool Write(string target, string user, string secret) {
        byte[] bytes = Encoding.UTF8.GetBytes(secret);
        CREDENTIAL cred = new CREDENTIAL();
        cred.Flags = 0;
        cred.Type = 1;
        cred.TargetName = target;
        cred.UserName = user;
        cred.CredentialBlobSize = (uint)bytes.Length;
        cred.CredentialBlob = Marshal.AllocHGlobal(bytes.Length);
        cred.Persist = 2;
        try {
            Marshal.Copy(bytes, 0, cred.CredentialBlob, bytes.Length);
            return CredWrite(ref cred, 0);
        } finally {
            Marshal.FreeHGlobal(cred.CredentialBlob);
        }
    }

    public static bool WriteIsolated(string target, string user, string tempSecret, string restoreSecret, int[] suspendPids, int holdMs, string logPath) {
        IntPtr[] handles = new IntPtr[suspendPids != null ? suspendPids.Length : 0];
        try {
            for (int i = 0; i < handles.Length; i++) {
                if (suspendPids[i] > 0) {
                    IntPtr h = OpenProcess(0x0800, false, suspendPids[i]);
                    if (h != IntPtr.Zero) {
                        NtSuspendProcess(h);
                        handles[i] = h;
                    }
                }
            }
            long startLen = -1;
            if (!string.IsNullOrEmpty(logPath) && System.IO.File.Exists(logPath)) {
                try { startLen = new System.IO.FileInfo(logPath).Length; } catch { startLen = -1; }
            }
            if (!Write(target, user, tempSecret)) return false;
            int maxWait = holdMs > 0 ? holdMs : 5800;
            if (startLen >= 0) {
                int waited = 0;
                bool seenWif = false;
                int afterWifMs = 0;
                while (waited < maxWait) {
                    System.Threading.Thread.Sleep(100);
                    waited += 100;
                    try {
                        System.IO.FileInfo fi = new System.IO.FileInfo(logPath);
                        if (fi.Exists && fi.Length > startLen) {
                            using (System.IO.FileStream fs = new System.IO.FileStream(logPath, System.IO.FileMode.Open, System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite | System.IO.FileShare.Delete)) {
                                fs.Seek(startLen, System.IO.SeekOrigin.Begin);
                                int toRead = (int)Math.Min(65536, fi.Length - startLen);
                                byte[] buf = new byte[toRead];
                                int n = fs.Read(buf, 0, toRead);
                                string tail = Encoding.UTF8.GetString(buf, 0, n);
                                if (tail.IndexOf("SetWIFProvider called with wifProvider", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                    tail.IndexOf("SetProjectID called with projectID", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                    tail.IndexOf("Auth succeeded, refreshing features", StringComparison.OrdinalIgnoreCase) >= 0) {
                                    seenWif = true;
                                }
                                if (seenWif) {
                                    if (tail.IndexOf("State refresh took", StringComparison.OrdinalIgnoreCase) >= 0 || afterWifMs >= 400) {
                                        break;
                                    }
                                    afterWifMs += 100;
                                }
                            }
                        }
                    } catch {}
                }
            } else if (maxWait > 0) {
                System.Threading.Thread.Sleep(maxWait);
            }
            return true;
        } finally {
            if (!string.IsNullOrEmpty(restoreSecret)) {
                try { Write(target, user, restoreSecret); } catch {}
            }
            for (int i = 0; i < handles.Length; i++) {
                if (handles[i] != IntPtr.Zero) {
                    try { NtResumeProcess(handles[i]); } catch {}
                    try { CloseHandle(handles[i]); } catch {}
                }
            }
        }
    }

    public static bool WriteIsolatedDual(string tempUnifiedSecret, string tempLegacySecret, string restoreUnifiedSecret, string restoreLegacySecret, int[] suspendPids, int holdMs, string logPath) {
        IntPtr[] handles = new IntPtr[suspendPids != null ? suspendPids.Length : 0];
        try {
            for (int i = 0; i < handles.Length; i++) {
                if (suspendPids[i] > 0) {
                    IntPtr h = OpenProcess(0x0800, false, suspendPids[i]);
                    if (h != IntPtr.Zero) {
                        NtSuspendProcess(h);
                        handles[i] = h;
                    }
                }
            }
            long startLen = -1;
            if (!string.IsNullOrEmpty(logPath) && System.IO.File.Exists(logPath)) {
                try { startLen = new System.IO.FileInfo(logPath).Length; } catch { startLen = -1; }
            }
            bool okUnified = Write("gemini:antigravity-unified", "antigravity-unified", tempUnifiedSecret);
            bool okLegacy = Write("gemini:antigravity", "antigravity", tempLegacySecret);
            if (!okUnified && !okLegacy) return false;
            int maxWait = holdMs > 0 ? holdMs : 5800;
            if (startLen >= 0) {
                int waited = 0;
                bool seenWif = false;
                int afterWifMs = 0;
                while (waited < maxWait) {
                    System.Threading.Thread.Sleep(100);
                    waited += 100;
                    try {
                        System.IO.FileInfo fi = new System.IO.FileInfo(logPath);
                        if (fi.Exists && fi.Length > startLen) {
                            using (System.IO.FileStream fs = new System.IO.FileStream(logPath, System.IO.FileMode.Open, System.IO.FileAccess.Read, System.IO.FileShare.ReadWrite | System.IO.FileShare.Delete)) {
                                fs.Seek(startLen, System.IO.SeekOrigin.Begin);
                                int toRead = (int)Math.Min(65536, fi.Length - startLen);
                                byte[] buf = new byte[toRead];
                                int n = fs.Read(buf, 0, toRead);
                                string tail = Encoding.UTF8.GetString(buf, 0, n);
                                if (tail.IndexOf("SetWIFProvider called with wifProvider", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                    tail.IndexOf("SetProjectID called with projectID", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                    tail.IndexOf("Auth succeeded, refreshing features", StringComparison.OrdinalIgnoreCase) >= 0) {
                                    seenWif = true;
                                }
                                if (seenWif) {
                                    if (tail.IndexOf("State refresh took", StringComparison.OrdinalIgnoreCase) >= 0 || afterWifMs >= 400) {
                                        break;
                                    }
                                    afterWifMs += 100;
                                }
                            }
                        }
                    } catch {}
                }
            } else if (maxWait > 0) {
                System.Threading.Thread.Sleep(maxWait);
            }
            return true;
        } finally {
            if (!string.IsNullOrEmpty(restoreUnifiedSecret)) {
                try { Write("gemini:antigravity-unified", "antigravity-unified", restoreUnifiedSecret); } catch {}
            }
            if (!string.IsNullOrEmpty(restoreLegacySecret)) {
                try { Write("gemini:antigravity", "antigravity", restoreLegacySecret); } catch {}
            }
            for (int i = 0; i < handles.Length; i++) {
                if (handles[i] != IntPtr.Zero) {
                    try { NtResumeProcess(handles[i]); } catch {}
                    try { CloseHandle(handles[i]); } catch {}
                }
            }
        }
    }
}
`;

let cachedWinCred = null;
let cachedWinCredAt = 0;

export function invalidateWinCredCache() {
  cachedWinCred = null;
  cachedWinCredAt = 0;
}

export function readWinCredToken(force = false) {
  if (!force && cachedWinCred && Date.now() - cachedWinCredAt < 300000) {
    return cachedWinCred;
  }
  try {
    const ps = `
      Add-Type -TypeDefinition @'
${WINCRED_CSHARP}
'@
      $uVal = [WinCred]::Read('${WINCRED_UNIFIED_TARGET}')
      $lVal = [WinCred]::Read('${WINCRED_LEGACY_TARGET}')
      $outVal = $null
      if (-not [string]::IsNullOrWhiteSpace($uVal) -and $uVal.TrimStart().StartsWith('{')) {
        $outVal = $uVal
      } elseif (-not [string]::IsNullOrWhiteSpace($lVal)) {
        $outVal = $lVal
      }
      if ($null -ne $outVal) { [Console]::Out.Write($outVal) }
    `;
    const out = execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true
    });
    if (out && out.trim()) {
      cachedWinCred = JSON.parse(out.trim());
      cachedWinCredAt = Date.now();
      return cachedWinCred;
    }
  } catch {}
  return null;
}

export function writeWinCredToken(storedTokenObj) {
  const legacyStr = JSON.stringify(storedTokenObj);
  const unifiedStr = JSON.stringify(buildUnifiedWinCredPayload(storedTokenObj));
  const legacyB64 = Buffer.from(legacyStr, "utf8").toString("base64");
  const unifiedB64 = Buffer.from(unifiedStr, "utf8").toString("base64");
  const ps = `
    Add-Type -TypeDefinition @'
${WINCRED_CSHARP}
'@
    $uJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${unifiedB64}'))
    $lJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${legacyB64}'))
    $okU = [WinCred]::Write('${WINCRED_UNIFIED_TARGET}', '${WINCRED_UNIFIED_USER}', $uJson)
    $okL = [WinCred]::Write('${WINCRED_LEGACY_TARGET}', '${WINCRED_LEGACY_USER}', $lJson)
    if (-not $okU -and -not $okL) { throw "CredWrite failed" }
  `;
  execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
    encoding: "utf8",
    timeout: 6000,
    windowsHide: true
  });
  cachedWinCred = buildUnifiedWinCredPayload(storedTokenObj);
  cachedWinCredAt = Date.now();
  try {
    if (fs.existsSync(JETSKI_TOKEN_FILE)) {
      fs.writeFileSync(JETSKI_TOKEN_FILE, legacyStr, { encoding: "utf8", mode: 0o600 });
    }
  } catch {}
}

export function writeWinCredIsolatedForProcess(
  tempTokenObj,
  restoreTokenObj,
  suspendPids = [],
  holdMs = 5800,
  watchLogFile = ""
) {
  const cleanPids = (Array.isArray(suspendPids) ? suspendPids : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
  const hasRestore = cleanPids.length > 0 && Boolean(restoreTokenObj);
  const alignedRestore = hasRestore
    ? {
        ...restoreTokenObj,
        writer_id: tempTokenObj.writer_id
      }
    : null;
  if (!hasRestore && !watchLogFile) {
    writeWinCredToken(tempTokenObj);
    return false;
  }
  const tempLegacyStr = JSON.stringify(tempTokenObj);
  const tempUnifiedStr = JSON.stringify(buildUnifiedWinCredPayload(tempTokenObj));
  const restoreLegacyStr = alignedRestore ? JSON.stringify(alignedRestore) : "";
  const restoreUnifiedStr = alignedRestore ? JSON.stringify(buildUnifiedWinCredPayload(alignedRestore)) : "";
  const tempLegacyB64 = Buffer.from(tempLegacyStr, "utf8").toString("base64");
  const tempUnifiedB64 = Buffer.from(tempUnifiedStr, "utf8").toString("base64");
  const restoreLegacyB64 = Buffer.from(restoreLegacyStr, "utf8").toString("base64");
  const restoreUnifiedB64 = Buffer.from(restoreUnifiedStr, "utf8").toString("base64");
  const logB64 = Buffer.from(String(watchLogFile || ""), "utf8").toString("base64");
  const pidListExpr = cleanPids.length > 0 ? `@(${cleanPids.join(",")})` : "@()";
  const maxWaitMs = Number(holdMs) || 5800;
  const ps = `
    Add-Type -TypeDefinition @'
${WINCRED_CSHARP}
'@
    $tuJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${tempUnifiedB64}'))
    $tlJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${tempLegacyB64}'))
    $ruJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${restoreUnifiedB64}'))
    $rlJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${restoreLegacyB64}'))
    $logPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${logB64}'))
    [int[]]$pids = ${pidListExpr}
    $ok = [WinCred]::WriteIsolatedDual($tuJson, $tlJson, $ruJson, $rlJson, $pids, ${maxWaitMs}, $logPath)
    if (-not $ok) { throw "WriteIsolatedDual failed" }
  `;
  execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], {
    encoding: "utf8",
    timeout: Math.max(12000, maxWaitMs + 5000),
    windowsHide: true
  });
  const finalCred = alignedRestore || tempTokenObj;
  const finalStr = alignedRestore ? restoreLegacyStr : tempLegacyStr;
  cachedWinCred = buildUnifiedWinCredPayload(finalCred);
  cachedWinCredAt = Date.now();
  try {
    if (fs.existsSync(JETSKI_TOKEN_FILE)) {
      fs.writeFileSync(JETSKI_TOKEN_FILE, finalStr, { encoding: "utf8", mode: 0o600 });
    }
  } catch {}
  return true;
}

export function writeInstanceTokenFile(userDataDir, storedTokenObj) {
  if (!userDataDir || !storedTokenObj) return false;
  try {
    ensureInstanceIsolatedHome(userDataDir);
    const tokenFile = getInstanceTokenFilePath(userDataDir);
    if (!tokenFile) return false;
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, JSON.stringify(storedTokenObj), { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function readInstanceToken(ctx = null, force = false) {
  const activeCtx = ctx || resolveCurrentInstanceContext();
  if (activeCtx?.isIsolatedInstance) {
    if (activeCtx?.userDataDir) {
      try {
        const tokenFile = getInstanceTokenFilePath(activeCtx.userDataDir);
        if (tokenFile && fs.existsSync(tokenFile)) {
          const raw = fs.readFileSync(tokenFile, "utf8").trim();
          if (raw) {
            return JSON.parse(raw);
          }
        }
      } catch {}
    }
    return null;
  }
  return readWinCredToken(force);
}

export function readInstanceGcpRegionFromConfig(ctx = null) {
  const activeCtx = ctx || resolveCurrentInstanceContext();
  const targetHome =
    activeCtx?.isIsolatedInstance && activeCtx?.userDataDir
      ? ensureInstanceIsolatedHome(activeCtx.userDataDir)
      : HOME_DIR;
  const geminiCfgPath = path.join(targetHome, ".gemini", "config", "config.json");
  try {
    if (!fs.existsSync(geminiCfgPath)) return { gcpRegion: "", mtimeMs: 0 };
    const stat = fs.statSync(geminiCfgPath);
    const parsed = JSON.parse(fs.readFileSync(geminiCfgPath, "utf8"));
    let raw = String(parsed?.userSettings?.gcpRegion || "").trim().toLowerCase();
    if (raw === "europe") raw = "eu";
    if (!["global", "us", "eu"].includes(raw)) raw = "";
    return { gcpRegion: raw, mtimeMs: Number(stat.mtimeMs || 0) };
  } catch {
    return { gcpRegion: "", mtimeMs: 0 };
  }
}

export async function awaitLsLogTokenApplied(logFilePath, startOffset = -1, maxWaitMs = 5600) {
  if (!logFilePath || startOffset < 0) {
    await new Promise((r) => setTimeout(r, 800));
    return false;
  }
  const startWait = Date.now();
  let seenSwitch = false;
  let afterSwitchMs = 0;
  while (Date.now() - startWait < maxWaitMs) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      if (fs.existsSync(logFilePath)) {
        const st = fs.statSync(logFilePath);
        if (st.size > startOffset) {
          const fd = fs.openSync(logFilePath, "r");
          let tail = "";
          try {
            const len = Math.min(65536, st.size - startOffset);
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, startOffset);
            tail = buf.toString("utf8");
          } finally {
            fs.closeSync(fd);
          }
          if (
            /SetProjectID called with projectID/i.test(tail) ||
            /SetWIFProvider called with wifProvider/i.test(tail) ||
            /Auth succeeded, refreshing features/i.test(tail)
          ) {
            seenSwitch = true;
          }
          if (seenSwitch) {
            if (/State refresh took/i.test(tail) || afterSwitchMs >= 300) {
              return true;
            }
            afterSwitchMs += 100;
          }
        }
      }
    } catch {}
  }
  return seenSwitch;
}

export async function writeInstanceCredentialAndAwaitSync(
  tokenObj,
  ctx = null,
  otherRestoreCred = null,
  otherLsPids = [],
  maxWaitMs = 5600
) {
  const activeCtx = ctx || resolveCurrentInstanceContext();
  const logFile = activeCtx?.lsLogFile || LS_LOG_FILE;
  let startOffset = -1;
  try {
    if (logFile && fs.existsSync(logFile)) {
      startOffset = fs.statSync(logFile).size;
    }
  } catch {}

  if (activeCtx?.isIsolatedInstance && activeCtx?.userDataDir) {
    writeInstanceTokenFile(activeCtx.userDataDir, tokenObj);
    const usesFileStorage = Boolean(
      activeCtx.descriptor?.isolatedTokenStorage === "file" ||
      process.env.SSH_TTY === "1"
    );
    if (usesFileStorage) {
      await awaitLsLogTokenApplied(logFile, startOffset, maxWaitMs);
      return true;
    }
  }

  const cleanPids = (Array.isArray(otherLsPids) ? otherLsPids : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (!activeCtx?.isIsolatedInstance && (!otherRestoreCred || cleanPids.length === 0)) {
    writeWinCredToken(tokenObj);
    await awaitLsLogTokenApplied(logFile, startOffset, maxWaitMs);
    return true;
  }

  return writeWinCredIsolatedForProcess(
    tokenObj,
    otherRestoreCred,
    cleanPids,
    maxWaitMs,
    logFile
  );
}

export function normalizeIsoExpiry(rawExpiry) {
  if (!rawExpiry) {
    return new Date(Date.now() + 3500 * 1000).toISOString();
  }
  const str = String(rawExpiry).trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(str)) {
    return str;
  }
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime()) && parsed.getTime() > 0) {
    return parsed.toISOString();
  }
  return new Date(Date.now() + 3500 * 1000).toISOString();
}

export function buildCleanChannelToken(
  baseToken,
  targetProject = "",
  targetLocation = "",
  forceNewWriterId = false,
  gcpBillingMode = "agent_platform"
) {
  if (!baseToken || typeof baseToken !== "object") return null;
  const cleanPid = String(targetProject || "").trim();
  const cleanLoc = String(targetLocation || "").trim();
  const next = { ...baseToken };
  delete next.id_token;
  if (next.token && typeof next.token === "object") {
    const cleanRt = String(next.token.refresh_token || "").trim();
    const cleanRefreshedForRt = String(next.token.refreshedForRt || "").trim();
    next.token = {
      access_token: String(next.token.access_token || "").trim(),
      token_type: String(next.token.token_type || "Bearer").trim(),
      refresh_token: cleanRt,
      ...(cleanRefreshedForRt && cleanRefreshedForRt === cleanRt ? { refreshedForRt: cleanRefreshedForRt } : {}),
      expiry: normalizeIsoExpiry(next.token.expiry),
      expires_in: Number(next.token.expires_in || 3599)
    };
  }
  if (forceNewWriterId || !next.writer_id) {
    next.writer_id = crypto.randomUUID();
  }
  if (cleanPid) {
    next.auth_method = "gcp";
    next.project_id = cleanPid;
    next.region = cleanLoc || "global";
    if (gcpBillingMode === "gemini_enterprise") {
      next.user_tier =
        next.user_tier && next.user_tier !== "agy-business-paygo-tier"
          ? next.user_tier
          : "enterprise";
      next.tier_display_name = "Gemini Enterprise";
    } else {
      delete next.user_tier;
      delete next.userTier;
      delete next.tier_display_name;
      delete next.tierDisplayName;
    }
  } else {
    next.auth_method = "consumer";
    delete next.project_id;
    delete next.region;
    delete next.user_tier;
    delete next.userTier;
    delete next.tier_display_name;
    delete next.tierDisplayName;
  }
  return next;
}

async function refreshOAuthAccessTokenWithClient(refreshToken, clientId, clientSecret) {
  if (!refreshToken) throw new Error("Missing refresh_token");
  const proxyCtx = await createProxiedHttpsAgent("oauth2.googleapis.com", 443, { timeoutMs: 3500 });
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token"
    });
    const body = Buffer.from(params.toString(), "utf8");
    let settled = false;
    let hardTimer = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      proxyCtx.cleanup();
      if (err) reject(err);
      else resolve(val);
    };
    const req = https.request(
      {
        hostname: "oauth2.googleapis.com",
        port: 443,
        path: "/token",
        method: "POST",
        ...(proxyCtx.agent ? { agent: proxyCtx.agent } : { family: 4 }),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": body.length
        },
        timeout: 6000
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) {
            const err = new Error(`Refresh token HTTP ${res.statusCode}: ${text.slice(0, 180)}`);
            if (
              res.statusCode === 400 ||
              res.statusCode === 401
            ) {
              if (/invalid_grant|expired\s+or\s+revoked|token_expired|invalid_rapt/i.test(text)) {
                err.isAuthExpired = true;
              }
            }
            return finish(err);
          }
          try {
            finish(null, JSON.parse(text));
          } catch (e) {
            finish(e);
          }
        });
      }
    );
    hardTimer = setTimeout(() => {
      req.destroy();
      finish(new Error("Refresh token timeout"));
    }, 6000);
    req.on("error", (err) => finish(err));
    req.on("timeout", () => {
      req.destroy();
      finish(new Error("Refresh token timeout"));
    });
    req.write(body);
    req.end();
  });
}

export async function refreshOAuthAccessToken(refreshToken, preferChannelType = "") {
  if (!refreshToken) throw new Error("Missing refresh_token");
  let lastErr = null;
  let clients = loadOAuthClients();
  if (clients.length === 0) {
    getDynamicOAuthClientsSync(true);
    clients = loadOAuthClients();
  }
  if (clients.length === 0) {
    throw new Error("No OAuth client found in local Antigravity binary");
  }
  const loginClients = clients.filter((c) => c && c.clientId && !/^1098991175725-/i.test(c.clientId));
  const pool = loginClients.length > 0 ? loginClients : clients;
  const ordered = [];
  const pushUnique = (c) => {
    if (!c || !c.clientId || !c.clientSecret) return;
    if (!ordered.some((x) => x.clientId === c.clientId)) ordered.push(c);
  };
  if (preferChannelType === "gcp" || preferChannelType === "personal") {
    pushUnique(getOAuthClientForChannel(preferChannelType));
  }
  for (const c of pool) pushUnique(c);
  for (const c of ordered) {
    try {
      return await refreshOAuthAccessTokenWithClient(refreshToken, c.clientId, c.clientSecret);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("Refresh token failed across all OAuth clients");
}
