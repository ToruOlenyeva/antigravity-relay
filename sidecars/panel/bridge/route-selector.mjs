import {
  readRelayConfig,
  writeRelayConfig
} from "../store.mjs";
import {
  refreshOAuthAccessToken,
  buildLoadCodeAssistMetadata,
  buildCleanChannelToken
} from "./wincred-ls.mjs";
import {
  findStoredTokenForEmail,
  callCloudCodeApi,
  isDowngradedConsumerPoolProject,
  resolvePersonalCompanionProjectId,
  getCloudCodeHostnameForPool,
  stripModelVariantSuffix,
  canonicalizeModelFamilyForMatch,
  isSameModelFamily,
  deriveCloudCodeSlugFromLabel,
  findQuotaGroupForModel,
  isGuessedOrchestratorSlug,
  isOrchestratorModelLabelOrId,
  resolveUnderlyingModelFamilyForOrchestrator,
  isArgonGatedLabelOrId,
  getPersonalAccountTierKey,
  parseTierRouteSpec,
  getActiveQuotaExhaustedEntry
} from "./quota-probe.mjs";

export { parseTierRouteSpec };

const GCP_SIG_BIN_MAGIC = Buffer.from([0x01, 0x8f, 0x3d, 0x6b, 0x5f]);

export function isGcpThoughtSignature(sigVal) {
  if (typeof sigVal !== "string") return false;
  const s = sigVal.trim();
  if (!s) return false;
  if (s.includes("AY89a18") || s.includes("IDxACGAIqQ") || s.includes("CA8QAhgCKk")) {
    return true;
  }
  try {
    const buf = Buffer.from(s, "base64");
    if (buf.length >= 5 && buf.includes(GCP_SIG_BIN_MAGIC)) return true;
  } catch {}
  return false;
}

export function stripThoughtSignaturesFromJson(node, opts = {}) {
  if (!node || typeof node !== "object") return 0;
  const onlyGcpSignatures = Boolean(opts?.onlyGcpSignatures);
  let count = 0;
  if (Array.isArray(node)) {
    for (const item of node) {
      count += stripThoughtSignaturesFromJson(item, opts);
    }
    return count;
  }
  let strippedHere = false;
  for (const key of Object.keys(node)) {
    if (key === "thoughtSignature" || key === "thought_signature") {
      if (!onlyGcpSignatures || isGcpThoughtSignature(node[key])) {
        delete node[key];
        strippedHere = true;
        count++;
      }
    } else if (node[key] && typeof node[key] === "object") {
      const subCount = stripThoughtSignaturesFromJson(node[key], opts);
      count += subCount;
      if (subCount > 0 && key === "parts" && Array.isArray(node.parts)) {
        const filteredParts = node.parts.filter((p) => {
          if (!p || typeof p !== "object" || Array.isArray(p)) return true;
          const keys = Object.keys(p);
          if (keys.length === 0) return false;
          if (keys.length === 1 && keys[0] === "thought" && p.thought === true) return false;
          return true;
        });
        node.parts = filteredParts.length > 0 ? filteredParts : [{ text: "..." }];
      }
    }
  }
  if (strippedHere && (!node.text || String(node.text).trim() === "")) {
    const remainingKeys = Object.keys(node).filter((k) => k !== "thought");
    if (remainingKeys.length === 0) {
      delete node.thought;
    }
  }
  return count;
}

