if (Number(process.ppid || 0) > 0) {
  try {
    process.kill(Number(process.ppid), 0);
  } catch (err) {
    if (err && err.code === "ESRCH") {
      process.exit(0);
    }
  }
}
if (!globalThis.__AGY_RELAY_MAIN_V2__) {
  setTimeout(() => process.exit(0), 100);
}

import fs from "node:fs";
import path from "node:path";

const _storeMod = await import("./store.mjs");
const {
  HOME_DIR,
  APP_STORAGE_FILE,
  readRelayConfig,
  writeRelayConfig,
  resolveCurrentInstanceContext,
  writeInstanceDescriptor,
  getInstanceMeta
} = _storeMod;

const _wincredMod = await import("./bridge/wincred-ls.mjs");
const {
  readWinCredToken,
  writeWinCredToken,
  writeInstanceTokenFile,
  readInstanceToken,
  readInstanceGcpRegionFromConfig,
  writeInstanceCredentialAndAwaitSync,
  syncInstanceAppStorage,
  syncInstanceStateVscdb,
  buildCleanChannelToken,
  parseLsLogInfo,
  listRunningLanguageServerProcesses,
  inspectActiveFieldInstances,
  discoverLanguageServer,
  callLsRpc,
  refreshOAuthAccessToken
} = _wincredMod;
import {
  AGENT_PLATFORM_DEFAULT_MODELS,
  isLegacyDeprecatedModel,
  stripModelVariantSuffix,
  isGcpOnlyModel,
  isArgonGatedLabelOrId,
  isModelEntryRestrictedOrSunset,
  detectPersonalAccountTier,
  syncPersonalSubTiers,
  buildProModelsFromQuotaGroups,
  isValidOfficialQuotaGroup,
  normalizeAccountChannels,
  findStoredTokenForEmail,
  findFirstGcpProjectForEmail,
  discoverGcpProjectsForAccount,
  getLastProbeDiagnostic,
  probeChannelQuotaSnapshot,
  probeAllChannelsQuotaSnapshot,
  normalizePersonalQuotaPool,
  getActivePersonalQuotaPool,
  getDetectedClientVersion,
  learnModelsFromLsClientConfigs,
  mergeNativeCatalogIntoPersonalModels,
  isOrchestratorModelLabelOrId
} from "./bridge/quota-probe.mjs";
import {
  hasActivePersonalRoutingConfig,
  selectBestPersonalChannelForModel,
  proxyCloudCodeRequest,
  getActiveCloudCodeProxyUrl,
  ensureCloudCodeProxyServer,
  routeChannelEphemeral,
  hasLsDriftedToDirectCloudCodeUrl,
  isValidLocalCloudCodeProxyUrl,
  verifyLocalCloudCodeProxyAlive
} from "./bridge/cloudcode-proxy.mjs";
import {
  scrubRecentConversationsSignatures,
  manualScrubAllSignatures
} from "./bridge/signature-scrub.mjs";
import {
  computeSessionTelemetrySnapshot,
  launchIsolatedAntigravityInstance,
  reloadInstanceWorkbenchViaCdp,
  prepareAntigravityRestartPlan,
  launchPreparedRestartPlan,
  restartCurrentAntigravityInstance,
  cancelIsolatedOAuthFlow,
  startIsolatedOAuthFlow,
  hasActiveOAuthSession
} from "./bridge/oauth-launcher.mjs";

import {
  addOrUpdatePersonalChannelCard
} from "./bridge/channel-catalog.mjs";

export {
  readWinCredToken,
  writeWinCredToken,
  discoverLanguageServer,
  callLsRpc,
  detectPersonalAccountTier,
  discoverGcpProjectsForAccount,
  getLastProbeDiagnostic,
  probeChannelQuotaSnapshot,
  probeAllChannelsQuotaSnapshot,
  selectBestPersonalChannelForModel,
  proxyCloudCodeRequest,
  getActiveCloudCodeProxyUrl,
  ensureCloudCodeProxyServer,
  routeChannelEphemeral,
  scrubRecentConversationsSignatures,
  manualScrubAllSignatures,
  computeSessionTelemetrySnapshot,
  launchIsolatedAntigravityInstance,
  cancelIsolatedOAuthFlow,
  startIsolatedOAuthFlow,
  addOrUpdatePersonalChannelCard
};

let cachedHostAppearance = { mtimeMs: -1, storageMtimeMs: -1, value: { fontSizePx: null, fontFamily: "" } };

function parseHostConfigFontPx(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 9 && raw <= 36 ? raw : null;
  }
  const str = String(raw).trim();
  if (!str) return null;
  const upper = str.toUpperCase();
  if (upper.includes("SMALL") || upper === "SM") return 12;
  if (upper.includes("LARGE") && !upper.includes("EXTRA")) return 16;
  if (upper.includes("EXTRA_LARGE") || upper === "XL") return 18;
  if (upper.includes("DEFAULT") || upper.includes("MEDIUM") || upper === "MD") return 14;
  const pxMatch = str.match(/^(\d+(?:\.\d+)?)\s*px$/i);
  if (pxMatch) {
    const n = parseFloat(pxMatch[1]);
    return Number.isFinite(n) && n >= 9 && n <= 36 ? n : null;
  }
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const n = parseFloat(str);
    return Number.isFinite(n) && n >= 9 && n <= 36 ? n : null;
  }
  return null;
}

export function readHostAppearanceFromConfig() {
  const cfgPath = HOME_DIR ? path.join(HOME_DIR, ".gemini", "config", "config.json") : "";
  try {
    const cfgMtimeMs = cfgPath && fs.existsSync(cfgPath) ? fs.statSync(cfgPath).mtimeMs : 0;
    const storMtimeMs = APP_STORAGE_FILE && fs.existsSync(APP_STORAGE_FILE) ? fs.statSync(APP_STORAGE_FILE).mtimeMs : 0;
    if (
      cachedHostAppearance.mtimeMs === cfgMtimeMs &&
      cachedHostAppearance.storageMtimeMs === storMtimeMs
    ) {
      return cachedHostAppearance.value;
    }
    let fontSizePx = null;
    let fontFamily = "";
    if (cfgMtimeMs > 0) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      const us = parsed?.userSettings && typeof parsed.userSettings === "object" ? parsed.userSettings : {};
      for (const k of ["fontSize", "uiFontSize", "chatFontSize", "baseFontSize", "textSize", "appearanceFontSize"]) {
        const px = parseHostConfigFontPx(us[k]);
        if (px !== null) {
          fontSizePx = px;
          break;
        }
      }
      for (const k of ["fontFamily", "font", "uiFontFamily", "appearanceFontFamily"]) {
        const fam = typeof us[k] === "string" ? us[k].trim() : "";
        if (fam && !/^(default|inherit|auto)$/i.test(fam)) {
          fontFamily = fam;
          break;
        }
      }
    }
    if ((fontSizePx === null || !fontFamily) && storMtimeMs > 0) {
      const stor = JSON.parse(fs.readFileSync(APP_STORAGE_FILE, "utf8"));
      if (fontSizePx === null) {
        for (const k of ["fontSize", "uiFontSize", "chatFontSize", "baseFontSize"]) {
          const px = parseHostConfigFontPx(stor?.[k]);
          if (px !== null) {
            fontSizePx = px;
            break;
          }
        }
      }
      if (!fontFamily) {
        for (const k of ["fontFamily", "font", "uiFontFamily"]) {
          const fam = typeof stor?.[k] === "string" ? stor[k].trim() : "";
          if (fam && !/^(default|inherit|auto)$/i.test(fam)) {
            fontFamily = fam;
            break;
          }
        }
      }
    }
    const result = { fontSizePx, fontFamily };
    cachedHostAppearance = { mtimeMs: cfgMtimeMs, storageMtimeMs: storMtimeMs, value: result };
    return result;
  } catch {
    return { fontSizePx: null, fontFamily: "" };
  }
}

export async function addOrUpdateGcpChannelCard(email, projectId, opts = {}) {
  const cleanEmail = (email || "").trim();
  const rawPidStr = (projectId || "").trim();
  const options = typeof opts === "string" ? { projectName: opts } : (opts || {});
  if (cleanEmail && (rawPidStr === "__PERSONAL__" || options.channelType === "personal")) {
    const card = addOrUpdatePersonalChannelCard(cleanEmail);
    if (card?.id) {
      probeChannelQuotaSnapshot(card.id).catch(() => {});
    }
    return card;
  }
  if (!cleanEmail || !rawPidStr) return null;

  const parts = rawPidStr.split("|").map((s) => s.trim());
  const cleanPid = parts[0] || "";
  if (!cleanPid) return null;
  const modeFromStr = parts[1] || "";
  const locFromStr = parts[2] || "";
  const oldPidFromStr = parts[3] || "";
  const projectName = (options.projectName || "").trim();

  const cfg = readRelayConfig();
  normalizeAccountChannels(cfg);
  const baseToken =
    findStoredTokenForEmail(cfg, cleanEmail, true, { allowCrossChannel: true }) ||
    (() => {
      const wc = readWinCredToken(false);
      return wc?.id_token_email === cleanEmail ? wc : null;
    })();
  if (!cfg.gcpProjects.includes(cleanPid)) {
    cfg.gcpProjects.push(cleanPid);
  }
  const gcpKey = `${cleanEmail}#gcp:${cleanPid}`;
  if (Array.isArray(cfg.__meta__?.deletedChannelIds)) {
    cfg.__meta__.deletedChannelIds = cfg.__meta__.deletedChannelIds.filter((id) => id !== gcpKey);
  }
  const oldKey = oldPidFromStr && oldPidFromStr !== cleanPid ? `${cleanEmail}#gcp:${oldPidFromStr}` : "";
  const existing = cfg.accounts[gcpKey] || (oldKey ? cfg.accounts[oldKey] : null);
  const gcpBillingMode = options.gcpBillingMode || modeFromStr || existing?.gcpBillingMode || "agent_platform";
  const rawLoc = options.gcpLocation || locFromStr || existing?.gcpLocation || "global";
  const gcpLocation = ["global", "us", "eu"].includes(rawLoc) ? rawLoc : "global";
  const tierName = gcpBillingMode === "gemini_enterprise" ? "Gemini Enterprise" : "Agent Platform";
  const nextStoredToken = baseToken
    ? buildCleanChannelToken(
        baseToken,
        cleanPid,
        gcpBillingMode === "agent_platform" ? gcpLocation : "",
        false,
        gcpBillingMode
      )
    : (existing?.storedToken || null);

  cfg.accounts[gcpKey] = {
    ...existing,
    id: gcpKey,
    alias: existing?.alias && !oldKey ? existing.alias : `${cleanEmail} (${cleanPid})`,
    email: cleanEmail,
    channelType: "gcp",
    tierName,
    gcpProjectId: cleanPid,
    gcpBillingMode,
    gcpLocation,
    gcpConfigUpdatedAt: Date.now(),
    projectName: projectName || existing?.projectName || cleanPid,
    savedAt: existing?.savedAt || new Date().toISOString(),
    storedToken: nextStoredToken,
    cachedQuota: gcpBillingMode === "agent_platform"
      ? {
          isGcpUnlimited: true,
          quotaGroups: [],
          availableModels: AGENT_PLATFORM_DEFAULT_MODELS.map((m) => ({ ...m, variantIds: [...m.variantIds] })),
          updatedAt: Date.now()
        }
      : (existing?.cachedQuota || {
          isGcpUnlimited: true,
          quotaGroups: [],
          availableModels: [],
          updatedAt: Date.now()
        })
  };

  if (nextStoredToken) {
    if (!cfg.__meta__.channelTokensById || typeof cfg.__meta__.channelTokensById !== "object") {
      cfg.__meta__.channelTokensById = {};
    }
    cfg.__meta__.channelTokensById[gcpKey] = JSON.parse(JSON.stringify(nextStoredToken));
    if (!cfg.__meta__.gcpOAuthTokensByEmail || typeof cfg.__meta__.gcpOAuthTokensByEmail !== "object") {
      cfg.__meta__.gcpOAuthTokensByEmail = {};
    }
    cfg.__meta__.gcpOAuthTokensByEmail[cleanEmail] = JSON.parse(JSON.stringify(nextStoredToken));
  }

  if (oldKey && cfg.accounts[oldKey]) {
    delete cfg.accounts[oldKey];
    if (cfg.routing?.models) {
      for (const [mKey, rVal] of Object.entries(cfg.routing.models)) {
        if (rVal === `account:${oldKey}`) {
          cfg.routing.models[mKey] = `account:${gcpKey}`;
        }
      }
    }
  }

  writeRelayConfig(cfg);

  const ctx = resolveCurrentInstanceContext();
  const instMeta = getInstanceMeta(cfg, ctx);
  const activeEmail = String(instMeta?.activeEmail || (!ctx.isIsolatedInstance ? cfg.__meta__?.activeEmail : "") || "").trim();
  const activePid = String(instMeta?.lastAppliedGcpProject || (!ctx.isIsolatedInstance ? cfg.__meta__?.lastAppliedGcpProject : "") || "").trim();
  if (activeEmail === cleanEmail && (activePid === cleanPid || (oldPidFromStr && activePid === oldPidFromStr))) {
    await switchBillingProjectInstant(cleanPid, { gcpBillingMode, gcpLocation }).catch(() => {});
  }

  return cfg.accounts[gcpKey];
}

