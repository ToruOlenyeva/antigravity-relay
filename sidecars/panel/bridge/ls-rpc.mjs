// Language Server 日志增量解析、客户端版本提取、进程勘测与 Connect-RPC 通信模块

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  APP_DATA_DIR,
  INSTANCES_ROOT_DIR,
  LS_LOG_FILE,
  readRelayConfig,
  writeRelayConfig,
  resolveCurrentInstanceContext,
  readInstanceDescriptor,
  getInstanceMeta
} from "../store.mjs";

let cachedLsInfo = null;
let cachedLsInfoAt = 0;
let cachedLsInstanceId = "";
let cachedClientVersion = "";
let cachedClientCl = "";
let cachedClientVersionAt = 0;

const lsLogParseCache = new Map();

export function parseLsLogInfo(customLogFile = "") {
  const ctx = resolveCurrentInstanceContext();
  const targetLogFile = customLogFile || ctx.lsLogFile || LS_LOG_FILE;
  let pid = 0;
  let httpPort = 0;
  let httpsPort = 0;
  let lastProjectId = "";
  let lastLocation = "";
  let lastUserTier = "";
  let enableBusinessLogin = null;
  let lsVersion = "";
  let lsCl = "";
  try {
    if (targetLogFile && fs.existsSync(targetLogFile)) {
      const st = fs.statSync(targetLogFile);
      const cached = lsLogParseCache.get(targetLogFile);
      if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
        ({ pid, httpPort, httpsPort, lastProjectId, lastLocation, lastUserTier, enableBusinessLogin, lsVersion, lsCl } = cached.result);
      } else if (cached && st.size > cached.size && cached.lastNewlineOffset > 0 && cached.lastNewlineOffset <= st.size) {
        const readLen = st.size - cached.lastNewlineOffset;
        const buf = Buffer.allocUnsafe(readLen);
        const fd = fs.openSync(targetLogFile, "r");
        try {
          fs.readSync(fd, buf, 0, readLen, cached.lastNewlineOffset);
        } finally {
          fs.closeSync(fd);
        }
        const lastNl = buf.lastIndexOf(0x0a);
        const nextOffset = lastNl >= 0 ? cached.lastNewlineOffset + lastNl + 1 : cached.lastNewlineOffset;
        const deltaText = buf.toString("utf8");
        ({ pid, httpPort, httpsPort, lastProjectId, lastLocation, lastUserTier, enableBusinessLogin, lsVersion, lsCl } = cached.result);

        const pidMatches = [...deltaText.matchAll(/Starting language server process with pid (\d+)/gi)];
        let activeSegment = deltaText;
        if (pidMatches.length > 0) {
          const lastPidMatch = pidMatches[pidMatches.length - 1];
          pid = Number(lastPidMatch[1]);
          httpPort = 0;
          httpsPort = 0;
          lastProjectId = "";
          lastLocation = "";
          lastUserTier = "";
          enableBusinessLogin = null;
          lsCl = "";
          if (typeof lastPidMatch.index === "number") {
            activeSegment = deltaText.slice(lastPidMatch.index);
          }
        }
        const verMatches = [...activeSegment.matchAll(/Language server version:\s*([0-9]+\.[0-9]+\.[0-9]+[^\s\r\n]*)/gi)];
        if (verMatches.length > 0) {
          lsVersion = (verMatches[verMatches.length - 1][1] || "").trim();
        } else if (pidMatches.length > 0) {
          const allDeltaVer = [...deltaText.matchAll(/Language server version:\s*([0-9]+\.[0-9]+\.[0-9]+[^\s\r\n]*)/gi)];
          if (allDeltaVer.length > 0) {
            lsVersion = (allDeltaVer[allDeltaVer.length - 1][1] || "").trim();
          }
        }
        const clMatches = [...activeSegment.matchAll(/\bcl=(\d{7,15})\b/gi)];
        if (clMatches.length > 0) {
          lsCl = (clMatches[clMatches.length - 1][1] || "").trim();
        }
        const httpsMatches = [...activeSegment.matchAll(/listening on \w+ port at (\d+) for HTTPS/gi)];
        if (httpsMatches.length > 0) {
          httpsPort = Number(httpsMatches[httpsMatches.length - 1][1]);
        }
        const httpMatches = [...activeSegment.matchAll(/listening on \w+ port at (\d+) for HTTP\b/gi)];
        if (httpMatches.length > 0) {
          httpPort = Number(httpMatches[httpMatches.length - 1][1]);
        }

        let authScopeSegment = activeSegment;
        const resetBoundaries = [
          ...activeSegment.matchAll(/(?:ClearAuthToken|SignOut|Logout|SetEnableBusinessLogin called with enable:\s*false)/gi)
        ];
        if (resetBoundaries.length > 0) {
          const lastReset = resetBoundaries[resetBoundaries.length - 1];
          lastProjectId = "";
          lastLocation = "";
          lastUserTier = "";
          enableBusinessLogin = null;
          if (typeof lastReset.index === "number") {
            authScopeSegment = activeSegment.slice(lastReset.index);
          }
        }

        const bizMatches = [...authScopeSegment.matchAll(/SetEnableBusinessLogin called with enable:\s*(true|false)/gi)];
        if (bizMatches.length > 0) {
          enableBusinessLogin = bizMatches[bizMatches.length - 1][1].toLowerCase() === "true";
        }
        const projMatches = [...authScopeSegment.matchAll(/SetProjectID called with projectID:\s*"([^"]*)"/gi)];
        if (projMatches.length > 0) {
          lastProjectId = (projMatches[projMatches.length - 1][1] || "").trim();
        }
        if (enableBusinessLogin === false) {
          lastProjectId = "";
        }
        const locMatches = [...authScopeSegment.matchAll(/SetLocation called with location:\s*"([^"]*)"/gi)];
        if (locMatches.length > 0) {
          lastLocation = (locMatches[locMatches.length - 1][1] || "").trim();
        }
        const tierMatches = [...authScopeSegment.matchAll(/SetUserTier called with userTier:\s*"([^"]*)"/gi)];
        if (tierMatches.length > 0) {
          lastUserTier = (tierMatches[tierMatches.length - 1][1] || "").trim();
        }

        lsLogParseCache.set(targetLogFile, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastNewlineOffset: nextOffset,
          result: { pid, httpPort, httpsPort, lastProjectId, lastLocation, lastUserTier, enableBusinessLogin, lsVersion, lsCl }
        });
      } else {
        const buf = fs.readFileSync(targetLogFile);
        const logText = buf.toString("utf8");
        const pidMatches = [...logText.matchAll(/Starting language server process with pid (\d+)/gi)];
        let activeSegment = logText;
        if (pidMatches.length > 0) {
          const lastPidMatch = pidMatches[pidMatches.length - 1];
          pid = Number(lastPidMatch[1]);
          if (typeof lastPidMatch.index === "number") {
            activeSegment = logText.slice(lastPidMatch.index);
          }
        }
        const verMatches = [...activeSegment.matchAll(/Language server version:\s*([0-9]+\.[0-9]+\.[0-9]+[^\s\r\n]*)/gi)];
        if (verMatches.length > 0) {
          lsVersion = (verMatches[verMatches.length - 1][1] || "").trim();
        } else {
          const allVerMatches = [...logText.matchAll(/Language server version:\s*([0-9]+\.[0-9]+\.[0-9]+[^\s\r\n]*)/gi)];
          if (allVerMatches.length > 0) {
            lsVersion = (allVerMatches[allVerMatches.length - 1][1] || "").trim();
          }
        }
        const clMatches = [...activeSegment.matchAll(/\bcl=(\d{7,15})\b/gi)];
        if (clMatches.length > 0) {
          lsCl = (clMatches[clMatches.length - 1][1] || "").trim();
        }
        const httpsMatches = [...activeSegment.matchAll(/listening on \w+ port at (\d+) for HTTPS/gi)];
        if (httpsMatches.length > 0) {
          httpsPort = Number(httpsMatches[httpsMatches.length - 1][1]);
        }
        const httpMatches = [...activeSegment.matchAll(/listening on \w+ port at (\d+) for HTTP\b/gi)];
        if (httpMatches.length > 0) {
          httpPort = Number(httpMatches[httpMatches.length - 1][1]);
        }

        // 按最新一次退出登录/清除凭据或关闭企业登录边界切片，杜绝同一进程内旧账号的 SetProjectID 跨账号残留
        let authScopeSegment = activeSegment;
        const resetBoundaries = [
          ...activeSegment.matchAll(/(?:ClearAuthToken|SignOut|Logout|SetEnableBusinessLogin called with enable:\s*false)/gi)
        ];
        if (resetBoundaries.length > 0) {
          const lastReset = resetBoundaries[resetBoundaries.length - 1];
          if (typeof lastReset.index === "number") {
            authScopeSegment = activeSegment.slice(lastReset.index);
          }
        }

        const bizMatches = [...authScopeSegment.matchAll(/SetEnableBusinessLogin called with enable:\s*(true|false)/gi)];
        if (bizMatches.length > 0) {
          enableBusinessLogin = bizMatches[bizMatches.length - 1][1].toLowerCase() === "true";
        }
        const projMatches = [...authScopeSegment.matchAll(/SetProjectID called with projectID:\s*"([^"]*)"/gi)];
        if (projMatches.length > 0) {
          lastProjectId = (projMatches[projMatches.length - 1][1] || "").trim();
        }
        if (enableBusinessLogin === false) {
          lastProjectId = "";
        }
        const locMatches = [...authScopeSegment.matchAll(/SetLocation called with location:\s*"([^"]*)"/gi)];
        if (locMatches.length > 0) {
          lastLocation = (locMatches[locMatches.length - 1][1] || "").trim();
        }
        const tierMatches = [...authScopeSegment.matchAll(/SetUserTier called with userTier:\s*"([^"]*)"/gi)];
        if (tierMatches.length > 0) {
          lastUserTier = (tierMatches[tierMatches.length - 1][1] || "").trim();
        }

        const lastNl = buf.lastIndexOf(0x0a);
        lsLogParseCache.set(targetLogFile, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastNewlineOffset: lastNl >= 0 ? lastNl + 1 : 0,
          result: { pid, httpPort, httpsPort, lastProjectId, lastLocation, lastUserTier, enableBusinessLogin, lsVersion, lsCl }
        });
      }
    } else if (targetLogFile) {
      lsLogParseCache.delete(targetLogFile);
    }
  } catch {}
  if (lsVersion) {
    const versionChanged = lsVersion !== cachedClientVersion || (lsCl && lsCl !== cachedClientCl);
    cachedClientVersion = lsVersion;
    if (lsCl) cachedClientCl = lsCl;
    cachedClientVersionAt = Date.now();
    if (versionChanged) {
      try {
        const cfg = readRelayConfig();
        if (cfg?.__meta__ && cfg.__meta__.lastDetectedClientVersion !== lsVersion) {
          cfg.__meta__.lastDetectedClientVersion = lsVersion;
          if (lsCl) cfg.__meta__.lastDetectedClientCl = lsCl;
          writeRelayConfig(cfg);
        }
      } catch {}
    }
  }
  return {
    pid,
    httpPort,
    httpsPort,
    lastProjectId,
    lastLocation,
    lastUserTier,
    enableBusinessLogin,
    lsVersion,
    lsCl,
    instanceId: ctx.instanceId,
    isIsolatedInstance: ctx.isIsolatedInstance,
    logFile: targetLogFile
  };
}

