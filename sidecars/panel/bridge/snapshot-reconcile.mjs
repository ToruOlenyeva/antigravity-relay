// 宿主外观配置读取、实时凭据回填与模型/配额快照对账模块

import fs from "node:fs";
import path from "node:path";
import {
  HOME_DIR,
  APP_STORAGE_FILE,
  readRelayConfig
} from "../store.mjs";
import { buildCleanChannelToken } from "./wincred-ls.mjs";
import {
  isLegacyDeprecatedModel,
  stripModelVariantSuffix,
  isGcpOnlyModel,
  isArgonGatedLabelOrId,
  isModelEntryRestrictedOrSunset,
  detectPersonalAccountTier,
  syncPersonalSubTiers,
  buildProModelsFromQuotaGroups,
  isValidOfficialQuotaGroup,
  findStoredTokenForEmail,
  isOrchestratorModelLabelOrId,
  learnModelsFromLsClientConfigs,
  mergeNativeCatalogIntoPersonalModels,
  probeChannelQuotaSnapshot,
  getActivePersonalQuotaPool
} from "./quota-probe.mjs";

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

export function syncLiveCredentialsToConfig({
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
}) {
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
}

export async function reconcileLiveModelsAndQuotas({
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
}) {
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
      (detCachedPool && detCachedPool !== activePool)
    );
    if (needsDetProbe) {
      await probeChannelQuotaSnapshot(detectedChannelId, { background: !forceWinCred }).catch(() => {});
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
      const liveLsQuotaGroups = (lsModeMatches && Array.isArray(quotaGroups) && quotaGroups.length > 0) ? quotaGroups : [];
      const probeSucceeded = Boolean(!freshAcc?.lastProbeError && isValidPersonalSnapshot(probed));
      if (probeSucceeded) {
        const probedGroups = Array.isArray(probed.quotaGroups) ? probed.quotaGroups : [];
        if (probedGroups.length > 0) {
          quotaGroups = probedGroups;
        } else if (liveLsQuotaGroups.length > 0) {
          quotaGroups = liveLsQuotaGroups;
          probed.quotaGroups = liveLsQuotaGroups;
          if (cfg.accounts[detectedChannelId].cachedQuotaByPool?.[activePool]) {
            cfg.accounts[detectedChannelId].cachedQuotaByPool[activePool].quotaGroups = liveLsQuotaGroups;
          }
        } else {
          quotaGroups = [];
        }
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
      const cachedHasGroups = Boolean(Array.isArray(detCached.quotaGroups) && detCached.quotaGroups.length > 0);
      const cachedUpdated = Number(detCached?.updatedAt || 0);
      const preferCachedOverLs = Boolean(
        !liveLsHasGroups ||
        (cachedHasGroups && skipPersonalProbe && cachedUpdated > 0 && (Date.now() - cachedUpdated) < 15000)
      );
      if (preferCachedOverLs) {
        quotaGroups = cachedHasGroups ? detCached.quotaGroups : [];
      } else {
        // 本地 language_server RPC 已有最新实时分组额度时保留实时值并回写内存快照（同时自愈 cachedQuotaByPool）
        const groupsChanged = !detCached.updatedAt || JSON.stringify(detCached.quotaGroups || []) !== JSON.stringify(quotaGroups);
        const nextUpdatedAt = groupsChanged ? Date.now() : (detCached.updatedAt || Date.now());
        detCached.quotaGroups = quotaGroups;
        detCached.updatedAt = nextUpdatedAt;
        if (cfg.accounts[detectedChannelId].cachedQuotaByPool?.[activePool]) {
          cfg.accounts[detectedChannelId].cachedQuotaByPool[activePool].quotaGroups = quotaGroups;
          cfg.accounts[detectedChannelId].cachedQuotaByPool[activePool].updatedAt = nextUpdatedAt;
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
        (!activeIsGcp && cachedPool && cachedPool !== activePool))
    ) {
      await probeChannelQuotaSnapshot(activeChannelId, { background: !forceWinCred }).catch(() => {});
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
  return {
    availableModels,
    quotaGroups,
    detectedChannelId,
    activeChannelId,
    liveTierInfo
  };
}