const cachedLsRpcByInst = new Map();

export async function fetchLiveSystemSnapshot(forceWinCred = false, opts = {}) {
  const skipPersonalProbe = Boolean(opts?.skipPersonalProbe);
  const isLight = Boolean(opts?.light);
  const cfg = readRelayConfig();
  normalizeAccountChannels(cfg);
  const ctx = resolveCurrentInstanceContext();
  const instMeta = getInstanceMeta(cfg, ctx);

  let ls = discoverLanguageServer(false);
  let userStatusResp = null;
  let quotaSummaryResp = null;

  if (ls) {
    const instCacheKey = ctx.instanceId || "main";
    const rpcCached = cachedLsRpcByInst.get(instCacheKey);
    if (
      isLight &&
      !forceWinCred &&
      rpcCached &&
      rpcCached.pid === (ls.pid || 0) &&
      rpcCached.userStatusResp &&
      (Date.now() - rpcCached.at < 30000)
    ) {
      userStatusResp = rpcCached.userStatusResp;
      quotaSummaryResp = rpcCached.quotaSummaryResp;
    } else {
      try {
        [userStatusResp, quotaSummaryResp] = await Promise.all([
          callLsRpc(ls, "GetUserStatus", {}),
          callLsRpc(ls, "RetrieveUserQuotaSummary", {}).catch(() => null)
        ]);
      } catch {
        ls = discoverLanguageServer(true);
        if (ls) {
          try {
            [userStatusResp, quotaSummaryResp] = await Promise.all([
              callLsRpc(ls, "GetUserStatus", {}),
              callLsRpc(ls, "RetrieveUserQuotaSummary", {}).catch(() => null)
            ]);
          } catch {}
        }
      }
      if (userStatusResp) {
        cachedLsRpcByInst.set(instCacheKey, {
          at: Date.now(),
          pid: ls.pid || 0,
          userStatusResp,
          quotaSummaryResp
        });
      }
    }
  }

  const logInfo = parseLsLogInfo(ctx.lsLogFile);
  const cred = readInstanceToken(ctx, forceWinCred);
  const us = userStatusResp?.userStatus || {};
  const planStatus = us?.planStatus || {};
  const cascadeConfig = us?.cascadeModelConfigData || {};
  let clientModelConfigs = cascadeConfig?.clientModelConfigs || [];
  if (Array.isArray(clientModelConfigs) && clientModelConfigs.length > 0) {
    learnModelsFromLsClientConfigs(cfg, clientModelConfigs);
  }

  const lsEmail = (us.email || "").trim();
  const credEmail = (cred?.id_token_email || "").trim();
  const activeName = us.name || "";
  const rawTierName = us.userTier?.name || planStatus?.planInfo?.planName || "";
  const activeTierId = us.userTier?.id || "";

  const tierIndicatesGcp = /agent\s*platform|enterprise/i.test(rawTierName);
  const tierIndicatesConsumer =
    /\b(pro|ultra|plus|free)\b|g1-|standard-tier|free-tier/i.test(`${rawTierName} ${activeTierId}`) &&
    !tierIndicatesGcp;
  const credPid = String(cred?.project_id || "").trim();
  let logPid = String(logInfo.lastProjectId || "").trim();
  const instPinnedId = String(instMeta.activeChannelId || "").trim();
  const instPinnedAcc = instPinnedId ? cfg.accounts?.[instPinnedId] : null;
  const recentlySwitched = Boolean(instMeta.switchedAt && Date.now() - Number(instMeta.switchedAt) < 15000);
  const credMatchesLsEmail = Boolean(cred && credEmail && (!lsEmail || credEmail === lsEmail));
  const credIsGcpMethod = Boolean(credMatchesLsEmail && (cred.auth_method === "gcp" || cred.auth_method === "adc" || credPid));
  const credIsExplicitConsumer = Boolean(credMatchesLsEmail && cred.auth_method === "consumer" && !credPid);

  let activeEmail = "";
  let isLiveGcp = false;
  let activeGcpProject = "";

  if (ctx.isIsolatedInstance) {
    // 多开独立窗口：绝不使用已被还原回主窗口的全局 WinCred，但仍需对照实时 GetUserStatus 核验是否串号
    const descId = String(ctx.descriptor?.activeChannelId || "").trim();
    const descAcc = descId ? cfg.accounts?.[descId] : null;
    const descTs = Math.max(Number(ctx.descriptor?.switchedAt || 0), Number(ctx.descriptor?.launchedAt || 0));
    const metaTs = Math.max(Number(instMeta.switchedAt || 0), Number(instMeta.seededLaunchAt || 0));
    const effectiveIsoAcc = (descAcc && descTs >= metaTs) ? descAcc : (instPinnedAcc || descAcc);
    const liveLsMismatchesIso = Boolean(
      lsEmail &&
      effectiveIsoAcc &&
      !recentlySwitched &&
      lsEmail.toLowerCase() !== effectiveIsoAcc.email.toLowerCase()
    );
    if (liveLsMismatchesIso) {
      activeEmail = lsEmail;
      isLiveGcp = (tierIndicatesConsumer || credIsExplicitConsumer)
        ? false
        : Boolean(tierIndicatesGcp || credIsGcpMethod || logPid || logInfo.enableBusinessLogin);
      if (isLiveGcp) {
        const logPidOwnedByLs = Boolean(logPid && cfg.accounts?.[`${activeEmail}#gcp:${logPid}`]);
        activeGcpProject =
          (credMatchesLsEmail && credPid) ||
          (logPidOwnedByLs ? logPid : "") ||
          findFirstGcpProjectForEmail(cfg, activeEmail) ||
          (tierIndicatesGcp ? logPid : "");
        if (!activeGcpProject) isLiveGcp = false;
      } else {
        activeGcpProject = "";
      }
    } else if (effectiveIsoAcc) {
      activeEmail = effectiveIsoAcc.email;
      isLiveGcp = effectiveIsoAcc.channelType === "gcp" || Boolean(effectiveIsoAcc.gcpProjectId);
      activeGcpProject = isLiveGcp ? (effectiveIsoAcc.gcpProjectId || logPid) : "";
    } else {
      activeEmail = lsEmail || ctx.descriptor?.email || instMeta.activeEmail || "";
      isLiveGcp = Boolean(ctx.descriptor?.gcpProjectId || instMeta.lastAppliedGcpProject);
      activeGcpProject = isLiveGcp
        ? (ctx.descriptor?.gcpProjectId || instMeta.lastAppliedGcpProject || logPid || findFirstGcpProjectForEmail(cfg, activeEmail))
        : "";
    }
  } else {
    // 主窗口：严格区分用户原生登录个人号与 GCP 项目通道，杜绝跨账号旧日志/旧状态污染
    const sameEmailPinnedGcp = Boolean(
      instPinnedAcc &&
      instPinnedAcc.gcpProjectId &&
      lsEmail &&
      lsEmail === instPinnedAcc.email &&
      recentlySwitched
    );
    const lsActuallyGcp = (tierIndicatesConsumer || (credIsExplicitConsumer && !sameEmailPinnedGcp))
      ? false
      : Boolean(tierIndicatesGcp || credIsGcpMethod || logPid || logInfo.enableBusinessLogin);
    const pinnedMatchesLs = Boolean(
      instPinnedAcc &&
      lsEmail &&
      lsEmail === instPinnedAcc.email &&
      lsActuallyGcp === Boolean(instPinnedAcc.gcpProjectId) &&
      (!lsActuallyGcp || !logPid || logPid === instPinnedAcc.gcpProjectId)
    );
    if (instPinnedAcc && ((recentlySwitched && lsActuallyGcp === Boolean(instPinnedAcc.gcpProjectId) && (!lsEmail || lsEmail === instPinnedAcc.email)) || !lsEmail || pinnedMatchesLs)) {
      activeEmail = instPinnedAcc.email;
      isLiveGcp = instPinnedAcc.channelType === "gcp" || Boolean(instPinnedAcc.gcpProjectId);
      activeGcpProject = isLiveGcp ? (instPinnedAcc.gcpProjectId || (credMatchesLsEmail ? credPid : "") || logPid) : "";
    } else if (lsEmail) {
      instMeta.switchedViaPanel = false;
      activeEmail = lsEmail;
      isLiveGcp = lsActuallyGcp;
      if (isLiveGcp) {
        const logPidOwnedByActive = Boolean(logPid && cfg.accounts?.[`${activeEmail}#gcp:${logPid}`]);
        const pinnedPidForActive = (instPinnedAcc && instPinnedAcc.email === activeEmail && instPinnedAcc.gcpProjectId)
          ? instPinnedAcc.gcpProjectId
          : "";
        activeGcpProject =
          (credMatchesLsEmail && credPid) ||
          (logPidOwnedByActive ? logPid : "") ||
          pinnedPidForActive ||
          findFirstGcpProjectForEmail(cfg, activeEmail) ||
          (tierIndicatesGcp ? logPid : "");
        if (!activeGcpProject) {
          isLiveGcp = false;
        }
      } else {
        activeGcpProject = "";
      }
    } else {
      activeEmail = credEmail || instMeta.activeEmail || cfg.__meta__?.activeEmail || "";
      if (cred) {
        isLiveGcp = Boolean(cred.auth_method === "gcp" || cred.auth_method === "adc" || credPid);
      } else if (instMeta.lastAppliedGcpProject && instPinnedAcc?.email === activeEmail) {
        isLiveGcp = true;
      }
      activeGcpProject = isLiveGcp
        ? (credPid || (instPinnedAcc?.email === activeEmail ? instPinnedAcc.gcpProjectId : "") || findFirstGcpProjectForEmail(cfg, activeEmail))
        : "";
      if (!activeGcpProject) {
        isLiveGcp = false;
      }
    }
  }

  // 若当前确认为个人通道，自动净空宿主遗留的 GCP 环境标记与 Language Server 残留 ProjectID，彻底修复原生登录个人号可用性
  if (!isLiveGcp && activeEmail) {
    logPid = "";
    const needsPersonalSanitize = Boolean(
      logInfo.lastProjectId ||
      (cred && credEmail === activeEmail && (cred.project_id || cred.auth_method === "gcp" || cred.auth_method === "adc")) ||
      instMeta.lastCleanPersonalSyncEmail !== activeEmail
    );
    if (needsPersonalSanitize) {
      instMeta.lastCleanPersonalSyncEmail = activeEmail;
      try {
        syncInstanceAppStorage(
          ctx.userDataDir,
          activeEmail,
          false,
          Boolean(ctx.isIsolatedInstance),
          "",
          "",
          ""
        );
        const rawBaseForClean = (cred && credEmail === activeEmail)
          ? cred
          : findStoredTokenForEmail(cfg, activeEmail, false);
        if (rawBaseForClean) {
          const cleanPersTok = buildCleanChannelToken(rawBaseForClean, "", "");
          if (cred && credEmail === activeEmail && (cred.project_id || cred.auth_method === "gcp")) {
            if (ctx.isIsolatedInstance && ctx.userDataDir) {
              writeInstanceTokenFile(ctx.userDataDir, cleanPersTok);
            } else {
              writeWinCredToken(cleanPersTok);
            }
          }
          syncInstanceStateVscdb(
            ctx.userDataDir,
            cleanPersTok,
            activeEmail,
            "",
            `${activeEmail}#personal`
          );
        }
      } catch {}
      if (ls && logInfo.lastProjectId) {
        await callLsRpc(ls, "ValidateProject", { projectId: "", location: "" }).catch(() => {});
      }
    }
  } else if (isLiveGcp) {
    instMeta.lastCleanPersonalSyncEmail = "";
  }

  const activeGcpCard = isLiveGcp && activeEmail && activeGcpProject
    ? cfg.accounts?.[`${activeEmail}#gcp:${activeGcpProject}`]
    : null;
  const cfgRegionInfo = isLiveGcp ? readInstanceGcpRegionFromConfig(ctx) : { gcpRegion: "", mtimeMs: 0 };
  const validCfgRegion = ["global", "us", "eu"].includes(cfgRegionInfo.gcpRegion) ? cfgRegionInfo.gcpRegion : "";
  const validCardLoc = ["global", "us", "eu"].includes(activeGcpCard?.gcpLocation) ? activeGcpCard.gcpLocation : "";
  const validCredLoc = ["global", "us", "eu"].includes(cred?.region) ? cred.region : "";
  const validLogLoc = ["global", "us", "eu"].includes(logInfo.lastLocation) ? logInfo.lastLocation : "";
  const cardSavedAt = Number(activeGcpCard?.gcpConfigUpdatedAt || 0);
  const nativeConfigIsNewer = Boolean(validCfgRegion && cfgRegionInfo.mtimeMs > cardSavedAt + 1500);

  const activeGcpBillingMode = isLiveGcp
    ? (/enterprise/i.test(rawTierName) || logInfo.lastUserTier === "enterprise" ? "gemini_enterprise" : "agent_platform")
    : "";
  const activeGcpLocation = isLiveGcp
    ? (nativeConfigIsNewer
        ? validCfgRegion
        : (validCardLoc || validCfgRegion || validCredLoc || validLogLoc || "global"))
    : "";
  const activeTierName = isLiveGcp
    ? (activeGcpBillingMode === "gemini_enterprise" ? "Gemini Enterprise" : "Agent Platform")
    : (rawTierName || "");

  const resolvedChannelId = activeEmail
    ? (activeGcpProject ? `${activeEmail}#gcp:${activeGcpProject}` : `${activeEmail}#personal`)
    : "";

  if (activeEmail) {
    instMeta.activeEmail = activeEmail;
    if (!ctx.isIsolatedInstance) {
      cfg.__meta__.activeEmail = activeEmail;
    }
  }
  instMeta.lastAppliedGcpProject = activeGcpProject;
  if (resolvedChannelId) {
    instMeta.activeChannelId = resolvedChannelId;
  }
  if (!ctx.isIsolatedInstance) {
    cfg.__meta__.lastAppliedGcpProject = activeGcpProject;
    if (resolvedChannelId) {
      cfg.__meta__.activeChannelId = resolvedChannelId;
    }
  }

  const deletedSet = new Set(Array.isArray(cfg.__meta__?.deletedChannelIds) ? cfg.__meta__.deletedChannelIds : []);
  const hasAnySavedAccounts = Object.keys(cfg.accounts || {}).length > 0;
  const pickNewerOAuthToken = (incomingTok, existingTok) => {
    if (!incomingTok?.token) return existingTok || null;
    if (!existingTok?.token?.access_token) return incomingTok;
    const inRt = String(incomingTok.token.refresh_token || "").trim();
    const exRt = String(existingTok.token.refresh_token || "").trim();
    if (inRt && exRt && inRt !== exRt) return incomingTok;
    const inExp = new Date(incomingTok.token.expiry || 0).getTime() || 0;
    const exExp = new Date(existingTok.token.expiry || 0).getTime() || 0;
    return exExp > inExp ? existingTok : incomingTok;
  };

  if (cred && credEmail && !isLiveGcp && cred.auth_method !== "gcp" && cred.auth_method !== "adc" && !credPid) {
    if (!cfg.__meta__.oauthTokensByEmail || typeof cfg.__meta__.oauthTokensByEmail !== "object") {
      cfg.__meta__.oauthTokensByEmail = {};
    }
    const cleanedCredTok = buildCleanChannelToken(cred, "", "");
    if (cred.token?.refresh_token) {
      const mergedEmailTok = pickNewerOAuthToken(cleanedCredTok, cfg.__meta__.oauthTokensByEmail[credEmail]);
      cfg.__meta__.oauthTokensByEmail[credEmail] = JSON.parse(JSON.stringify(mergedEmailTok));
    }
    const credPersonalKey = `${credEmail}#personal`;
    const existingCredPersonal = cfg.accounts[credPersonalKey];
    if (!deletedSet.has(credPersonalKey) && existingCredPersonal) {
      const mergedPersonalTok = JSON.parse(JSON.stringify(pickNewerOAuthToken(
        cleanedCredTok,
        existingCredPersonal?.storedToken || cfg.__meta__?.channelTokensById?.[credPersonalKey]
      )));
      cfg.accounts[credPersonalKey] = {
        ...existingCredPersonal,
        id: credPersonalKey,
        alias: existingCredPersonal?.alias || credEmail,
        email: credEmail,
        channelType: "personal",
        tierName: existingCredPersonal?.tierName || "Unknown",
        tierCode: existingCredPersonal?.tierCode || "Unknown",
        gcpProjectId: "",
        gcpBillingMode: "",
        gcpLocation: "",
        savedAt: existingCredPersonal?.savedAt || new Date().toISOString(),
        storedToken: mergedPersonalTok
      };
      if (!cfg.__meta__.channelTokensById || typeof cfg.__meta__.channelTokensById !== "object") {
        cfg.__meta__.channelTokensById = {};
      }
      cfg.__meta__.channelTokensById[credPersonalKey] = JSON.parse(JSON.stringify(mergedPersonalTok));
    }
  }

  if (activeEmail) {
    const credIsGcp = Boolean(cred && (cred.auth_method === "gcp" || cred.auth_method === "adc" || credPid));
    const isLiveCredMatch = Boolean(cred && credEmail === activeEmail && credIsGcp === isLiveGcp && cred.token?.refresh_token);
    const matchingCred = isLiveCredMatch
      ? cred
      : findStoredTokenForEmail(cfg, activeEmail, isLiveGcp);

    if (!isLiveGcp) {
      const personalKey = `${activeEmail}#personal`;
      const existingPersonal = cfg.accounts[personalKey];
      const rawPersBase = isLiveCredMatch
        ? cred
        : (existingPersonal?.storedToken?.token?.refresh_token ? existingPersonal.storedToken : matchingCred);
      const baseCleanPersTok = rawPersBase ? buildCleanChannelToken(rawPersBase, "", "") : null;
      const cleanedPersTok = baseCleanPersTok
        ? JSON.parse(JSON.stringify(pickNewerOAuthToken(
            baseCleanPersTok,
            existingPersonal?.storedToken || cfg.__meta__?.oauthTokensByEmail?.[activeEmail] || cfg.__meta__?.channelTokensById?.[personalKey]
          )))
        : null;
      if (cleanedPersTok?.token?.refresh_token) {
        if (!cfg.__meta__.oauthTokensByEmail || typeof cfg.__meta__.oauthTokensByEmail !== "object") {
          cfg.__meta__.oauthTokensByEmail = {};
        }
        cfg.__meta__.oauthTokensByEmail[activeEmail] = JSON.parse(JSON.stringify(cleanedPersTok));
      }
      // 严禁后台轮询自动新建未收录账号卡片（除非通道池完全为空首次初始化）；仅更新已存在卡片的凭据
      if (!deletedSet.has(personalKey) && (existingPersonal || !hasAnySavedAccounts)) {
        cfg.accounts[personalKey] = {
          ...existingPersonal,
          id: personalKey,
          alias: existingPersonal?.alias || activeEmail,
          email: activeEmail,
          channelType: "personal",
          tierName: existingPersonal?.tierName || activeTierName || "Unknown",
          tierCode: existingPersonal?.tierCode || "Unknown",
          gcpProjectId: "",
          gcpBillingMode: "",
          gcpLocation: "",
          savedAt: existingPersonal?.savedAt || new Date().toISOString(),
          storedToken: cleanedPersTok
        };
        if (cleanedPersTok?.token?.refresh_token) {
          if (!cfg.__meta__.channelTokensById || typeof cfg.__meta__.channelTokensById !== "object") {
            cfg.__meta__.channelTokensById = {};
          }
          cfg.__meta__.channelTokensById[personalKey] = JSON.parse(JSON.stringify(cleanedPersTok));
        }
      }
    } else if (activeGcpProject) {
      const gcpKey = `${activeEmail}#gcp:${activeGcpProject}`;
      const existingGcp = cfg.accounts[gcpKey];
      // 严禁后台轮询把原生登录误判后凭空新建未收录的 GCP 卡片；仅当该 GCP 卡片已被用户显式添加收录时才更新凭据
      if (!deletedSet.has(gcpKey) && existingGcp) {
        const resolvedMode = activeGcpBillingMode || existingGcp?.gcpBillingMode || "agent_platform";
        const resolvedLoc = nativeConfigIsNewer
          ? validCfgRegion
          : (validCardLoc || activeGcpLocation || existingGcp?.gcpLocation || "global");
        const nextConfigUpdatedAt = (nativeConfigIsNewer && existingGcp?.gcpLocation !== validCfgRegion)
          ? cfgRegionInfo.mtimeMs
          : Number(existingGcp?.gcpConfigUpdatedAt || 0);
        const rawGcpBase = isLiveCredMatch
          ? cred
          : (existingGcp?.storedToken?.token?.refresh_token ? existingGcp.storedToken : matchingCred);
        const cleanedGcpTok = rawGcpBase
          ? buildCleanChannelToken(
              rawGcpBase,
              activeGcpProject,
              resolvedMode === "agent_platform" ? resolvedLoc : "",
              false,
              resolvedMode
            )
          : null;
        cfg.accounts[gcpKey] = {
          ...existingGcp,
          id: gcpKey,
          alias: existingGcp?.alias || `${activeEmail} (${activeGcpProject})`,
          email: activeEmail,
          channelType: "gcp",
          tierName: resolvedMode === "gemini_enterprise" ? "Gemini Enterprise" : "Agent Platform",
          gcpProjectId: activeGcpProject,
          gcpBillingMode: resolvedMode,
          gcpLocation: resolvedLoc,
          ...(nextConfigUpdatedAt > 0 ? { gcpConfigUpdatedAt: nextConfigUpdatedAt } : {}),
          projectName: existingGcp?.projectName || activeGcpProject,
          savedAt: existingGcp?.savedAt || new Date().toISOString(),
          storedToken: cleanedGcpTok
        };
        if (cleanedGcpTok?.token?.refresh_token) {
          if (!cfg.__meta__.gcpOAuthTokensByEmail || typeof cfg.__meta__.gcpOAuthTokensByEmail !== "object") {
            cfg.__meta__.gcpOAuthTokensByEmail = {};
          }
          cfg.__meta__.gcpOAuthTokensByEmail[activeEmail] = JSON.parse(JSON.stringify(cleanedGcpTok));
          if (!cfg.__meta__.channelTokensById || typeof cfg.__meta__.channelTokensById !== "object") {
            cfg.__meta__.channelTokensById = {};
          }
          cfg.__meta__.channelTokensById[gcpKey] = JSON.parse(JSON.stringify(cleanedGcpTok));
        }
      }
    }
  }

  if (ls) {
    const prevInstRpc = instMeta.lsRpcTarget;
    const sameInstRpc = Boolean(
      prevInstRpc &&
      prevInstRpc.pid === (ls.pid || 0) &&
      prevInstRpc.hostname === ls.hostname &&
      prevInstRpc.port === ls.port &&
      (prevInstRpc.protocol || "http") === (ls.protocol || "http") &&
      (prevInstRpc.altPort || 0) === (ls.altPort || 0) &&
      (prevInstRpc.altProtocol || "https") === (ls.altProtocol || "https") &&
      prevInstRpc.csrf === ls.csrf &&
      prevInstRpc.updatedAt
    );
    const rpcTargetObj = {
      pid: ls.pid || 0,
      hostname: ls.hostname,
      port: ls.port,
      protocol: ls.protocol || "http",
      altPort: ls.altPort || 0,
      altProtocol: ls.altProtocol || "https",
      csrf: ls.csrf,
      updatedAt: sameInstRpc ? prevInstRpc.updatedAt : Date.now()
    };
    instMeta.lsRpcTarget = rpcTargetObj;
    if (!ctx.isIsolatedInstance) {
      const prevTopRpc = cfg.__meta__.lsRpcTarget;
      const sameTopRpc = Boolean(
        prevTopRpc &&
        prevTopRpc.pid === rpcTargetObj.pid &&
        prevTopRpc.hostname === rpcTargetObj.hostname &&
        prevTopRpc.port === rpcTargetObj.port &&
        (prevTopRpc.protocol || "http") === rpcTargetObj.protocol &&
        (prevTopRpc.altPort || 0) === rpcTargetObj.altPort &&
        (prevTopRpc.altProtocol || "https") === rpcTargetObj.altProtocol &&
        prevTopRpc.csrf === rpcTargetObj.csrf &&
        prevTopRpc.updatedAt
      );
      cfg.__meta__.lsRpcTarget = sameTopRpc ? prevTopRpc : { ...rpcTargetObj };
    }

    const hasPersonalRouting = hasActivePersonalRoutingConfig(cfg);
    const desiredProxyMode = (!isLiveGcp && hasPersonalRouting) ? "local_proxy" : "direct";
    const localProxyUrl = getActiveCloudCodeProxyUrl(cfg);
    const localProxyAlive = desiredProxyMode === "local_proxy"
      ? (isValidLocalCloudCodeProxyUrl(localProxyUrl) && (
          (globalThis.__agyCloudCodeProxyServer?.listening && Number(globalThis.__agyCloudCodeProxyPort) > 0 && `http://127.0.0.1:${globalThis.__agyCloudCodeProxyPort}` === localProxyUrl) ||
          (await verifyLocalCloudCodeProxyAlive(localProxyUrl))
        ))
      : false;
    const directUpstreamUrl = isLiveGcp
      ? "https://cloudcode-pa.googleapis.com"
      : "https://daily-cloudcode-pa.googleapis.com";
    if (desiredProxyMode === "local_proxy" && !localProxyAlive) {
      ensureCloudCodeProxyServer();
    } else {
      const targetUrl = desiredProxyMode === "local_proxy" ? localProxyUrl : directUpstreamUrl;
      const syncedAtMs = Math.max(
        Number(instMeta.cloudCodeProxySyncedAt || 0),
        (!ctx.isIsolatedInstance &&
          cfg.__meta__.cloudCodeProxyPid === ls.pid &&
          cfg.__meta__.cloudCodeProxyMode === desiredProxyMode &&
          cfg.__meta__.cloudCodeProxyUrl === targetUrl)
          ? Number(cfg.__meta__.cloudCodeProxySyncedAt || 0)
          : 0
      );
      const lastProxySyncAgo = Date.now() - syncedAtMs;
      const syncKey = `${ctx.instanceId}:${ls.pid}:${desiredProxyMode}:${targetUrl}`;
      const driftedToDirect = desiredProxyMode === "local_proxy" && hasLsDriftedToDirectCloudCodeUrl(ctx.lsLogFile, targetUrl);
      const needsProxySync =
        instMeta.cloudCodeProxyPid !== ls.pid ||
        instMeta.cloudCodeProxyMode !== desiredProxyMode ||
        instMeta.cloudCodeProxyUrl !== targetUrl ||
        driftedToDirect ||
        lastProxySyncAgo < 0 ||
        lastProxySyncAgo > 120000;
      if (needsProxySync) {
        if (!globalThis.__agyInflightProxySyncMap) globalThis.__agyInflightProxySyncMap = new Map();
        let syncPromise = globalThis.__agyInflightProxySyncMap.get(syncKey);
        if (!syncPromise) {
          const nowSyncAt = Date.now();
          instMeta.cloudCodeProxyPid = ls.pid;
          instMeta.cloudCodeProxyMode = desiredProxyMode;
          instMeta.cloudCodeProxyUrl = targetUrl;
          instMeta.cloudCodeProxySyncedAt = nowSyncAt;
          if (!ctx.isIsolatedInstance) {
            cfg.__meta__.cloudCodeProxyPid = ls.pid;
            cfg.__meta__.cloudCodeProxyMode = desiredProxyMode;
            cfg.__meta__.cloudCodeProxyUrl = targetUrl;
            cfg.__meta__.cloudCodeProxySyncedAt = nowSyncAt;
          }
          syncPromise = callLsRpc(ls, "SetCloudCodeURL", { url: targetUrl })
            .catch(() => {})
            .finally(() => {
              globalThis.__agyInflightProxySyncMap.delete(syncKey);
            });
          globalThis.__agyInflightProxySyncMap.set(syncKey, syncPromise);
        }
        await syncPromise;
      } else if (desiredProxyMode === "direct") {
        instMeta.cloudCodeProxyPid = ls.pid;
        instMeta.cloudCodeProxyMode = "direct";
        instMeta.cloudCodeProxyUrl = targetUrl;
        if (!ctx.isIsolatedInstance) {
          cfg.__meta__.cloudCodeProxyPid = ls.pid;
          cfg.__meta__.cloudCodeProxyMode = "direct";
          cfg.__meta__.cloudCodeProxyUrl = targetUrl;
        }
      }
    }
  }

  let lsHasGcpModels = clientModelConfigs.some(
    (m) => !isModelEntryRestrictedOrSunset(m) && isGcpOnlyModel(m.label || m.modelOrAlias?.model || "")
  );
  const hasRegisteredGcpCard = Boolean(activeEmail && activeGcpProject && cfg.accounts?.[`${activeEmail}#gcp:${activeGcpProject}`]);
  if (
    ls &&
    isLiveGcp &&
    activeGcpProject &&
    hasRegisteredGcpCard &&
    !tierIndicatesConsumer &&
    activeGcpBillingMode === "agent_platform" &&
    (!lsHasGcpModels || logPid !== activeGcpProject || Boolean(logInfo.lastUserTier) || Boolean(cred?.user_tier) || cred?.auth_method !== "gcp") &&
    instMeta.lastValidateProjectPid !== ls.pid
  ) {
    instMeta.lastValidateProjectPid = ls.pid;
    try {
      if (cred && credEmail === activeEmail && (cred.user_tier || cred.tier_display_name || cred.auth_method !== "gcp" || cred.project_id !== activeGcpProject)) {
        const healedTok = buildCleanChannelToken(
          cred,
          activeGcpProject,
          activeGcpLocation || "global",
          false,
          "agent_platform"
        );
        if (ctx.isIsolatedInstance && ctx.userDataDir) {
          writeInstanceTokenFile(ctx.userDataDir, healedTok);
        } else {
          writeWinCredToken(healedTok);
        }
      }
      await callLsRpc(ls, "ValidateProject", {
        projectId: activeGcpProject,
        location: activeGcpLocation || "global"
      }).catch(() =>
        callLsRpc(ls, "ValidateProject", { projectId: activeGcpProject }).catch(() => {})
      );
      logPid = activeGcpProject;
      const refreshedStatus = await callLsRpc(ls, "GetUserStatus", {}).catch(() => null);
      const refreshedModels = refreshedStatus?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
      if (Array.isArray(refreshedModels) && refreshedModels.length > 0) {
        userStatusResp = refreshedStatus;
        clientModelConfigs = refreshedModels;
        learnModelsFromLsClientConfigs(cfg, clientModelConfigs);
        lsHasGcpModels = clientModelConfigs.some(
          (m) => !isModelEntryRestrictedOrSunset(m) && isGcpOnlyModel(m.label || m.modelOrAlias?.model || "")
        );
      }
    } catch {}
  }
  const lsModeMatches = Boolean(
    lsEmail &&
    lsEmail === activeEmail &&
    (activeGcpProject
      ? (logPid ? logPid === activeGcpProject : Boolean(tierIndicatesGcp || lsHasGcpModels))
      : (!logPid && !tierIndicatesGcp))
  );
  const effectiveClientModels = lsModeMatches ? clientModelConfigs : [];
  if (!activeGcpProject && effectiveClientModels.length > 0) {
    learnModelsFromLsClientConfigs(cfg, effectiveClientModels, { isPersonal: true });
  }

  const liveChannelKey = activeEmail
    ? (activeGcpProject ? `${activeEmail}#gcp:${activeGcpProject}` : `${activeEmail}#personal`)
    : "";
  const cachedHasArgon = liveChannelKey ? cfg.accounts?.[liveChannelKey]?.cachedQuota?.hasArgonAccess : undefined;
  const cachedTierCode = liveChannelKey ? (cfg.accounts?.[liveChannelKey]?.tierCode || cfg.accounts?.[liveChannelKey]?.cachedQuota?.tierCode || "") : "";
  const cachedPaidProRestricted = liveChannelKey
    ? (cfg.accounts?.[liveChannelKey]?.paidProRestricted ?? cfg.accounts?.[liveChannelKey]?.cachedQuota?.paidProRestricted)
    : undefined;
  const hasLiveModelsForTier = Boolean(lsModeMatches && effectiveClientModels.length > 0);
  const liveTierInfo = activeGcpProject
    ? { tierCode: "GCP", tierName: activeTierName, tierSubCode: "", paidProRestricted: false, hasArgonAccess: true, isPaidProOrUltra: false }
    : detectPersonalAccountTier(
        effectiveClientModels,
        lsModeMatches ? rawTierName : (cfg.accounts?.[liveChannelKey]?.tierName || ""),
        lsModeMatches ? activeTierId : "",
        hasLiveModelsForTier ? undefined : cachedHasArgon,
        (lsModeMatches && (rawTierName || activeTierId)) ? "" : cachedTierCode,
        hasLiveModelsForTier ? undefined : cachedPaidProRestricted
      );
  const hasLiveArgonAccess = liveTierInfo.hasArgonAccess;
  const isLivePaidProOrUltra = liveTierInfo.isPaidProOrUltra;
  if (!activeGcpProject && liveChannelKey && cfg.accounts[liveChannelKey]) {
    if (lsModeMatches && (rawTierName || activeTierId)) {
      cfg.accounts[liveChannelKey].tierCode = liveTierInfo.tierCode;
      cfg.accounts[liveChannelKey].tierName = liveTierInfo.tierName;
      cfg.accounts[liveChannelKey].tierConfirmed = true;
      cfg.accounts[liveChannelKey].tierRaw = `${activeTierId} ${rawTierName}`.trim();
      if (liveTierInfo.tierCode === "Pro") {
        if (typeof liveTierInfo.paidProRestricted === "boolean") {
          cfg.accounts[liveChannelKey].paidProRestricted = liveTierInfo.paidProRestricted;
        }
        cfg.accounts[liveChannelKey].tierSubCode = liveTierInfo.tierSubCode || "pro";
      } else {
        delete cfg.accounts[liveChannelKey].tierSubCode;
        delete cfg.accounts[liveChannelKey].paidProRestricted;
      }
    } else if (!cfg.accounts[liveChannelKey].tierConfirmed && !cfg.accounts[liveChannelKey].cachedQuota?.probedVia) {
      cfg.accounts[liveChannelKey].tierCode = "Unknown";
      cfg.accounts[liveChannelKey].tierName = "Unknown";
    }
  }

  const groupedModelMap = new Map();
  for (const m of effectiveClientModels) {
    if (isModelEntryRestrictedOrSunset(m)) continue;
    const rawLabel = (m.label || "").trim();
    const modelId = m.modelOrAlias?.model || m.modelOrAlias?.alias || "";
    if (!rawLabel || !modelId) continue;
    const baseLabel = stripModelVariantSuffix(rawLabel);
    if (isLegacyDeprecatedModel(baseLabel) || isLegacyDeprecatedModel(rawLabel) || isLegacyDeprecatedModel(modelId)) {
      continue;
    }
    if (isOrchestratorModelLabelOrId(baseLabel) || isOrchestratorModelLabelOrId(rawLabel) || isOrchestratorModelLabelOrId(modelId)) {
      continue;
    }
    if (!activeGcpProject) {
      if (isGcpOnlyModel(baseLabel) || isGcpOnlyModel(rawLabel)) {
        continue;
      }
      if (!hasLiveArgonAccess && isArgonGatedLabelOrId(baseLabel)) {
        continue;
      }
    }
    const remainingPct = activeGcpProject
      ? 100
      : (m.quotaInfo?.remainingFraction !== undefined
          ? Math.round(m.quotaInfo.remainingFraction * 100)
          : (m.quotaInfo?.resetTime ? 0 : 100));
    const resetTime = activeGcpProject ? "" : (m.quotaInfo?.resetTime || "");
    const rawWireSlug = String(m.modelId || "").trim();
    const nativeWireSlug = (
      rawWireSlug &&
      !/disabled$/i.test(rawWireSlug) &&
      !/^model_(placeholder|openai)_/i.test(rawWireSlug)
    ) ? rawWireSlug : "";

    if (!groupedModelMap.has(baseLabel)) {
      const initVars = [baseLabel, rawLabel, modelId];
      if (nativeWireSlug && !initVars.includes(nativeWireSlug)) initVars.push(nativeWireSlug);
      groupedModelMap.set(baseLabel, {
        label: baseLabel,
        modelId: baseLabel,
        variantIds: initVars,
        remainingPct,
        resetTime,
        unlimited: Boolean(activeGcpProject)
      });
    } else {
      const entry = groupedModelMap.get(baseLabel);
      if (!entry.variantIds.includes(rawLabel)) entry.variantIds.push(rawLabel);
      if (!entry.variantIds.includes(modelId)) entry.variantIds.push(modelId);
      if (nativeWireSlug && !entry.variantIds.includes(nativeWireSlug)) entry.variantIds.push(nativeWireSlug);
    }
  }
  let availableModels = Array.from(groupedModelMap.values());
  if (!activeGcpProject && lsModeMatches && availableModels.length > 0) {
    availableModels = mergeNativeCatalogIntoPersonalModels(
      availableModels,
      hasLiveArgonAccess,
      isLivePaidProOrUltra,
      cfg
    );
  }
  const liveLsPersonalModels = (!activeGcpProject && lsModeMatches && availableModels.length > 0)
    ? availableModels.map((m) => ({ ...m, variantIds: [...(m.variantIds || [m.label])] }))
    : [];
  if (activeGcpProject && lsHasGcpModels && availableModels.length > 0) {
    if (!cfg.__meta__.liveTierModels || typeof cfg.__meta__.liveTierModels !== "object") {
      cfg.__meta__.liveTierModels = {};
    }
    cfg.__meta__.liveTierModels.gcp = availableModels.map((m) => ({
      label: m.label,
      modelId: m.modelId,
      variantIds: [...(m.variantIds || [m.label])]
    }));
  }
  if (
    activeGcpProject &&
    activeGcpBillingMode === "agent_platform" &&
    (availableModels.length === 0 || !availableModels.some((m) => isGcpOnlyModel(m.label || m.modelId || "")))
  ) {
    const gcpTpl = (cfg.__meta__?.liveTierModels?.gcp || []).filter(
      (m) => m && !isOrchestratorModelLabelOrId(m.label || m.modelId || "")
    );
    if (gcpTpl.length > 0) {
      availableModels = gcpTpl.map((m) => ({
        label: m.label,
        modelId: m.modelId || m.label,
        variantIds: [...(m.variantIds || [m.label])],
        remainingPct: 100,
        resetTime: "",
        unlimited: true
      }));
    }
  }

  const rawQuotaGroups = (activeGcpProject || !lsModeMatches)
    ? []
    : (quotaSummaryResp?.response?.groups || [])
        .map((g) => ({
          id: g.groupId || g.displayName || "",
          displayName: g.displayName || "",
          description: g.description || "",
          buckets: (g.buckets || []).map((b) => ({
            bucketId: b.bucketId || "",
            window: b.window || "",
            remainingPct: b.remainingFraction !== undefined
              ? Math.round(b.remainingFraction * 100)
              : (b.resetTime ? 0 : 100),
            resetTime: b.resetTime || ""
          }))
        }))
        .filter((g) => isValidOfficialQuotaGroup(g));
  let quotaGroups = (!activeGcpProject && !hasLiveArgonAccess)
    ? rawQuotaGroups.filter((g) => !/argon/i.test(g.id || g.displayName || ""))
    : rawQuotaGroups;

  if (!activeGcpProject && quotaGroups.length > 0 && liveTierInfo.tierCode !== "Free" && availableModels.length > 0) {
    availableModels = buildProModelsFromQuotaGroups(
      quotaGroups,
      [],
      availableModels,
      [],
      hasLiveArgonAccess,
      cfg
    );
  }

  const isValidPersonalSnapshot = (snap) => Boolean(
    snap &&
    typeof snap === "object" &&
    ((Array.isArray(snap.quotaGroups) && snap.quotaGroups.length > 0) ||
     (snap.probedVia === "cloudcode_http" && Array.isArray(snap.availableModels) && snap.availableModels.length > 0))
  );

  const detectedChannelId = activeEmail
    ? (activeGcpProject ? `${activeEmail}#gcp:${activeGcpProject}` : `${activeEmail}#personal`)
    : "";
  const pinnedChannelId = String(instMeta.activeChannelId || (!ctx.isIsolatedInstance ? cfg.__meta__?.activeChannelId : "") || "").trim();
  const activeChannelId = (pinnedChannelId && cfg.accounts?.[pinnedChannelId])
    ? pinnedChannelId
    : detectedChannelId;

  if (activeGcpProject && detectedChannelId && cfg.accounts[detectedChannelId]) {
    const prevQ = cfg.accounts[detectedChannelId].cachedQuota;
    const nextGcpModels = availableModels.length > 0
      ? availableModels
      : (prevQ?.availableModels || []);
    const sameGcpQuota = Boolean(
      prevQ &&
      prevQ.updatedAt &&
      prevQ.tierCode === liveTierInfo.tierCode &&
      prevQ.tierName === liveTierInfo.tierName &&
      prevQ.hasArgonAccess === hasLiveArgonAccess &&
      prevQ.isPaidProOrUltra === isLivePaidProOrUltra &&
      prevQ.isGcpUnlimited === true &&
      prevQ.probedVia === "language_server_rpc" &&
      JSON.stringify(prevQ.availableModels || []) === JSON.stringify(nextGcpModels)
    );
    cfg.accounts[detectedChannelId].cachedQuota = {
      tierCode: liveTierInfo.tierCode,
      tierName: liveTierInfo.tierName,
      hasArgonAccess: hasLiveArgonAccess,
      isPaidProOrUltra: isLivePaidProOrUltra,
      isGcpUnlimited: true,
      quotaGroups: [],
      availableModels: nextGcpModels,
      probedVia: "language_server_rpc",
      updatedAt: sameGcpQuota ? prevQ.updatedAt : Date.now()
    };
  }
  const activePool = getActivePersonalQuotaPool(cfg);
  const enrichLiveLsWithCloudMetadata = (liveModels, cloudModels, argonFlag, paidFlag) => {
    const liveLabelSet = new Set(
      (liveModels || [])
        .map((m) => String(m?.label || m?.modelId || "").trim().toLowerCase())
        .filter(Boolean)
    );
    const matchedCloudExtras = (Array.isArray(cloudModels) ? cloudModels : []).filter((m) => {
      const lbl = String(m?.label || m?.modelId || "").trim().toLowerCase();
      return lbl && liveLabelSet.has(lbl);
    });
    return mergeNativeCatalogIntoPersonalModels(
      [...(liveModels || []), ...matchedCloudExtras],
      Boolean(argonFlag),
      Boolean(paidFlag),
      cfg
    );
  };
  if (!activeGcpProject && detectedChannelId && cfg.accounts[detectedChannelId]) {
    let detCached = cfg.accounts[detectedChannelId].cachedQuota;
    const poolMatchedSnapshot = cfg.accounts[detectedChannelId].cachedQuotaByPool?.[activePool];
    if (isValidPersonalSnapshot(poolMatchedSnapshot)) {
      detCached = poolMatchedSnapshot;
      cfg.accounts[detectedChannelId].cachedQuota = poolMatchedSnapshot;
    }
    const detCachedPool = detCached?.pool || detCached?.quotaPool || "";
    const needsDetProbe = !skipPersonalProbe && (
      forceWinCred ||
      detCached?.probedVia !== "cloudcode_http" ||
      !isValidPersonalSnapshot(detCached) ||
      (detCachedPool && detCachedPool !== activePool) ||
      !cfg.accounts[detectedChannelId].companionProjectId
    );
    if (needsDetProbe) {
      await probeChannelQuotaSnapshot(detectedChannelId).catch(() => {});
      const freshCfg = readRelayConfig();
      const freshAcc = freshCfg?.accounts?.[detectedChannelId];
      const probed = freshAcc?.cachedQuotaByPool?.[activePool] || freshAcc?.cachedQuota;
      if (freshAcc) {
        if (freshAcc.companionProjectId) {
          cfg.accounts[detectedChannelId].companionProjectId = freshAcc.companionProjectId;
        }
        if (freshAcc.cachedQuotaByPool) {
          cfg.accounts[detectedChannelId].cachedQuotaByPool = freshAcc.cachedQuotaByPool;
        }
        if (freshAcc.tierCode) cfg.accounts[detectedChannelId].tierCode = freshAcc.tierCode;
        if (freshAcc.tierName) cfg.accounts[detectedChannelId].tierName = freshAcc.tierName;
        if (freshAcc.tierSubCode) cfg.accounts[detectedChannelId].tierSubCode = freshAcc.tierSubCode;
        if (typeof freshAcc.paidProRestricted === "boolean") {
          cfg.accounts[detectedChannelId].paidProRestricted = freshAcc.paidProRestricted;
        }
        if (freshAcc.tierConfirmed) cfg.accounts[detectedChannelId].tierConfirmed = true;
        if (freshAcc.tierRaw) cfg.accounts[detectedChannelId].tierRaw = freshAcc.tierRaw;
        if (freshAcc.lastProbeError) {
          cfg.accounts[detectedChannelId].lastProbeError = freshAcc.lastProbeError;
        } else {
          delete cfg.accounts[detectedChannelId].lastProbeError;
          delete cfg.accounts[detectedChannelId].routeBlockedUntil;
          delete cfg.accounts[detectedChannelId].routeBlockedReason;
        }
      }
      const probeSucceeded = Boolean(!freshAcc?.lastProbeError && isValidPersonalSnapshot(probed));
      if (probeSucceeded) {
        quotaGroups = Array.isArray(probed.quotaGroups) ? probed.quotaGroups : [];
        if (Array.isArray(probed.availableModels) && probed.availableModels.length > 0) {
          const combinedModels = liveLsPersonalModels.length > 0
            ? enrichLiveLsWithCloudMetadata(
                liveLsPersonalModels,
                probed.availableModels,
                probed.hasArgonAccess,
                probed.isPaidProOrUltra
              )
            : probed.availableModels;
          availableModels = quotaGroups.length > 0 && probed.tierCode !== "Free"
            ? buildProModelsFromQuotaGroups(
                quotaGroups,
                [],
                combinedModels,
                [],
                Boolean(probed.hasArgonAccess),
                cfg
              )
            : combinedModels;
          probed.availableModels = availableModels;
          if (cfg.accounts[detectedChannelId].cachedQuotaByPool?.[activePool]) {
            cfg.accounts[detectedChannelId].cachedQuotaByPool[activePool].availableModels = availableModels;
          }
        }
        cfg.accounts[detectedChannelId].cachedQuota = probed;
      } else if (lsModeMatches && availableModels.length > 0) {
        // 后台探测未成功时，绝不拿旧缓存覆写刚从 GetUserStatus 拿到的实时模型
        if (freshAcc?.lastProbeError) {
          quotaGroups = [];
        }
      } else if (probed) {
        if (Array.isArray(probed.quotaGroups) && probed.quotaGroups.length > 0) {
          quotaGroups = probed.quotaGroups;
        }
        if (Array.isArray(probed.availableModels) && probed.availableModels.length > 0) {
          availableModels = probed.availableModels;
        }
        cfg.accounts[detectedChannelId].cachedQuota = probed;
      }
    } else if (detCached) {
      const liveLsHasGroups = Boolean(lsModeMatches && Array.isArray(quotaGroups) && quotaGroups.length > 0);
      const cachedUpdated = Number(detCached?.updatedAt || 0);
      const preferCachedOverLs = Boolean(
        !liveLsHasGroups ||
        (skipPersonalProbe && cachedUpdated > 0 && (Date.now() - cachedUpdated) < 15000)
      );
      if (preferCachedOverLs) {
        quotaGroups = Array.isArray(detCached.quotaGroups) ? detCached.quotaGroups : [];
      } else {
        // 本地 language_server RPC 已有最新实时分组额度时保留实时值并回写内存快照
        const groupsChanged = !detCached.updatedAt || JSON.stringify(detCached.quotaGroups || []) !== JSON.stringify(quotaGroups);
        detCached.quotaGroups = quotaGroups;
        if (groupsChanged) {
          detCached.updatedAt = Date.now();
        }
      }
      if (lsModeMatches && availableModels.length > 0) {
        const mergedWithCached = Array.isArray(detCached.availableModels) && detCached.availableModels.length > 0
          ? enrichLiveLsWithCloudMetadata(
              availableModels,
              detCached.availableModels,
              hasLiveArgonAccess,
              isLivePaidProOrUltra
            )
          : availableModels;
        availableModels = quotaGroups.length > 0 && liveTierInfo.tierCode !== "Free"
          ? buildProModelsFromQuotaGroups(
              quotaGroups,
              [],
              mergedWithCached,
              [],
              hasLiveArgonAccess,
              cfg
            )
          : mergedWithCached;
        detCached.availableModels = availableModels;
        if (cfg.accounts[detectedChannelId].cachedQuotaByPool?.[activePool]) {
          cfg.accounts[detectedChannelId].cachedQuotaByPool[activePool].availableModels = availableModels;
        }
      } else if (Array.isArray(detCached.availableModels) && detCached.availableModels.length > 0) {
        availableModels = quotaGroups.length > 0 && detCached.tierCode !== "Free"
          ? buildProModelsFromQuotaGroups(
              quotaGroups,
              [],
              detCached.availableModels,
              [],
              Boolean(detCached.hasArgonAccess),
              cfg
            )
          : mergeNativeCatalogIntoPersonalModels(
              detCached.availableModels,
              Boolean(detCached.hasArgonAccess),
              Boolean(detCached.isPaidProOrUltra),
              cfg
            );
        detCached.availableModels = availableModels;
        if (cfg.accounts[detectedChannelId].cachedQuotaByPool?.[activePool]) {
          cfg.accounts[detectedChannelId].cachedQuotaByPool[activePool].availableModels = availableModels;
        }
      }
    }
  }
  if (activeChannelId && activeChannelId !== detectedChannelId && cfg.accounts[activeChannelId]) {
    const activeIsGcp = Boolean(cfg.accounts[activeChannelId].gcpProjectId || cfg.accounts[activeChannelId].channelType === "gcp");
    if (!activeIsGcp && isValidPersonalSnapshot(cfg.accounts[activeChannelId].cachedQuotaByPool?.[activePool])) {
      cfg.accounts[activeChannelId].cachedQuota = cfg.accounts[activeChannelId].cachedQuotaByPool[activePool];
    }
    const cachedPool = cfg.accounts[activeChannelId].cachedQuota?.pool || cfg.accounts[activeChannelId].cachedQuota?.quotaPool || "";
    const activeSnapValid = activeIsGcp
      ? Boolean(cfg.accounts[activeChannelId].cachedQuota?.availableModels?.length)
      : isValidPersonalSnapshot(cfg.accounts[activeChannelId].cachedQuota);
    if (
      !skipPersonalProbe &&
      (forceWinCred ||
        !activeSnapValid ||
        (!activeIsGcp && ((cachedPool && cachedPool !== activePool) || !cfg.accounts[activeChannelId].companionProjectId)))
    ) {
      await probeChannelQuotaSnapshot(activeChannelId).catch(() => {});
      const freshCfg = readRelayConfig();
      const freshActive = freshCfg?.accounts?.[activeChannelId];
      if (freshActive) {
        if (freshActive.companionProjectId) {
          cfg.accounts[activeChannelId].companionProjectId = freshActive.companionProjectId;
        }
        if (freshActive.cachedQuotaByPool) {
          cfg.accounts[activeChannelId].cachedQuotaByPool = freshActive.cachedQuotaByPool;
        }
        if (freshActive.tierCode) cfg.accounts[activeChannelId].tierCode = freshActive.tierCode;
        if (freshActive.tierName) cfg.accounts[activeChannelId].tierName = freshActive.tierName;
        if (freshActive.tierSubCode) cfg.accounts[activeChannelId].tierSubCode = freshActive.tierSubCode;
        if (typeof freshActive.paidProRestricted === "boolean") {
          cfg.accounts[activeChannelId].paidProRestricted = freshActive.paidProRestricted;
        }
        if (freshActive.tierConfirmed) cfg.accounts[activeChannelId].tierConfirmed = true;
        if (freshActive.tierRaw) cfg.accounts[activeChannelId].tierRaw = freshActive.tierRaw;
        if (freshActive.lastProbeError) {
          cfg.accounts[activeChannelId].lastProbeError = freshActive.lastProbeError;
        } else {
          delete cfg.accounts[activeChannelId].lastProbeError;
        }
        const activeProbed = (!activeIsGcp && freshActive.cachedQuotaByPool?.[activePool]) || freshActive.cachedQuota;
        if (activeProbed) {
          cfg.accounts[activeChannelId].cachedQuota = activeProbed;
        }
      }
    }
  }
  syncPersonalSubTiers(cfg);
  const activeAccObj = activeChannelId ? cfg.accounts[activeChannelId] : null;
  const displayAccount = activeAccObj
    ? {
        email: activeAccObj.email,
        name: activeName,
        tierCode: activeAccObj.tierCode || activeAccObj.cachedQuota?.tierCode || liveTierInfo.tierCode,
        tierSubCode: activeAccObj.tierSubCode || activeAccObj.cachedQuota?.tierSubCode || "",
        paidProRestricted: typeof activeAccObj.paidProRestricted === "boolean"
          ? activeAccObj.paidProRestricted
          : activeAccObj.cachedQuota?.paidProRestricted,
        tierName: activeAccObj.tierName || activeTierName,
        tierId: activeTierId,
        gcpProjectId: activeAccObj.gcpProjectId || "",
        gcpBillingMode: activeAccObj.gcpBillingMode || "",
        gcpLocation: activeAccObj.gcpLocation || "",
        channelId: activeChannelId
      }
    : {
        email: activeEmail,
        name: activeName,
        tierCode: liveTierInfo.tierCode,
        tierSubCode: liveTierInfo.tierSubCode || "",
        paidProRestricted: liveTierInfo.paidProRestricted,
        tierName: activeTierName,
        tierId: activeTierId,
        gcpProjectId: activeGcpProject,
        gcpBillingMode: activeGcpBillingMode,
        gcpLocation: activeGcpLocation,
        channelId: activeChannelId
      };
  const displayModels = (activeAccObj && activeChannelId !== detectedChannelId && activeAccObj.cachedQuota?.availableModels?.length > 0)
    ? activeAccObj.cachedQuota.availableModels
    : (availableModels.length > 0 ? availableModels : (activeAccObj?.cachedQuota?.availableModels || []));
  const displayQuotaGroups = (activeAccObj && activeChannelId !== detectedChannelId && activeAccObj.cachedQuota?.quotaGroups)
    ? activeAccObj.cachedQuota.quotaGroups
    : quotaGroups;
  writeRelayConfig(cfg);

  const channelList = Object.values(cfg.accounts || {})
    .map(({ storedToken, ...rest }) => ({
      ...rest,
      tokenExpiry: storedToken?.token?.expiry || null
    }))
    .sort((a, b) => {
      if (a.email !== b.email) return a.email.localeCompare(b.email);
      if (a.channelType !== b.channelType) return a.channelType === "personal" ? -1 : 1;
      return (a.gcpProjectId || "").localeCompare(b.gcpProjectId || "");
    });

  const telemetry = await computeSessionTelemetrySnapshot(cfg, ctx, Boolean(displayAccount?.gcpProjectId));
  const instanceStatus = inspectActiveFieldInstances(cfg, ctx);

  return {
    lsOnline: Boolean(ls && userStatusResp),
    lsPid: ls?.pid || 0,
    lsPort: ls?.port || 0,
    clientVersion: getDetectedClientVersion(ctx.lsLogFile),
    personalQuotaPool: getActivePersonalQuotaPool(cfg),
    cloudCodeProxyMode: instMeta?.cloudCodeProxyMode || cfg.__meta__?.cloudCodeProxyMode || "",
    cloudCodeProxyUrl: instMeta?.cloudCodeProxyUrl || cfg.__meta__?.cloudCodeProxyUrl || "",
    lastProxyHit: cfg.__meta__?.lastProxyHit || null,
    lastProxyError: cfg.__meta__?.lastProxyError || null,
    recentProxyErrors: Array.isArray(cfg.__meta__?.recentProxyErrors) ? cfg.__meta__.recentProxyErrors : [],
    instance: instanceStatus,
    activeAccount: displayAccount,
    availableModels: displayModels,
    quotaGroups: displayQuotaGroups,
    accounts: channelList,
    oauthEmails: Object.keys(cfg.__meta__?.oauthTokensByEmail || {}),
    gcpProjects: cfg.gcpProjects || [],
    routing: cfg.routing || {},
    oauthPending: hasActiveOAuthSession(),
    telemetry,
    hostAppearance: readHostAppearanceFromConfig()
  };
}