export function resolveBaseModelFamilyFromId(rawModelStr, cfg) {
  const s = String(rawModelStr || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  const unwrapOrch = (val) => {
    const clean = stripModelVariantSuffix(val);
    if (!clean) return "";
    if (isOrchestratorModelLabelOrId(clean)) {
      return resolveUnderlyingModelFamilyForOrchestrator(clean, cfg) || clean;
    }
    return clean;
  };
  if (isOrchestratorModelLabelOrId(s)) {
    const directOrch = resolveUnderlyingModelFamilyForOrchestrator(s, cfg);
    if (directOrch) return directOrch;
  }

  // 1. 优先从动态自学习注册表（随客户端版本自动更新）解析模型家族
  const dynReg = cfg?.__meta__?.dynamicModelRegistry;
  if (dynReg?.placeholderToFamily?.[lower]) {
    return unwrapOrch(dynReg.placeholderToFamily[lower]);
  }
  const strippedLower = stripModelVariantSuffix(s).toLowerCase();
  if (dynReg?.placeholderToFamily?.[strippedLower]) {
    return unwrapOrch(dynReg.placeholderToFamily[strippedLower]);
  }
  if (dynReg?.labelToSlug) {
    for (const [lbl, slug] of Object.entries(dynReg.labelToSlug)) {
      if (lbl === lower || String(slug || "").toLowerCase() === lower) {
        const fam = dynReg.placeholderToFamily?.[String(slug || "").toLowerCase()];
        if (fam) return unwrapOrch(fam);
      }
    }
  }

  // 2. 扫描 liveTierModels 与已收录账号的 availableModels 变体表
  const liveLists = Object.values(cfg?.__meta__?.liveTierModels || {});
  const accLists = Object.values(cfg?.accounts || {}).flatMap((acc) => [
    acc?.cachedQuota?.availableModels,
    acc?.cachedQuotaByPool?.daily?.availableModels,
    acc?.cachedQuotaByPool?.prod?.availableModels
  ]);
  for (const list of [...liveLists, ...accLists]) {
    for (const m of (list || [])) {
      const mLabel = unwrapOrch(m.modelId || m.label || "");
      if (!mLabel || isOrchestratorModelLabelOrId(mLabel)) continue;
      if (mLabel.toLowerCase() === lower || mLabel.toLowerCase() === strippedLower) return mLabel;
      if (Array.isArray(m.variantIds) && m.variantIds.some((v) => String(v).toLowerCase() === lower)) {
        return mLabel;
      }
    }
  }

  return unwrapOrch(s);
}

export function normalizeConsumerModelId(rawModelStr, cfg = null) {
  const s = String(rawModelStr || "").trim();
  if (!s) return s;
  const lower = s.toLowerCase();
  const isPlaceholderOrEnum = /^model_(placeholder|openai)_/i.test(s);
  const isRealWireSlug = /^[a-z0-9][a-z0-9._-]*$/.test(s) && !isPlaceholderOrEnum && !isGuessedOrchestratorSlug(s);

  // 1. 优先查询动态自学习注册表（随客户端版本与 GetUserStatus / fetchAvailableModels 实时同步）
  const activeCfg = cfg || (() => { try { return readRelayConfig(); } catch { return null; } })();
  const dynReg = activeCfg?.__meta__?.dynamicModelRegistry;
  const phMapped = dynReg?.placeholderToSlug?.[lower];
  if (phMapped && !isGuessedOrchestratorSlug(phMapped)) {
    return phMapped;
  }
  const lblMapped = dynReg?.labelToSlug?.[lower];
  if (lblMapped && !isGuessedOrchestratorSlug(lblMapped)) {
    return lblMapped;
  }

  // 若入参本身已经是合法真实云端 wire slug（非占位符、非旧猜测名），直接原样放行，绝不让 variantIds 反写篡改
  if (isRealWireSlug) {
    return s;
  }

  // 2. 若在已探测的 availableModels.variantIds 中同时存在 placeholder 与真实云端 slug，自动反查
  const liveLists = Object.values(activeCfg?.__meta__?.liveTierModels || {});
  const accLists = Object.values(activeCfg?.accounts || {}).flatMap((acc) => [
    acc?.cachedQuota?.availableModels,
    acc?.cachedQuotaByPool?.daily?.availableModels,
    acc?.cachedQuotaByPool?.prod?.availableModels
  ]);
  for (const list of [...liveLists, ...accLists]) {
    for (const m of (list || [])) {
      if (!Array.isArray(m.variantIds)) continue;
      if (m.variantIds.some((v) => String(v).toLowerCase() === lower)) {
        const realSlug = m.variantIds.find(
          (v) => /^[a-z0-9._-]+$/.test(String(v)) && !/^model_(placeholder|openai)_/i.test(String(v)) && !isGuessedOrchestratorSlug(String(v))
        );
        if (realSlug) return realSlug;
      }
    }
  }

  // 3. 若传入的是带空格或括号的展示名，动态按语义规则转成标准云端 slug
  if (/\s|\(/.test(s)) {
    return deriveCloudCodeSlugFromLabel(s);
  }

  return s;
}

export async function ensurePersonalCompanionProjectId(cfg, acc, accessToken, targetHostname = "cloudcode-pa.googleapis.com") {
  if (!acc) return "";
  const resolved = resolvePersonalCompanionProjectId(
    cfg,
    acc.email,
    acc.companionProjectId ||
      acc.cachedQuota?.companionProjectId ||
      acc.cachedQuotaByPool?.prod?.companionProjectId ||
      acc.cachedQuotaByPool?.daily?.companionProjectId ||
      ""
  );
  if (resolved && !isDowngradedConsumerPoolProject(resolved)) {
    if (acc.companionProjectId !== resolved) {
      acc.companionProjectId = resolved;
      writeRelayConfig(cfg);
    }
    return resolved;
  }
  if (!accessToken) return "";
  const hostCandidates = Array.from(
    new Set([targetHostname, "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"].filter(Boolean))
  );
  for (const host of hostCandidates) {
    try {
      const loadResp = await callCloudCodeApi(
        "/v1internal:loadCodeAssist",
        accessToken,
        {
          metadata: buildLoadCodeAssistMetadata()
        },
        {},
        host
      );
      if (loadResp.status === 200 && loadResp.data) {
        const pid = String(
          loadResp.data.cloudaicompanionProject?.id ||
          loadResp.data.cloudaicompanionProject ||
          ""
        ).trim();
        if (pid && !isDowngradedConsumerPoolProject(pid)) {
          const lockedPid = resolvePersonalCompanionProjectId(cfg, acc.email, pid);
          acc.companionProjectId = lockedPid;
          if (acc.cachedQuota && typeof acc.cachedQuota === "object") {
            acc.cachedQuota.companionProjectId = lockedPid;
          }
          if (acc.cachedQuotaByPool && typeof acc.cachedQuotaByPool === "object") {
            for (const pq of Object.values(acc.cachedQuotaByPool)) {
              if (pq && typeof pq === "object") pq.companionProjectId = lockedPid;
            }
          }
          writeRelayConfig(cfg);
          return lockedPid;
        }
      }
    } catch {}
  }
  return "";
}

const WEEK_PENALTY_MS = 7 * 24 * 3600 * 1000;

export function extractModelDualQuota(accOrQuota, matched, baseFamily) {
  const now = Date.now();
  const defaultWeeklyMs = now + WEEK_PENALTY_MS;
  const groups = Array.isArray(accOrQuota?.quotaGroups)
    ? accOrQuota.quotaGroups
    : (accOrQuota?.cachedQuota?.quotaGroups || []);
  const clean = String(baseFamily || matched?.label || matched?.modelId || "").toLowerCase();

  const grp = findQuotaGroupForModel(groups, clean, matched);

  const bks = grp?.buckets || [];
  const bWk = bks.find((b) => /weekly|7d/i.test(b.window || b.bucketId || ""));
  const b5h = bks.find((b) => /5h/i.test(b.window || b.bucketId || ""));

  const weeklyPct = Number(
    matched?.weeklyPct ?? bWk?.remainingPct ?? matched?.remainingPct ?? 100
  );
  const weeklyResetStr = matched?.weeklyResetTime || bWk?.resetTime || matched?.resetTime || "";
  const parsedWkMs = weeklyResetStr ? new Date(weeklyResetStr).getTime() : defaultWeeklyMs;
  const weeklyResetMs = Number.isFinite(parsedWkMs) && parsedWkMs > 0 ? parsedWkMs : defaultWeeklyMs;

  const fiveHourPct = Number(
    matched?.fiveHourPct ?? b5h?.remainingPct ?? weeklyPct
  );
  const fiveHourResetStr = matched?.fiveHourResetTime || b5h?.resetTime || weeklyResetStr;
  const parsed5hMs = fiveHourResetStr ? new Date(fiveHourResetStr).getTime() : weeklyResetMs;
  const fiveHourResetMs = Number.isFinite(parsed5hMs) && parsed5hMs > 0 ? parsed5hMs : weeklyResetMs;

  return {
    weeklyPct,
    weeklyResetMs,
    fiveHourPct,
    fiveHourResetMs
  };
}

export function hasActivePersonalRoutingConfig(_cfg) {
  return true;
}

const FALLBACK_TIER_ORDER = ["free", "plus", "pro_lite", "pro", "ultra"];

function getFallbackTierRank(acc) {
  const idx = FALLBACK_TIER_ORDER.indexOf(getPersonalAccountTierKey(acc));
  return idx >= 0 ? idx : FALLBACK_TIER_ORDER.length;
}

/**
 * 判断个人账号是否因凭据失效或账号级硬错误（如 401/403、需验证、无许可证、地区受限）被持续屏蔽。
 * @param {object|null} acc 个人账号对象
 * @param {number} [nowMs=Date.now()] 当前毫秒时间戳
 * @returns {boolean} 是否应从自动轮询与指定路由中屏蔽
 */
export function isPersonalAccountRouteBlocked(acc, nowMs = Date.now()) {
  if (!acc || acc.authExpired) return true;
  const blockedUntil = Number(acc.routeBlockedUntil || 0);
  if (blockedUntil > nowMs) return true;
  const err = acc.lastProbeError;
  if (!err || typeof err !== "object") return false;
  const status = Number(err.status || 0);
  const category = String(err.category || "").trim().toLowerCase();
  if (
    status === 401 ||
    status === 403 ||
    category === "age_verification_required" ||
    category === "validation_required" ||
    category === "license_3501" ||
    category === "auth_expired" ||
    category === "region_restricted"
  ) {
    return true;
  }
  const combined = `${err.reason || ""} ${err.apiStatus || ""} ${err.message || ""}`;
  return /#3501|valid license|RESTRICTED_AGE|VALIDATION_REQUIRED|verify your account|UNAUTHENTICATED|PERMISSION_DENIED|\b401\b|\b403\b/i.test(combined);
}

export function selectBestPersonalRouteCandidate(baseFamily, cfg, excludedIds = null, opts = null) {
  const accounts = Object.values(cfg?.accounts || {});
  const activeEmail = (cfg?.__meta__?.activeEmail || "").trim();
  const activeChannelId = activeEmail ? `${activeEmail}#personal` : "";
  const preferredPool = "daily";
  const poolsOrder = ["daily"];
  const thresholdPct = Number(cfg?.routing?.lowQuotaThresholdPct ?? 5);
  const targetLower = (baseFamily || "").toLowerCase();
  const excludeSet = excludedIds instanceof Set ? new Set(excludedIds) : new Set(Array.isArray(excludedIds) ? excludedIds : []);
  const excludeAccountId = String(opts?.excludeAccountId || "").trim();
  if (excludeAccountId) {
    excludeSet.add(excludeAccountId);
    excludeSet.add(`${excludeAccountId}@daily`);
    excludeSet.add(`${excludeAccountId}@prod`);
  }
  const preferredTierKey = String(opts?.preferredTierKey || "").trim().toLowerCase();
  const allowFallback = opts?.allowFallback !== false;
  const allowGroupFallback = Boolean(opts?.allowGroupFallback);
  const effectiveAllowGroupFallback =
    allowGroupFallback ||
    (Boolean(targetLower) && !isArgonGatedLabelOrId(baseFamily) && !isModelVisibleInAnyAccount(cfg, baseFamily, baseFamily));
  const nowMs = Date.now();

  const collectAndRank = (tierFilterKey = "", { preferLowerTier = false } = {}) => {
    const candidates = [];
    for (const acc of accounts) {
      const isGcp = acc.channelType === "gcp" || Boolean(acc.gcpProjectId);
      if (isGcp || acc.authExpired || excludeSet.has(acc.id) || isPersonalAccountRouteBlocked(acc, nowMs)) continue;
      if (tierFilterKey && getPersonalAccountTierKey(acc) !== tierFilterKey) continue;

      for (const poolKey of poolsOrder) {
        if (excludeSet.has(`${acc.id}@${poolKey}`)) continue;
        const poolQuota =
          acc.cachedQuotaByPool?.[poolKey] ||
          (poolKey === (acc.cachedQuota?.pool || acc.cachedQuota?.quotaPool || preferredPool) ? acc.cachedQuota : null);
        if (!poolQuota || typeof poolQuota !== "object") continue;

        const models = poolQuota.availableModels || [];
        const matched = models.find((m) => {
          const id = (m.modelId || m.label || "").toLowerCase();
          if (id === targetLower || isSameModelFamily(id, targetLower)) return true;
          return Array.isArray(m.variantIds) && m.variantIds.some((v) => {
            const vl = String(v).toLowerCase();
            return vl === targetLower || isSameModelFamily(vl, targetLower);
          });
        });
        if (!matched && targetLower) {
          if (!effectiveAllowGroupFallback) continue;
          const fallbackGroup = findQuotaGroupForModel(poolQuota.quotaGroups || [], targetLower, null);
          if (!fallbackGroup) continue;
        }
        if (getActiveQuotaExhaustedEntry(acc, baseFamily, matched)) continue;

        const dual = extractModelDualQuota(poolQuota, matched, baseFamily);
        if (dual.weeklyPct <= 0 || dual.fiveHourPct <= 0) continue;

        const weeklyLow = dual.weeklyPct <= thresholdPct;
        const effectiveWeeklyResetMs = dual.weeklyResetMs + (weeklyLow ? WEEK_PENALTY_MS : 0);
        const fiveHourAboveThreshold = dual.fiveHourPct > thresholdPct;

        candidates.push({
          acc,
          pool: poolKey,
          upstreamHostname: getCloudCodeHostnameForPool(poolKey, false),
          matched,
          tierRank: getFallbackTierRank(acc),
          weeklyPct: dual.weeklyPct,
          fiveHourPct: dual.fiveHourPct,
          fiveHourAboveThreshold,
          effectiveWeeklyResetMs,
          fiveHourResetMs: dual.fiveHourResetMs,
          isCurrentAcc: acc.id === activeChannelId,
          isPreferredPool: poolKey === preferredPool
        });
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (preferLowerTier && a.tierRank !== b.tierRank) {
        return a.tierRank - b.tierRank;
      }
      if (a.fiveHourAboveThreshold !== b.fiveHourAboveThreshold) {
        return a.fiveHourAboveThreshold ? -1 : 1;
      }
      if (Math.abs(a.effectiveWeeklyResetMs - b.effectiveWeeklyResetMs) > 120000) {
        return a.effectiveWeeklyResetMs - b.effectiveWeeklyResetMs;
      }
      if (Math.abs(a.fiveHourResetMs - b.fiveHourResetMs) > 60000) {
        return a.fiveHourResetMs - b.fiveHourResetMs;
      }
      if (a.isPreferredPool !== b.isPreferredPool) return a.isPreferredPool ? -1 : 1;
      if (a.isCurrentAcc !== b.isCurrentAcc) return a.isCurrentAcc ? -1 : 1;
      if (b.weeklyPct !== a.weeklyPct) return b.weeklyPct - a.weeklyPct;
      if (b.fiveHourPct !== a.fiveHourPct) return b.fiveHourPct - a.fiveHourPct;
      return 0;
    });
    return candidates[0];
  };

  if (preferredTierKey) {
    const matchedTierCand = collectAndRank(preferredTierKey);
    if (matchedTierCand) {
      return { ...matchedTierCand, matchedTier: true, fallbackUsed: false };
    }
    if (!allowFallback) return null;
    const fallbackCand = collectAndRank("", { preferLowerTier: true });
    return fallbackCand ? { ...fallbackCand, matchedTier: false, fallbackUsed: true } : null;
  }

  const best = collectAndRank("");
  return best ? { ...best, matchedTier: true, fallbackUsed: false } : null;
}

export function selectBestPersonalChannelForModel(baseFamily, cfg, excludedIds = null) {
  const best = selectBestPersonalRouteCandidate(baseFamily, cfg, excludedIds);
  return best ? best.acc : null;
}

/**
 * 解析指定个人账号的可用候选：若指定账号可用且有余量则直选；
 * 若已耗尽/受限且开启回退，按“同等级优先 → 其他等级兜底”顺序选出接替账号；
 * 若关闭回退且指定账号不可用，则返回 null。
 */
export function selectPinnedPersonalAccountCandidate(pinnedAcc, baseFamily, cfg, excludedIds = null, opts = null) {
  if (!pinnedAcc || pinnedAcc.channelType === "gcp" || pinnedAcc.gcpProjectId) return null;
  const allowFallback = opts?.allowFallback !== false;
  const explicitPool = String(opts?.explicitPool || "").trim();
  const defaultPool = "daily";
  const targetLower = String(baseFamily || "").toLowerCase();
  const exSet = excludedIds instanceof Set ? excludedIds : new Set(Array.isArray(excludedIds) ? excludedIds : []);
  const nowMs = Date.now();
  const isBlocked = isPersonalAccountRouteBlocked(pinnedAcc, nowMs);

  const checkPool = (poolKey) => {
    if (!poolKey || exSet.has(`${pinnedAcc.id}@${poolKey}`)) return null;
    const poolQuota =
      pinnedAcc.cachedQuotaByPool?.[poolKey] ||
      (poolKey === defaultPool ? pinnedAcc.cachedQuota : null);
    if (!poolQuota || typeof poolQuota !== "object") return null;
    const models = poolQuota.availableModels || [];
    const matched = models.find((m) => {
      const id = (m.modelId || m.label || "").toLowerCase();
      if (id === targetLower || isSameModelFamily(id, targetLower)) return true;
      return Array.isArray(m.variantIds) && m.variantIds.some((v) => {
        const vl = String(v).toLowerCase();
        return vl === targetLower || isSameModelFamily(vl, targetLower);
      });
    });
    if (!matched && targetLower) return null;
    if (getActiveQuotaExhaustedEntry(pinnedAcc, baseFamily, matched)) return null;
    const dual = extractModelDualQuota(poolQuota, matched, baseFamily);
    if (dual.weeklyPct <= 0 || dual.fiveHourPct <= 0) return null;
    return {
      acc: pinnedAcc,
      pool: poolKey,
      upstreamHostname: getCloudCodeHostnameForPool(poolKey, false),
      matched,
      weeklyPct: dual.weeklyPct,
      fiveHourPct: dual.fiveHourPct,
      pinnedMatched: true,
      fallbackUsed: false
    };
  };

  if (!isBlocked && !exSet.has(pinnedAcc.id)) {
    const chosenPool = explicitPool ? explicitPool : defaultPool;
    const primaryHit = checkPool(chosenPool);
    if (primaryHit) return primaryHit;
    if (!explicitPool) {
      const altPool = chosenPool === "prod" ? "daily" : "prod";
      const altHit = checkPool(altPool);
      if (altHit) return altHit;
    }
  }

  if (!allowFallback) return null;
  const pinnedTierKey = getPersonalAccountTierKey(pinnedAcc);
  const fb = selectBestPersonalRouteCandidate(
    baseFamily,
    cfg,
    exSet,
    {
      preferredTierKey: pinnedTierKey,
      allowFallback: true,
      excludeAccountId: pinnedAcc.id
    }
  );
  return fb ? { ...fb, pinnedMatched: false, fallbackUsed: true } : null;
}

const isGcpTokenObjForPersonal = (tok) =>
  Boolean(tok && (tok.project_id || tok.auth_method === "gcp" || tok.auth_method === "adc"));

export async function getValidPersonalAccessToken(cfg, targetAcc) {
  if (targetAcc && (targetAcc.channelType === "gcp" || targetAcc.gcpProjectId)) {
    return "";
  }
  const preferredStored = (targetAcc?.storedToken && !isGcpTokenObjForPersonal(targetAcc.storedToken))
    ? targetAcc.storedToken
    : null;
  const channelStored = (targetAcc?.id && cfg?.__meta__?.channelTokensById?.[targetAcc.id] && !isGcpTokenObjForPersonal(cfg.__meta__.channelTokensById[targetAcc.id]))
    ? cfg.__meta__.channelTokensById[targetAcc.id]
    : null;
  const baseToken = preferredStored || channelStored || findStoredTokenForEmail(cfg, targetAcc?.email, false);
  if (!baseToken || !baseToken.token || isGcpTokenObjForPersonal(baseToken)) return "";
  let accessToken = baseToken.token.access_token || "";
  const refreshToken = baseToken.token.refresh_token || "";
  const expiryStr = baseToken.token.expiry || "";
  const expiryMs = expiryStr ? new Date(expiryStr).getTime() : 0;
  const nowMs = Date.now();
  const isAlreadyExpired = !accessToken || (expiryMs > 0 && expiryMs <= nowMs + 15000);
  const isExpiringSoon = !accessToken || baseToken.token.refreshedForRt !== refreshToken || (expiryMs > 0 && expiryMs - nowMs < 300000);

  if (isExpiringSoon && refreshToken) {
    try {
      const refreshed = await refreshOAuthAccessToken(refreshToken);
      if (refreshed && refreshed.access_token) {
        accessToken = refreshed.access_token;
        const newExpiry = new Date(Date.now() + (refreshed.expires_in || 3599) * 1000).toISOString();
        baseToken.token.access_token = accessToken;
        baseToken.token.refreshedForRt = refreshToken;
        baseToken.token.expiry = newExpiry;
        const cleanTok = buildCleanChannelToken(baseToken, "", "", false);
        if (targetAcc) {
          targetAcc.authExpired = false;
          delete targetAcc.lastTokenRefreshError;
          targetAcc.storedToken = cleanTok;
          if (!cfg.__meta__.channelTokensById || typeof cfg.__meta__.channelTokensById !== "object") {
            cfg.__meta__.channelTokensById = {};
          }
          cfg.__meta__.channelTokensById[targetAcc.id] = JSON.parse(JSON.stringify(cleanTok));
        }
        if (targetAcc?.email) {
          if (!cfg.__meta__.oauthTokensByEmail || typeof cfg.__meta__.oauthTokensByEmail !== "object") {
            cfg.__meta__.oauthTokensByEmail = {};
          }
          cfg.__meta__.oauthTokensByEmail[targetAcc.email] = JSON.parse(JSON.stringify(cleanTok));
        }
        for (const item of Object.values(cfg.accounts || {})) {
          const itemIsGcp = Boolean(item.gcpProjectId || item.channelType === "gcp");
          if (!itemIsGcp && item.storedToken?.token?.refresh_token === refreshToken) {
            item.authExpired = false;
            delete item.lastTokenRefreshError;
            item.storedToken = buildCleanChannelToken(baseToken, "", "", false);
          }
        }
        writeRelayConfig(cfg);
      }
    } catch (err) {
      if (targetAcc) {
        targetAcc.lastTokenRefreshError = {
          at: Date.now(),
          message: String(err?.message || err || "refresh_failed").slice(0, 260)
        };
      }
      if (err && err.isAuthExpired) {
        if (targetAcc) targetAcc.authExpired = true;
        writeRelayConfig(cfg);
        return "";
      }
      if (isAlreadyExpired) {
        writeRelayConfig(cfg);
        return "";
      }
    }
  }
  return isAlreadyExpired && !accessToken ? "" : accessToken;
}

function lookupRouteEntryForKey(routeMap, candidateKey) {
  if (!routeMap || !candidateKey) return null;
  const clean = String(candidateKey).trim();
  const lower = clean.toLowerCase();
  const norm = lower.replace(/[-_\s]+/g, " ").trim();
  const canon = canonicalizeModelFamilyForMatch(clean);
  if (routeMap[clean]) return { key: clean, routeSpec: routeMap[clean] };
  if (routeMap[lower]) return { key: lower, routeSpec: routeMap[lower] };
  for (const [k, v] of Object.entries(routeMap)) {
    const kl = String(k || "").trim().toLowerCase();
    if (kl === lower || kl.replace(/[-_\s]+/g, " ").trim() === norm) {
      return { key: k, routeSpec: v };
    }
  }
  if (canon) {
    for (const [k, v] of Object.entries(routeMap)) {
      if (canonicalizeModelFamilyForMatch(k) === canon) {
        return { key: k, routeSpec: v };
      }
    }
  }
  return null;
}

function stripInternalHelperSuffix(rawModelStr) {
  let s = String(rawModelStr || "").trim();
  s = s.replace(/(?:[-_\s]+(?:sonar|helper|eval|check|guard|router|classifier|summarizer|title|autocomplete|tab|inline))+$/i, "");
  s = s.replace(/(?:[-_\s]+tiered)?(?:[-_\s]+(?:xhigh|high|medium|low|fast|thinking))+$/i, "");
  return s.trim();
}

function isModelVisibleInAnyAccount(cfg, rawModel, baseFamily) {
  const needles = new Set(
    [rawModel, baseFamily]
      .map((x) => String(x || "").trim().toLowerCase())
      .filter(Boolean)
  );
  const needleCanons = new Set(
    [rawModel, baseFamily]
      .map((x) => canonicalizeModelFamilyForMatch(x))
      .filter(Boolean)
  );
  for (const acc of Object.values(cfg?.accounts || {})) {
    const lists = [acc?.cachedQuota?.availableModels, acc?.cachedQuotaByPool?.daily?.availableModels];
    for (const list of lists) {
      for (const m of (list || [])) {
        const lbl = String(m?.modelId || m?.label || "").trim().toLowerCase();
        if (needles.has(lbl) || needleCanons.has(canonicalizeModelFamilyForMatch(lbl))) return true;
        if (Array.isArray(m?.variantIds) && m.variantIds.some((v) => {
          const vl = String(v).trim().toLowerCase();
          return needles.has(vl) || needleCanons.has(canonicalizeModelFamilyForMatch(vl));
        })) {
          return true;
        }
      }
    }
  }
  return false;
}

function resolveActiveFlashRoutingFamily(cfg) {
  if (isModelVisibleInAnyAccount(cfg, "Gemini Hydrogen", "Gemini Hydrogen")) {
    return "Gemini Hydrogen";
  }
  if (isModelVisibleInAnyAccount(cfg, "Gemini 4 Hydrogen", "Gemini 4 Hydrogen")) {
    return "Gemini 4 Hydrogen";
  }
  if (isModelVisibleInAnyAccount(cfg, "Gemini 3.8 Flash", "Gemini 3.8 Flash")) {
    return "Gemini 3.8 Flash";
  }
  for (const acc of Object.values(cfg?.accounts || {})) {
    const lists = [acc?.cachedQuota?.availableModels, acc?.cachedQuotaByPool?.daily?.availableModels];
    for (const list of lists) {
      for (const m of (list || [])) {
        const lbl = stripModelVariantSuffix(String(m?.label || m?.modelId || "").trim());
        if (lbl && /gemini.*(?:hydrogen|flash|lite)/i.test(lbl)) {
          return lbl;
        }
      }
    }
  }
  return "Gemini Hydrogen";
}

function resolveFlashHelperRouteSpec(routeMap, activeFlashFamily) {
  const candidates = [
    routeMap?.[activeFlashFamily],
    routeMap?.["Gemini Hydrogen"],
    routeMap?.["Gemini 4 Hydrogen"],
    routeMap?.["Gemini 3.8 Flash"]
  ];
  for (const spec of candidates) {
    if (spec && spec !== "follow_current") {
      return spec;
    }
  }
  return "auto_poll";
}

/**
 * 解析内部隐藏辅助模型（如 gemini-3.5-flash-lite、gemini-4-hydrogen-sonar 等）的路由目标与配额族，
 * 自动继承对应基座模型策略或非 follow_current 池路由，避免漏入 follow_current 偷扣当前主号额度。
 */
export function resolveInternalHelperRoute(rawModel, baseFamily, cfg) {
  const routeMap = cfg?.routing?.models || {};
  const raw = String(rawModel || "").trim();
  const fam = String(baseFamily || "").trim();
  const rawLower = raw.toLowerCase();
  const rawUpper = raw.toUpperCase();
  const famLower = fam.toLowerCase();
  const activeFlashFamily = resolveActiveFlashRoutingFamily(cfg);
  const isFlashLike =
    /^gemini[-_\s0-9.]*(?:flash|lite)/i.test(rawLower) ||
    /^gemini[-_\s0-9.]*(?:flash|lite)/i.test(famLower) ||
    /flash[-_\s]*worker/i.test(rawLower);

  const explicit =
    routeMap[fam] ||
    routeMap[raw] ||
    routeMap[rawLower] ||
    routeMap[rawUpper] ||
    lookupRouteEntryForKey(routeMap, fam)?.routeSpec ||
    "";
  if (explicit) {
    const visibleInAccounts = isModelVisibleInAnyAccount(cfg, raw, fam);
    if (!visibleInAccounts && isFlashLike) {
      return {
        routeSpec: resolveFlashHelperRouteSpec(routeMap, activeFlashFamily),
        routingFamily: activeFlashFamily,
        isInternalHelper: true
      };
    }
    if (!visibleInAccounts && !isArgonGatedLabelOrId(fam || raw)) {
      return {
        routeSpec: (explicit !== "follow_current") ? explicit : "auto_poll",
        routingFamily: fam || raw,
        isInternalHelper: true
      };
    }
    return { routeSpec: explicit, routingFamily: fam || raw, isInternalHelper: false };
  }

  const strippedRaw = stripInternalHelperSuffix(raw);
  if (strippedRaw && strippedRaw.toLowerCase() !== rawLower) {
    const resolvedBase = resolveBaseModelFamilyFromId(strippedRaw, cfg) || strippedRaw;
    const inheritedEntry =
      lookupRouteEntryForKey(routeMap, resolvedBase) ||
      lookupRouteEntryForKey(routeMap, strippedRaw);
    if (inheritedEntry && isModelVisibleInAnyAccount(cfg, resolvedBase, resolvedBase)) {
      return {
        routeSpec: inheritedEntry.routeSpec,
        routingFamily: inheritedEntry.key,
        isInternalHelper: true
      };
    }
    const nonFollowKey = routeMap[activeFlashFamily]
      ? activeFlashFamily
      : (routeMap["Gemini 4 Hydrogen"] ? "Gemini 4 Hydrogen" : (routeMap["Gemini 3.8 Flash"] ? "Gemini 3.8 Flash" : ""));
    if (nonFollowKey && routeMap[nonFollowKey] !== "follow_current") {
      return {
        routeSpec: routeMap[nonFollowKey],
        routingFamily: activeFlashFamily,
        isInternalHelper: true
      };
    }
  }

  if (isFlashLike) {
    return {
      routeSpec: resolveFlashHelperRouteSpec(routeMap, activeFlashFamily),
      routingFamily: activeFlashFamily,
      isInternalHelper: true
    };
  }

  const hasNonFollowRouting = Object.values(routeMap).some((v) => v && v !== "follow_current");
  const isUnknownHiddenHelper =
    Boolean(raw) &&
    hasNonFollowRouting &&
    (/[-_\s](?:sonar|helper|eval|check|guard|router|classifier|summarizer|title|autocomplete)\b/i.test(rawLower) ||
      !isModelVisibleInAnyAccount(cfg, raw, fam));
  if (isUnknownHiddenHelper) {
    return {
      routeSpec: resolveFlashHelperRouteSpec(routeMap, activeFlashFamily),
      routingFamily: activeFlashFamily,
      isInternalHelper: true
    };
  }

  return {
    routeSpec: "follow_current",
    routingFamily: fam || raw,
    isInternalHelper: false
  };
}

/**
 * 判断个人账号在指定模型（或所属配额组）下是否触及低额度/耗尽阈值。
 */
export function isPersonalAccountLowQuotaForModel(acc, modelOrFamily, poolKey, cfg) {
  if (!acc || acc.channelType === "gcp" || acc.gcpProjectId) return false;
  const thresholdPct = Number(cfg?.routing?.lowQuotaThresholdPct ?? 5);
  const resolvedPool = poolKey || "daily";
  const poolQuota = acc.cachedQuotaByPool?.[resolvedPool] || acc.cachedQuota;
  if (!poolQuota || typeof poolQuota !== "object") return false;

  const targetLower = String(modelOrFamily || "").trim().toLowerCase();
  const models = poolQuota.availableModels || [];
  const matched = models.find((m) => {
    const id = (m.modelId || m.label || "").toLowerCase();
    if (id === targetLower || isSameModelFamily(id, targetLower)) return true;
    return Array.isArray(m.variantIds) && m.variantIds.some((v) => {
      const vl = String(v).toLowerCase();
      return vl === targetLower || isSameModelFamily(vl, targetLower);
    });
  }) || null;

  if (!matched && !findQuotaGroupForModel(poolQuota.quotaGroups || [], targetLower, null)) {
    return false;
  }

  const dual = extractModelDualQuota(poolQuota, matched, modelOrFamily);
  return dual.weeklyPct <= thresholdPct || dual.fiveHourPct <= thresholdPct;
}