export function getDetectedClientVersion(customLogFile = "") {
  if (!customLogFile && cachedClientVersion && Date.now() - cachedClientVersionAt < 60000) {
    return cachedClientVersion;
  }
  const info = parseLsLogInfo(customLogFile);
  if (info.lsVersion) {
    return info.lsVersion;
  }
  if (customLogFile && LS_LOG_FILE && customLogFile !== LS_LOG_FILE) {
    const mainInfo = parseLsLogInfo(LS_LOG_FILE);
    if (mainInfo.lsVersion) {
      return mainInfo.lsVersion;
    }
  }
  try {
    const cfg = readRelayConfig();
    const savedVer = String(cfg?.__meta__?.lastDetectedClientVersion || "").trim();
    if (savedVer) {
      cachedClientVersion = savedVer;
      cachedClientVersionAt = Date.now();
      return savedVer;
    }
  } catch {}
  return cachedClientVersion || "2.30.0";
}

export function getCloudCodeUserAgent(customVersion = "") {
  const ver = String(customVersion || getDetectedClientVersion() || "2.30.0").trim();
  const cl = cachedClientCl || "1009437749";
  return `antigravity/hub/${ver} (aidev_client; os_type=windows; arch=amd64; cl=${cl})`;
}

export function buildLoadCodeAssistMetadata(duetProject = "", customVersion = "") {
  const ver = String(customVersion || getDetectedClientVersion() || "2.30.0").trim();
  const meta = {
    ideType: "JETSKI",
    pluginType: "GEMINI",
    ideVersion: ver,
    platform: "WINDOWS_AMD64"
  };
  const cleanPid = String(duetProject || "").trim();
  if (cleanPid) {
    meta.duetProject = cleanPid;
  }
  return meta;
}