export async function switchPersonalQuotaPool(targetPool) {
  const pool = normalizePersonalQuotaPool(targetPool);
  const cfg = readRelayConfig();
  if (!cfg.routing || typeof cfg.routing !== "object") {
    cfg.routing = {};
  }
  cfg.routing.personalQuotaPool = pool;
  cfg.routing.updatedAt = Date.now();
  normalizeAccountChannels(cfg);
  writeRelayConfig(cfg);

  const missingPoolIds = Object.values(cfg.accounts || {})
    .filter((acc) => {
      if (!acc || acc.channelType === "gcp" || acc.gcpProjectId) return false;
      const snap = acc.cachedQuotaByPool?.[pool];
      return !(snap?.quotaGroups?.length > 0 || (snap?.probedVia === "cloudcode_http" && snap?.availableModels?.length > 0));
    })
    .map((acc) => acc.id);
  for (const cid of missingPoolIds) {
    await probeChannelQuotaSnapshot(cid).catch(() => {});
  }
  return { personalQuotaPool: pool };
}

export async function switchBillingProjectInstant(projectId, opts = {}) {
  const ls = discoverLanguageServer(false) || discoverLanguageServer(true);
  const cleanId = (projectId || "").trim();
  const cfg = readRelayConfig();
  normalizeAccountChannels(cfg);
  const ctx = resolveCurrentInstanceContext();
  const fieldStatus = inspectActiveFieldInstances(cfg, ctx);
  if (cleanId && fieldStatus.otherGcpInstance) {
    throw new Error(`GCP 通道已在另一实例 (${fieldStatus.otherGcpInstance.email}) 运行中，当前实例固定为个人通道（可启用其他个人账号或使用算力路由）`);
  }
  if (!cleanId && fieldStatus.otherPersonalInstance) {
    throw new Error(`个人通道已在另一实例 (${fieldStatus.otherPersonalInstance.email}) 运行中，当前实例固定为 GCP 通道（可启用其他 GCP 通道或使用算力路由）`);
  }

  const instMeta = getInstanceMeta(cfg, ctx);
  const prevChannelId = String(instMeta.activeChannelId || (!ctx.isIsolatedInstance ? cfg.__meta__?.activeChannelId : "") || "").trim();
  const liveCred = readInstanceToken(ctx, true);
  const activeEmail = String(
    instMeta?.activeEmail ||
    liveCred?.id_token_email ||
    (!ctx.isIsolatedInstance ? cfg.__meta__?.activeEmail : "") ||
    ""
  ).trim();
  const cred = (liveCred && (!activeEmail || liveCred.id_token_email === activeEmail))
    ? liveCred
    : (findStoredTokenForEmail(cfg, activeEmail, Boolean(cleanId)) || liveCred);
  const existingGcp = cleanId && activeEmail ? cfg.accounts[`${activeEmail}#gcp:${cleanId}`] : null;
  const gcpBillingMode = cleanId
    ? (opts.gcpBillingMode || existingGcp?.gcpBillingMode || "agent_platform")
    : "";
  const gcpLocation = cleanId
    ? (["global", "us", "eu"].includes(opts.gcpLocation) ? opts.gcpLocation : (existingGcp?.gcpLocation || "global"))
    : "";
  const location = cleanId ? (gcpBillingMode === "agent_platform" ? gcpLocation : "") : "";

  if (cred) {
    const cleanedCred = buildCleanChannelToken(cred, cleanId, location, false, gcpBillingMode);
    if (ctx.isIsolatedInstance && ctx.userDataDir) {
      writeInstanceTokenFile(ctx.userDataDir, cleanedCred);
    } else {
      writeWinCredToken(cleanedCred);
    }
    syncInstanceAppStorage(
      ctx.userDataDir,
      activeEmail,
      Boolean(cleanId),
      Boolean(ctx.isIsolatedInstance),
      cleanId,
      gcpBillingMode,
      gcpLocation
    );
    syncInstanceStateVscdb(ctx.userDataDir, cleanedCred, activeEmail, cleanId, prevChannelId);
  }

  instMeta.lastAppliedGcpProject = cleanId;
  instMeta.lastAppliedGcpLocation = location;
  if (activeEmail) {
    instMeta.activeChannelId = cleanId ? `${activeEmail}#gcp:${cleanId}` : `${activeEmail}#personal`;
  }
  if (!ctx.isIsolatedInstance) {
    cfg.__meta__.lastAppliedGcpProject = cleanId;
    cfg.__meta__.lastAppliedGcpLocation = location;
    if (activeEmail) {
      cfg.__meta__.activeChannelId = cleanId ? `${activeEmail}#gcp:${cleanId}` : `${activeEmail}#personal`;
    }
  }

  if (cleanId && activeEmail) {
    if (!cfg.gcpProjects.includes(cleanId)) {
      cfg.gcpProjects.push(cleanId);
    }
    const gcpKey = `${activeEmail}#gcp:${cleanId}`;
    const existing = cfg.accounts[gcpKey];
    const baseToken = findStoredTokenForEmail(cfg, activeEmail, true) || cred;
    const syncedStoredTok = baseToken
      ? buildCleanChannelToken(baseToken, cleanId, location, false, gcpBillingMode)
      : (existing?.storedToken || null);
    cfg.accounts[gcpKey] = {
      ...existing,
      id: gcpKey,
      alias: existing?.alias || `${activeEmail} (${cleanId})`,
      email: activeEmail,
      channelType: "gcp",
      tierName: gcpBillingMode === "gemini_enterprise" ? "Gemini Enterprise" : "Agent Platform",
      gcpProjectId: cleanId,
      gcpBillingMode,
      gcpLocation,
      gcpConfigUpdatedAt: Date.now(),
      projectName: existing?.projectName || cleanId,
      savedAt: existing?.savedAt || new Date().toISOString(),
      storedToken: syncedStoredTok
    };
    if (syncedStoredTok) {
      if (!cfg.__meta__.channelTokensById || typeof cfg.__meta__.channelTokensById !== "object") {
        cfg.__meta__.channelTokensById = {};
      }
      cfg.__meta__.channelTokensById[gcpKey] = JSON.parse(JSON.stringify(syncedStoredTok));
      if (!cfg.__meta__.gcpOAuthTokensByEmail || typeof cfg.__meta__.gcpOAuthTokensByEmail !== "object") {
        cfg.__meta__.gcpOAuthTokensByEmail = {};
      }
      cfg.__meta__.gcpOAuthTokensByEmail[activeEmail] = JSON.parse(JSON.stringify(syncedStoredTok));
    }
  }
  writeRelayConfig(cfg);

  if (ls) {
    // 1:1 对齐客户端原生设置接口，实时写入内存 UserConfig.userSettings.gcpRegion 并广播持久化
    await callLsRpc(ls, "JetboxWriteState", {
      userConfig: { userSettings: { gcpRegion: location || "" } }
    }).catch(() => {});
    if (cleanId) {
      try {
        await callLsRpc(ls, "ValidateProject", { projectId: cleanId, location });
      } catch {
        try {
          await callLsRpc(ls, "ValidateProject", { projectId: cleanId });
        } catch {}
      }
    } else {
      await callLsRpc(ls, "ValidateProject", { projectId: "", location: "" }).catch(() => {});
    }
  }

  return { projectId: cleanId, gcpBillingMode, gcpLocation };
}

