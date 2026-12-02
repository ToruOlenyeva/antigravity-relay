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
import {
  addOrUpdateGcpChannelCard,
  switchPersonalQuotaPool,
  switchBillingProjectInstant,
  switchActiveGoogleAccount
} from "./bridge/channel-switch.mjs";
import {
  readHostAppearanceFromConfig,
  syncLiveCredentialsToConfig,
  reconcileLiveModelsAndQuotas
} from "./bridge/snapshot-reconcile.mjs";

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
  addOrUpdatePersonalChannelCard,
  readHostAppearanceFromConfig,
  addOrUpdateGcpChannelCard,
  switchPersonalQuotaPool,
  switchBillingProjectInstant,
  switchActiveGoogleAccount
};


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


  syncLiveCredentialsToConfig({
    cfg,
    cred,
    credEmail,
    credPid,
    isLiveGcp,
    activeEmail,
    activeGcpProject,
    activeGcpBillingMode,
    activeGcpLocation,
    activeTierName,
    nativeConfigIsNewer,
    validCfgRegion,
    validCardLoc,
    cfgRegionInfo
  });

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

  const {
    availableModels,
    quotaGroups,
    detectedChannelId,
    activeChannelId,
    liveTierInfo
  } = await reconcileLiveModelsAndQuotas({
    cfg,
    ctx,
    instMeta,
    lsEmail,
    activeEmail,
    activeGcpProject,
    activeGcpBillingMode,
    clientModelConfigs,
    quotaSummaryResp,
    logPid,
    tierIndicatesGcp,
    rawTierName,
    activeTierId,
    activeTierName,
    skipPersonalProbe,
    forceWinCred
  });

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
