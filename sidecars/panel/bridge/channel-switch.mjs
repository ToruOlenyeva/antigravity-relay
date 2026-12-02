// GCP 通道卡片维护、配额池切换、即时切项目与主账号/通道四重同步切换动作

import {
  readRelayConfig,
  writeRelayConfig,
  resolveCurrentInstanceContext,
  writeInstanceDescriptor,
  getInstanceMeta
} from "../store.mjs";
import {
  readWinCredToken,
  writeWinCredToken,
  writeInstanceTokenFile,
  readInstanceToken,
  syncInstanceAppStorage,
  syncInstanceStateVscdb,
  buildCleanChannelToken,
  inspectActiveFieldInstances,
  discoverLanguageServer,
  callLsRpc,
  refreshOAuthAccessToken
} from "./wincred-ls.mjs";
import {
  AGENT_PLATFORM_DEFAULT_MODELS,
  normalizeAccountChannels,
  findStoredTokenForEmail,
  probeChannelQuotaSnapshot,
  normalizePersonalQuotaPool
} from "./quota-probe.mjs";
import {
  hasActivePersonalRoutingConfig,
  getActiveCloudCodeProxyUrl,
  routeChannelEphemeral
} from "./cloudcode-proxy.mjs";
import { scrubRecentConversationsSignatures } from "./signature-scrub.mjs";
import {
  launchIsolatedAntigravityInstance,
  prepareAntigravityRestartPlan,
  launchPreparedRestartPlan,
  startIsolatedOAuthFlow
} from "./oauth-launcher.mjs";
import { addOrUpdatePersonalChannelCard } from "./channel-catalog.mjs";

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