let cachedLsProcList = null;
let cachedLsProcListAt = 0;

export function listRunningLanguageServerProcesses(force = false) {
  if (!force && cachedLsProcList && Date.now() - cachedLsProcListAt < 20000) {
    return cachedLsProcList;
  }
  try {
    const psScript = `Get-CimInstance Win32_Process -Filter "Name LIKE 'language_server%'" | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress`;
    const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true
    }).trim();
    if (!raw) {
      cachedLsProcList = [];
      cachedLsProcListAt = Date.now();
      return [];
    }
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    cachedLsProcList = list
      .filter(Boolean)
      .map((proc) => {
        const cmd = String(proc?.CommandLine || "");
        const csrfMatch = /--csrf_token[=\s]+([0-9a-fA-F-]+)/.exec(cmd);
        return {
          pid: Number(proc?.ProcessId || 0),
          ppid: Number(proc?.ParentProcessId || 0),
          csrf: csrfMatch ? csrfMatch[1] : "",
          commandLine: cmd
        };
      })
      .filter((p) => p.pid > 0);
    cachedLsProcListAt = Date.now();
    return cachedLsProcList;
  } catch {
    return cachedLsProcList || [];
  }
}

export function inspectActiveFieldInstances(cfg = null, currentCtx = null) {
  const config = cfg || readRelayConfig();
  const ctx = currentCtx || resolveCurrentInstanceContext();
  const runningProcs = listRunningLanguageServerProcesses();
  const runningPidSet = new Set(runningProcs.map((p) => p.pid));

  const candidates = [
    {
      instanceId: "main",
      isIsolatedInstance: false,
      userDataDir: path.join(APP_DATA_DIR, "Antigravity"),
      lsLogFile: LS_LOG_FILE
    }
  ];

  const seenIds = new Set(["main"]);
  try {
    if (fs.existsSync(INSTANCES_ROOT_DIR)) {
      for (const dirName of fs.readdirSync(INSTANCES_ROOT_DIR)) {
        if (seenIds.has(dirName)) continue;
        seenIds.add(dirName);
        const fullDir = path.join(INSTANCES_ROOT_DIR, dirName);
        candidates.push({
          instanceId: dirName,
          isIsolatedInstance: true,
          userDataDir: fullDir,
          lsLogFile: path.join(fullDir, "logs", "language_server.log")
        });
      }
    }
  } catch {}

  for (const instKey of Object.keys(config?.__meta__?.instances || {})) {
    if (seenIds.has(instKey)) continue;
    seenIds.add(instKey);
    const fullDir = path.join(INSTANCES_ROOT_DIR, instKey);
    candidates.push({
      instanceId: instKey,
      isIsolatedInstance: instKey !== "main",
      userDataDir: fullDir,
      lsLogFile: path.join(fullDir, "logs", "language_server.log")
    });
  }

  const rawAlive = [];
  for (const cand of candidates) {
    const logInfo = parseLsLogInfo(cand.lsLogFile);
    const instMeta = config?.__meta__?.instances?.[cand.instanceId] || null;
    const desc = cand.isIsolatedInstance ? readInstanceDescriptor(cand.userDataDir) : null;
    const rawPid = Number(logInfo.pid || instMeta?.lsRpcTarget?.pid || 0);
    const launchedAt = Number(instMeta?.seededLaunchAt || desc?.launchedAt || 0);
    const isRecentlyLaunched = Boolean(cand.isIsolatedInstance && launchedAt > 0 && Date.now() - launchedAt < 18000);
    const isCurrent = cand.instanceId === ctx.instanceId;
    const isPidRunning = rawPid > 0 && runningPidSet.has(rawPid);
    const lsPid = isPidRunning ? rawPid : 0;

    if (!isCurrent && !isPidRunning && !isRecentlyLaunched) {
      continue;
    }

    let logMtimeMs = launchedAt;
    try {
      if (fs.existsSync(cand.lsLogFile)) {
        logMtimeMs = Math.max(logMtimeMs, fs.statSync(cand.lsLogFile).mtimeMs);
      }
    } catch {}

    let activeChannelId = String(
      instMeta?.activeChannelId ||
      desc?.activeChannelId ||
      (!cand.isIsolatedInstance ? config?.__meta__?.activeChannelId : "") ||
      ""
    ).trim();
    const accObj = activeChannelId ? config?.accounts?.[activeChannelId] : null;
    const gcpProjectId = String(
      (accObj ? accObj.gcpProjectId : "") ||
      instMeta?.lastAppliedGcpProject ||
      desc?.gcpProjectId ||
      logInfo.lastProjectId ||
      (!cand.isIsolatedInstance ? config?.__meta__?.lastAppliedGcpProject : "") ||
      ""
    ).trim();
    const email = String(
      accObj?.email ||
      instMeta?.activeEmail ||
      desc?.email ||
      (!cand.isIsolatedInstance ? config?.__meta__?.activeEmail : "") ||
      ""
    ).trim();
    const isGcp = Boolean(gcpProjectId || accObj?.channelType === "gcp" || activeChannelId.includes("#gcp:"));
    const channelType = isGcp ? "gcp" : "personal";
    if (!activeChannelId && email) {
      activeChannelId = isGcp ? `${email}#gcp:${gcpProjectId}` : `${email}#personal`;
    }

    rawAlive.push({
      instanceId: cand.instanceId,
      isIsolatedInstance: cand.isIsolatedInstance,
      isCurrent,
      lsPid,
      logMtimeMs,
      channelType,
      activeChannelId,
      email,
      gcpProjectId
    });
  }

  // 按 lsPid 去重（优先保留当前窗口或日志更新时间最新的实例）
  const dedupedByPid = new Map();
  const activeInstances = [];
  for (const item of rawAlive) {
    if (item.lsPid > 0) {
      const prev = dedupedByPid.get(item.lsPid);
      if (!prev) {
        dedupedByPid.set(item.lsPid, item);
      } else if (item.isCurrent || (!prev.isCurrent && item.logMtimeMs > prev.logMtimeMs)) {
        dedupedByPid.set(item.lsPid, item);
      }
    } else {
      activeInstances.push(item);
    }
  }
  for (const item of dedupedByPid.values()) {
    activeInstances.push(item);
  }

  const currentInst = activeInstances.find((x) => x.isCurrent) || {
    instanceId: ctx.instanceId,
    isIsolatedInstance: ctx.isIsolatedInstance,
    isCurrent: true,
    lsPid: 0,
    channelType: "personal",
    activeChannelId: "",
    email: "",
    gcpProjectId: ""
  };
  const otherInstances = activeInstances.filter((x) => !x.isCurrent);
  const otherPersonalInstance = otherInstances.find((x) => x.channelType === "personal") || null;
  const otherGcpInstance = otherInstances.find((x) => x.channelType === "gcp") || null;
  const personalInstance = activeInstances.find((x) => x.channelType === "personal") || null;
  const gcpInstance = activeInstances.find((x) => x.channelType === "gcp") || null;
  const bothChannelsOpen = Boolean(
    personalInstance &&
    gcpInstance &&
    personalInstance.instanceId !== gcpInstance.instanceId
  );
  const crossChannelLocked = Boolean(
    (currentInst.channelType === "personal" && otherGcpInstance) ||
    (currentInst.channelType === "gcp" && otherPersonalInstance) ||
    bothChannelsOpen
  );
  const multiLaunchLocked = Boolean(bothChannelsOpen || otherInstances.length > 0);

  return {
    currentInstanceId: ctx.instanceId,
    isIsolatedInstance: ctx.isIsolatedInstance,
    currentChannelType: currentInst.channelType,
    activeInstances: activeInstances.map(({ logMtimeMs, ...rest }) => rest),
    otherPersonalInstance: otherPersonalInstance
      ? {
          instanceId: otherPersonalInstance.instanceId,
          activeChannelId: otherPersonalInstance.activeChannelId,
          email: otherPersonalInstance.email
        }
      : null,
    otherGcpInstance: otherGcpInstance
      ? {
          instanceId: otherGcpInstance.instanceId,
          activeChannelId: otherGcpInstance.activeChannelId,
          email: otherGcpInstance.email,
          gcpProjectId: otherGcpInstance.gcpProjectId
        }
      : null,
    bothChannelsOpen,
    crossChannelLocked,
    multiLaunchLocked
  };
}