export async function switchActiveGoogleAccount(accountId, opts = {}) {
  const rawId = String(accountId || "").trim();
  if (rawId.startsWith("ephemeral:")) {
    return routeChannelEphemeral(rawId.slice(10).trim());
  }
  if (rawId.startsWith("launch_instance:")) {
    return launchIsolatedAntigravityInstance(rawId.slice(16).trim());
  }
  const cfg = readRelayConfig();
  normalizeAccountChannels(cfg);
  const ctx = resolveCurrentInstanceContext();
  const instMeta = getInstanceMeta(cfg, ctx);
  const target = cfg.accounts?.[rawId];
  if (!target) {
    throw new Error(`未找到通道快照: ${rawId}`);
  }

  const prevIsGcp = Boolean(instMeta.lastAppliedGcpProject || (!ctx.isIsolatedInstance && cfg.__meta__?.lastAppliedGcpProject));
  const targetProject = (target.gcpProjectId || "").trim();
  const nextIsGcp = Boolean(targetProject);
  const isCrossChannel = prevIsGcp !== nextIsGcp;

  const fieldStatus = inspectActiveFieldInstances(cfg, ctx);
  if (isCrossChannel) {
    if (nextIsGcp && fieldStatus.otherGcpInstance) {
      throw new Error(`GCP 通道已在另一实例 (${fieldStatus.otherGcpInstance.email}) 运行中，当前实例固定为个人通道（可启用其他个人账号或配置算力路由）`);
    }
    if (!nextIsGcp && fieldStatus.otherPersonalInstance) {
      throw new Error(`个人通道已在另一实例 (${fieldStatus.otherPersonalInstance.email}) 运行中，当前实例固定为 GCP 通道（可启用其他 GCP 通道或配置算力路由）`);
    }
  }

  const targetBillingMode = targetProject ? (target.gcpBillingMode || "agent_platform") : "";
  const targetLocation = targetProject
    ? (targetBillingMode === "agent_platform" ? (target.gcpLocation || "global") : "")
    : "";

  const rawBaseToken =
    cfg.__meta__?.channelTokensById?.[target.id] ||
    target.storedToken ||
    findStoredTokenForEmail(cfg, target.email, Boolean(targetProject));
  if (!rawBaseToken) {
    throw new Error(`未找到账号 ${target.email} 的凭据快照`);
  }
  const baseToken = JSON.parse(JSON.stringify(rawBaseToken));

  const expiryMs = baseToken.token?.expiry ? Date.parse(baseToken.token.expiry) : 0;
  const hasFreshAccessToken = Boolean(
    baseToken.token?.access_token &&
    Number.isFinite(expiryMs) &&
    expiryMs - Date.now() > 120000
  );
  if (baseToken.token?.refresh_token && !hasFreshAccessToken) {
    try {
      const rt = baseToken.token.refresh_token;
      const refreshed = await refreshOAuthAccessToken(rt);
      if (refreshed && refreshed.access_token) {
        const newExpiry = new Date(Date.now() + (refreshed.expires_in || 3599) * 1000).toISOString();
        baseToken.token.access_token = refreshed.access_token;
        baseToken.token.refreshedForRt = rt;
        baseToken.token.expiry = newExpiry;
        target.authExpired = false;
      }
    } catch (err) {
      if (err && err.isAuthExpired) {
        target.authExpired = true;
        writeRelayConfig(cfg);
        startIsolatedOAuthFlow({
          channelType: targetProject ? "gcp" : "personal",
          gcpProjectId: targetProject,
          gcpBillingMode: targetBillingMode || "agent_platform",
          gcpLocation: targetLocation || "global",
          loginHint: target.email
        }).catch(() => {});
        throw new Error(`账号 ${target.email} 授权凭据已过期，已自动在浏览器拉起该账号重新登录，请完成授权后再点击启用`);
      }
    }
  }

  const currentLs = discoverLanguageServer(false);
  const hasPersonalRouting = hasActivePersonalRoutingConfig(cfg);
  const desiredProxyMode = (!targetProject && hasPersonalRouting) ? "local_proxy" : "direct";
  const localProxyUrl = getActiveCloudCodeProxyUrl(cfg);
  const directUpstreamUrl = targetProject
    ? "https://cloudcode-pa.googleapis.com"
    : "https://daily-cloudcode-pa.googleapis.com";
  const targetUrl = desiredProxyMode === "local_proxy" ? localProxyUrl : directUpstreamUrl;

  const tokenToWrite = buildCleanChannelToken(baseToken, targetProject, targetLocation, true, targetBillingMode);
  target.storedToken = tokenToWrite;
  if (!cfg.__meta__.channelTokensById || typeof cfg.__meta__.channelTokensById !== "object") {
    cfg.__meta__.channelTokensById = {};
  }
  cfg.__meta__.channelTokensById[target.id] = JSON.parse(JSON.stringify(tokenToWrite));

  const nowTs = Date.now();
  const prevChannelId = String(
    instMeta.activeChannelId ||
    (!ctx.isIsolatedInstance ? cfg.__meta__?.activeChannelId : "") ||
    ""
  ).trim();
  instMeta.activeChannelId = target.id;
  instMeta.activeEmail = target.email;
  instMeta.lastAppliedGcpProject = targetProject;
  instMeta.switchedAt = nowTs;
  instMeta.switchedViaPanel = true;
  if (ctx.isIsolatedInstance && ctx.userDataDir) {
    const updatedDesc = {
      ...(ctx.descriptor || {}),
      instanceId: ctx.instanceId,
      activeChannelId: target.id,
      email: target.email,
      gcpProjectId: targetProject,
      userDataDir: ctx.userDataDir,
      launchedAt: instMeta.seededLaunchAt || nowTs,
      switchedAt: nowTs
    };
    writeInstanceDescriptor(ctx.userDataDir, updatedDesc);
    ctx.descriptor = updatedDesc;
  } else {
    cfg.__meta__.activeChannelId = target.id;
    cfg.__meta__.activeEmail = target.email;
    cfg.__meta__.lastAppliedGcpProject = targetProject;
  }

  instMeta.cloudCodeProxyMode = desiredProxyMode;
  instMeta.cloudCodeProxyUrl = targetUrl;
  instMeta.lastRoutedChannelId = target.id;
  if (!ctx.isIsolatedInstance) {
    cfg.__meta__.cloudCodeProxyMode = instMeta.cloudCodeProxyMode;
    cfg.__meta__.cloudCodeProxyUrl = instMeta.cloudCodeProxyUrl;
    cfg.__meta__.lastRoutedChannelId = target.id;
  }
  cfg.__meta__.convLastChannelMap = {};
  writeRelayConfig(cfg);

  const shouldScrub = Boolean(isCrossChannel || opts.scrubSignatures === true);
  const currentActiveConvId = String(opts.conversationId || instMeta.lastActiveConvId || cfg.__meta__?.lastActiveConvId || "").trim();
  let scrubbedCount = 0;

  const restartCtx = { ...ctx };
  const restartPlan = prepareAntigravityRestartPlan(restartCtx, {
    tokenObj: tokenToWrite,
    email: target.email,
    gcpProjectId: targetProject,
    gcpBillingMode: targetBillingMode,
    gcpLocation: targetLocation || "global",
    prevChannelId,
    targetChannelId: target.id,
    scrubConvId: shouldScrub ? currentActiveConvId : "",
    lsPid: Number(currentLs?.pid || 0)
  });

  if (!restartPlan.canRestartProcess) {
    syncInstanceAppStorage(
      ctx.userDataDir,
      target.email,
      Boolean(targetProject),
      Boolean(ctx.isIsolatedInstance),
      targetProject,
      targetBillingMode,
      targetLocation
    );
    syncInstanceStateVscdb(
      ctx.userDataDir,
      tokenToWrite,
      target.email,
      targetProject,
      prevChannelId
    );
    if (ctx.isIsolatedInstance && ctx.userDataDir) {
      writeInstanceTokenFile(ctx.userDataDir, tokenToWrite);
    } else {
      writeWinCredToken(tokenToWrite);
    }
    if (shouldScrub && currentActiveConvId) {
      const scrubbedIds = await scrubRecentConversationsSignatures(currentLs, {
        mode: "current",
        conversationId: currentActiveConvId,
        activeIsGcp: nextIsGcp
      }).catch(() => []);
      scrubbedCount = Array.isArray(scrubbedIds) ? scrubbedIds.length : 0;
    }
  }

  const triggerRestart = async () => {
    const ok = await launchPreparedRestartPlan(restartPlan);
    if (!ok) {
      throw new Error("启动 Antigravity 重启脚本失败");
    }
    return ok;
  };

  if (!opts.deferRestart) {
    await triggerRestart();
  }

  return {
    switchedTo: target.email,
    gcpProjectId: targetProject,
    channelId: target.id,
    isCrossChannel,
    scrubbedSignatures: shouldScrub,
    scrubbedCount,
    restarting: Boolean(restartPlan.canRestartProcess),
    instant: !restartPlan.canRestartProcess,
    ...(opts.deferRestart ? { triggerRestart } : {})
  };
}