export function collectOtherInstancePidSet(ctx = null) {
  const activeCtx = ctx || resolveCurrentInstanceContext();
  const pidSet = new Set();
  const currentNormDir = activeCtx?.userDataDir ? path.resolve(activeCtx.userDataDir).toLowerCase() : "";
  try {
    if (fs.existsSync(INSTANCES_ROOT_DIR)) {
      for (const d of fs.readdirSync(INSTANCES_ROOT_DIR, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const instDir = path.join(INSTANCES_ROOT_DIR, d.name);
        if (currentNormDir && path.resolve(instDir).toLowerCase() === currentNormDir) continue;
        const desc = readInstanceDescriptor(instDir);
        if (Number(desc?.lsPid || 0) > 0) pidSet.add(Number(desc.lsPid));
        const p1 = parseLsLogInfo(path.join(instDir, "logs", "language_server.log")).pid;
        if (p1 > 0) pidSet.add(p1);
        const p2 = parseLsLogInfo(path.join(instDir, "logs", "google.antigravity", "language_server.log")).pid;
        if (p2 > 0) pidSet.add(p2);
      }
    }
  } catch {}
  if (activeCtx?.isIsolatedInstance) {
    try {
      const mainInfo = parseLsLogInfo(LS_LOG_FILE);
      if (mainInfo.pid > 0) pidSet.add(mainInfo.pid);
    } catch {}
  }
  return pidSet;
}

export function discoverLanguageServer(force = false) {
  const ctx = resolveCurrentInstanceContext(force);
  if (
    !force &&
    cachedLsInfo &&
    cachedLsInfo.port > 0 &&
    cachedLsInstanceId === ctx.instanceId &&
    Date.now() - cachedLsInfoAt < 4000
  ) {
    return cachedLsInfo;
  }

  const logInfo = parseLsLogInfo(ctx.lsLogFile);
  const envAddr = process.env.ANTIGRAVITY_LS_ADDRESS || "";
  const envCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";

  if (!force && envCsrf && (logInfo.httpPort > 0 || logInfo.httpsPort > 0 || envAddr)) {
    const [hostname, portStr] = envAddr ? envAddr.split(":") : ["127.0.0.1", "0"];
    const envPort = Number(portStr || 0);
    const primaryPort = envPort || logInfo.httpPort || logInfo.httpsPort;
    const primaryProto = !envPort && primaryPort === logInfo.httpsPort && !logInfo.httpPort ? "https" : "http";
    if (primaryPort > 0) {
      cachedLsInfo = {
        pid: logInfo.pid || Number(process.ppid || 0),
        hostname: hostname || "127.0.0.1",
        port: primaryPort,
        protocol: primaryProto,
        altPort: logInfo.httpsPort && logInfo.httpsPort !== primaryPort ? logInfo.httpsPort : (logInfo.httpPort || 0),
        altProtocol: logInfo.httpsPort && logInfo.httpsPort !== primaryPort ? "https" : "http",
        csrf: envCsrf,
        instanceId: ctx.instanceId
      };
      cachedLsInstanceId = ctx.instanceId;
      cachedLsInfoAt = Date.now();
      return cachedLsInfo;
    }
  }

  const otherInstancePidSet = collectOtherInstancePidSet(ctx);
  let cimPid = 0;
  let cimCsrf = "";
  const procList = listRunningLanguageServerProcesses();
  if (procList.length > 0) {
    const filteredProcList = procList.filter((p) => !otherInstancePidSet.has(p.pid));
    let matchedProc = null;
    if (logInfo.pid > 0 && !otherInstancePidSet.has(logInfo.pid)) {
      matchedProc = procList.find((p) => p.pid === logInfo.pid) || null;
    }
    if (!matchedProc && process.ppid > 0 && !otherInstancePidSet.has(Number(process.ppid))) {
      matchedProc = procList.find((p) => p.pid === Number(process.ppid)) || null;
    }
    if (!matchedProc && ctx.userDataDir) {
      const normDir = ctx.userDataDir.toLowerCase();
      matchedProc = filteredProcList.find((p) => p.commandLine.toLowerCase().includes(normDir)) || null;
    }
    if (!matchedProc && !ctx.isIsolatedInstance) {
      const normInstancesRoot = INSTANCES_ROOT_DIR.toLowerCase();
      matchedProc =
        filteredProcList.find(
          (p) =>
            !p.commandLine.toLowerCase().includes(normInstancesRoot) &&
            !p.commandLine.toLowerCase().includes("antigravity-instances")
        ) || null;
    }
    if (matchedProc) {
      cimPid = matchedProc.pid;
      cimCsrf = matchedProc.csrf;
    }
  }

  let savedTarget = null;
  try {
    const cfg = readRelayConfig();
    const instMeta = getInstanceMeta(cfg, ctx);
    savedTarget = instMeta?.lsRpcTarget || (!ctx.isIsolatedInstance ? cfg?.__meta__?.lsRpcTarget : null) || null;
  } catch {}

  const finalCsrf = cimCsrf || envCsrf || savedTarget?.csrf || "";
  const safeLogPid = logInfo.pid > 0 && !otherInstancePidSet.has(logInfo.pid) ? logInfo.pid : 0;
  const finalPid = cimPid || safeLogPid || 0;
  const envPort = envAddr ? Number(envAddr.split(":")[1] || 0) : 0;
  const primaryPort = envPort || logInfo.httpPort || logInfo.httpsPort || Number(savedTarget?.port || 0);
  const primaryProto = !envPort && primaryPort === logInfo.httpsPort && primaryPort !== logInfo.httpPort
    ? "https"
    : (savedTarget?.protocol || "http");

  if (primaryPort > 0 && finalCsrf) {
    cachedLsInfo = {
      pid: finalPid,
      hostname: "127.0.0.1",
      port: primaryPort,
      protocol: primaryProto,
      altPort: logInfo.httpsPort && logInfo.httpsPort !== primaryPort ? logInfo.httpsPort : (logInfo.httpPort || 0),
      altProtocol: logInfo.httpsPort && logInfo.httpsPort !== primaryPort ? "https" : "http",
      csrf: finalCsrf,
      instanceId: ctx.instanceId
    };
    cachedLsInstanceId = ctx.instanceId;
    cachedLsInfoAt = Date.now();
    return cachedLsInfo;
  }

  return cachedLsInfo;
}

function sendSingleLsRpc({ hostname, port, protocol, csrf }, method, payload) {
  return new Promise((resolve, reject) => {
    const transport = protocol === "https" ? https : http;
    const opts = {
      hostname: hostname || "127.0.0.1",
      port: Number(port),
      path: `/exa.language_server_pb.LanguageServerService/${method}`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-codeium-csrf-token": csrf,
        "Content-Length": payload.length
      },
      timeout: 3000
    };
    if (protocol === "https") {
      opts.rejectUnauthorized = false;
    }
    const req = transport.request(opts, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (res.statusCode !== 200) {
          return reject(new Error(`RPC ${method} HTTP ${res.statusCode}: ${text}`));
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          resolve(text);
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`RPC ${method} timeout`));
    });
    req.write(payload);
    req.end();
  });
}

export async function callLsRpc(ls, method, body = {}) {
  if (!ls || !ls.port || !ls.csrf) {
    throw new Error("Language Server 未连接");
  }
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const primaryProto = ls.protocol || "http";
  try {
    return await sendSingleLsRpc(
      { hostname: ls.hostname, port: ls.port, protocol: primaryProto, csrf: ls.csrf },
      method,
      payload
    );
  } catch {
    const fallbackPort = ls.altPort && ls.altPort !== ls.port ? ls.altPort : ls.port;
    const fallbackProto = ls.altPort && ls.altPort !== ls.port
      ? (ls.altProtocol || (primaryProto === "http" ? "https" : "http"))
      : (primaryProto === "http" ? "https" : "http");
    const res = await sendSingleLsRpc(
      { hostname: ls.hostname, port: fallbackPort, protocol: fallbackProto, csrf: ls.csrf },
      method,
      payload
    );
    ls.port = fallbackPort;
    ls.protocol = fallbackProto;
    return res;
  }
}
