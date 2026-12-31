import https from "node:https";
import http from "node:http";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import {
  HOME_DIR,
  readRelayConfig,
  writeRelayConfig,
  resolveCurrentInstanceContext,
  getInstanceMeta
} from "../store.mjs";
import {
  discoverLanguageServer,
  callLsRpc,
  getCloudCodeUserAgent
} from "./wincred-ls.mjs";
import {
  normalizeAccountChannels,
  probeChannelQuotaSnapshot,
  isDowngradedConsumerPoolProject,
  normalizePersonalQuotaPool,
  getActivePersonalQuotaPool,
  getCloudCodeHostnameForPool,
  learnModelsFromCloudCodeResponse,
  learnObservedWireSlugForFamily,
  isGuessedOrchestratorSlug,
  isLegacyDeprecatedModel,
  stripModelVariantSuffix,
  ensureDynamicModelRegistry,
  resolveFamilyForCloudSlug,
  parseCloudCodeApiError,
  parseTierRouteSpec,
  getPersonalAccountTierKey,
  parseQuotaExhaustedResetMs,
  applyQuotaExhaustedOverridesToQuota,
  isArgonGatedLabelOrId,
  findQuotaGroupForModel,
  isSameModelFamily
} from "./quota-probe.mjs";
import {
  isGcpThoughtSignature,
  stripThoughtSignaturesFromJson,
  resolveBaseModelFamilyFromId,
  normalizeConsumerModelId,
  ensurePersonalCompanionProjectId,
  extractModelDualQuota,
  hasActivePersonalRoutingConfig,
  selectBestPersonalRouteCandidate,
  selectPinnedPersonalAccountCandidate,
  selectBestPersonalChannelForModel,
  getValidPersonalAccessToken,
  resolveInternalHelperRoute,
  isPersonalAccountLowQuotaForModel
} from "./route-selector.mjs";
import { createProxiedHttpsAgent } from "./net-proxy.mjs";

export {
  isGcpThoughtSignature,
  stripThoughtSignaturesFromJson,
  resolveBaseModelFamilyFromId,
  normalizeConsumerModelId,
  ensurePersonalCompanionProjectId,
  extractModelDualQuota,
  hasActivePersonalRoutingConfig,
  selectBestPersonalRouteCandidate,
  selectPinnedPersonalAccountCandidate,
  selectBestPersonalChannelForModel,
  getValidPersonalAccessToken,
  resolveInternalHelperRoute,
  isPersonalAccountLowQuotaForModel
};

function decodeCompressedBody(respBuf, contentEncoding) {
  const enc = String(contentEncoding || "").toLowerCase();
  if (enc.includes("gzip")) return zlib.gunzipSync(respBuf);
  if (enc.includes("deflate")) return zlib.inflateSync(respBuf);
  if (enc.includes("br")) return zlib.brotliDecompressSync(respBuf);
  return respBuf;
}

function parseHttpErrorDetails(statusCode, rawBuf, contentEncoding = "", endpoint = "") {
  let text = "";
  try {
    text = decodeCompressedBody(rawBuf, contentEncoding).toString("utf8");
  } catch {
    text = rawBuf ? rawBuf.toString("utf8") : "";
  }
  let parsedData = null;
  try {
    const parsed = JSON.parse(text);
    parsedData = Array.isArray(parsed) ? parsed[0] : parsed;
  } catch {}
  return parseCloudCodeApiError(
    { status: statusCode, data: parsedData, raw: parsedData ? "" : text },
    endpoint
  );
}

function recordProxyFailure(cfg, info) {
  if (!cfg.__meta__ || typeof cfg.__meta__ !== "object") cfg.__meta__ = {};
  const errObj = info.errorObj && typeof info.errorObj === "object" ? info.errorObj : null;
  const entry = {
    at: new Date().toISOString(),
    statusCode: Number(info.statusCode || errObj?.status || 0),
    endpoint: info.endpoint || errObj?.endpoint || "",
    rawModel: info.rawModel || "",
    mappedModel: info.mappedModel || "",
    baseFamily: info.baseFamily || "",
    routeSpec: info.routeSpec || "",
    targetChannelId: info.targetChannelId || "",
    targetEmail: info.targetEmail || "",
    targetPool: info.targetPool || "",
    reason: errObj?.reason || "",
    category: errObj?.category || "",
    validationUrl: errObj?.validationUrl || "",
    message: String(errObj?.message || info.message || "").slice(0, 600)
  };
  cfg.__meta__.lastProxyError = entry;
  const list = Array.isArray(cfg.__meta__.recentProxyErrors) ? cfg.__meta__.recentProxyErrors : [];
  list.unshift(entry);
  cfg.__meta__.recentProxyErrors = list.slice(0, 15);
  const acc = entry.targetChannelId ? cfg.accounts?.[entry.targetChannelId] : null;
  if (acc && (entry.statusCode === 401 || entry.statusCode === 403)) {
    acc.lastProbeError = {
      at: Date.now(),
      status: entry.statusCode,
      apiStatus: errObj?.apiStatus || "",
      reason: errObj?.reason || "",
      category: errObj?.category || "",
      endpoint: entry.endpoint,
      message: entry.message,
      detailMessage: errObj?.detailMessage || "",
      validationUrl: errObj?.validationUrl || "",
      helpLinks: Array.isArray(errObj?.helpLinks) ? errObj.helpLinks : []
    };
    if (entry.statusCode === 403 && /#3501|valid license/i.test(entry.message)) {
      acc.routeBlockedUntil = Date.now() + 600000;
      acc.routeBlockedReason = "HTTP 403 (#3501)";
    } else if (entry.statusCode === 403 && (errObj?.category === "validation_required" || /VALIDATION_REQUIRED|verify your account/i.test(entry.message))) {
      acc.routeBlockedUntil = Date.now() + 600000;
      acc.routeBlockedReason = "HTTP 403 (VALIDATION_REQUIRED)";
    }
  }
  writeRelayConfig(cfg);
}

export function isValidLocalCloudCodeProxyUrl(rawUrl) {
  const m = /^http:\/\/127\.0\.0\.1:(\d{4,5})$/i.exec(String(rawUrl || "").trim());
  if (!m) return false;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function verifyLocalCloudCodeProxyAlive(proxyUrl, opts = {}) {
  return new Promise((resolve) => {
    const trimmed = String(proxyUrl || "").trim();
    if (!isValidLocalCloudCodeProxyUrl(trimmed)) return resolve(false);
    const port = Number(trimmed.slice(trimmed.lastIndexOf(":") + 1));
    const timeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : 350;
    const requireSamePid = Boolean(opts?.requireSamePid);
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/__agy_proxy_ping",
        method: "GET",
        timeout: timeoutMs
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          if (res.statusCode !== 200) return resolve(false);
          try {
            const data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const validSvc = Boolean(data && data.service === "antigravity-relay-proxy");
            resolve(validSvc && (!requireSamePid || data.pid === process.pid));
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

export function hasLsDriftedToDirectCloudCodeUrl(lsLogFile, expectedProxyUrl = "") {
  try {
    if (!lsLogFile || !fs.existsSync(lsLogFile)) return false;
    const st = fs.statSync(lsLogFile);
    if (!st.size || st.size <= 0) return false;
    const readSize = Math.min(st.size, 65536);
    const fd = fs.openSync(lsLogFile, "r");
    const buf = Buffer.alloc(readSize);
    try {
      fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize));
    } finally {
      fs.closeSync(fd);
    }
    const tailText = buf.toString("utf8");
    const pidMatches = [...tailText.matchAll(/Starting language server process with pid \d+/gi)];
    const activeSegment = pidMatches.length > 0 && typeof pidMatches[pidMatches.length - 1].index === "number"
      ? tailText.slice(pidMatches[pidMatches.length - 1].index)
      : tailText;
    const normalizedExpected = String(expectedProxyUrl || "").trim().replace(/\/+$/, "");
    let lastLocalMountIdx = -1;
    const lines = activeSegment.split(/\r?\n/);
    let offset = 0;
    for (const line of lines) {
      const hasSetUrl = /(?:SetCloudCodeURL|cloud_code_url|CloudCodeURL)/i.test(line);
      const hasLocalUrl = normalizedExpected
        ? line.includes(normalizedExpected)
        : /http:\/\/127\.0\.0\.1:\d{4,5}\b/i.test(line);
      const isSetCloudCodeRpc = /procedure="[^"]*SetCloudCodeURL"/i.test(line);
      const isLocalProxyTraffic = normalizedExpected
        ? new RegExp(`URL:\\s*${normalizedExpected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/v1internal:(?:streamGenerateContent|generateContent|countTokens)\\b`, "i").test(line)
        : /URL:\s*http:\/\/127\.0\.0\.1:\d{4,5}\/v1internal:(?:streamGenerateContent|generateContent|countTokens)\b/i.test(line);
      if ((hasSetUrl && hasLocalUrl) || isSetCloudCodeRpc || isLocalProxyTraffic) {
        lastLocalMountIdx = offset + line.length;
      }
      offset += line.length + 1;
    }
    const inspectSlice = lastLocalMountIdx >= 0 ? activeSegment.slice(lastLocalMountIdx) : activeSegment;
    for (const line of inspectSlice.split(/\r?\n/)) {
      if (!line) continue;
      if (/antigravity-relay|local_proxy/i.test(line)) continue;
      if (
        /http:\/\/127\.0\.0\.1:\d{4,5}\/v1internal:[^\r\n]*(?:connectex|connection refused|actively refused)/i.test(line) ||
        /dial tcp 127\.0\.0\.1:\d{4,5}:[^\r\n]*(?:connectex|connection refused|actively refused)/i.test(line) ||
        /SetCloudCodeURL[^\r\n]*https:\/\/(?:daily-|autopush-)?cloudcode-pa\.googleapis\.com/i.test(line) ||
        /\[AuthProvider\]\s*(?:SetProjectID|SetUserTier|RefreshToken|OnAuthStateChanged)/i.test(line) ||
        /UseAICodeMendel\s+routing\s+switch\s+changed/i.test(line) ||
        /Auth succeeded,\s*refreshing features/i.test(line) ||
        /transport error\s*\(ResourceExhausted,\s*HTTP\s*429\)|RESOURCE_EXHAUSTED\s*\(code\s*429\)/i.test(line) ||
        /https:\/\/(?:daily-|autopush-)?cloudcode-pa\.googleapis\.com/i.test(line)
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function parseRetryAfterMs(headers, fallbackMs) {
  const raw = String(headers?.["retry-after"] || headers?.["Retry-After"] || "").trim();
  if (!raw) return fallbackMs;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.max(500, Math.min(6000, Math.round(secs * 1000)));
  }
  const ts = Date.parse(raw);
  if (Number.isFinite(ts)) {
    const delta = ts - Date.now();
    if (delta > 0) return Math.max(500, Math.min(6000, delta));
  }
  return fallbackMs;
}

const postStreamProbeTimerByChannel = new Map();
const postStreamLastProbeAtByChannel = new Map();

function schedulePostStreamBackgroundQuotaProbe(channelId) {
  const cid = String(channelId || "").trim();
  if (!cid) return;
  const prevTimer = postStreamProbeTimerByChannel.get(cid);
  if (prevTimer) clearTimeout(prevTimer);
  const lastAt = Number(postStreamLastProbeAtByChannel.get(cid) || 0);
  const delayMs = Math.max(2500, lastAt + 15000 - Date.now());
  const timer = setTimeout(async () => {
    postStreamProbeTimerByChannel.delete(cid);
    postStreamLastProbeAtByChannel.set(cid, Date.now());
    try {
      await probeChannelQuotaSnapshot(cid, { background: true });
      if (typeof globalThis.__agyBroadcastLatestSnapshot === "function") {
        await globalThis.__agyBroadcastLatestSnapshot();
      }
    } catch {}
  }, delayMs);
  if (typeof timer.unref === "function") timer.unref();
  postStreamProbeTimerByChannel.set(cid, timer);
}

export async function proxyCloudCodeRequest(req, res, rawBodyBuf, opts = null) {
  const reqUrl = req.url || "";
  if (reqUrl === "/__agy_proxy_ping" || reqUrl.startsWith("/__agy_proxy_ping?")) {
    const ctx = resolveCurrentInstanceContext();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "antigravity-relay-proxy",
        pid: process.pid,
        instanceId: ctx.instanceId,
        port: globalThis.__agyCloudCodeProxyPort || 8091
      })
    );
    return;
  }
  const cfg = (opts && opts.cfgOverride) ? opts.cfgOverride : readRelayConfig();
  normalizeAccountChannels(cfg);
  const autoRetryEnabled = cfg.routing?.autoRetryOnTransientError !== false;
  const upstreamRequestFn = (opts && typeof opts.requestFn === "function")
    ? opts.requestFn
    : (globalThis.__agyCloudCodeRequestFn || https.request);
  const backoffScale = (opts && Number.isFinite(opts.backoffScale) && opts.backoffScale > 0)
    ? Number(opts.backoffScale)
    : 1;
  const ctx = resolveCurrentInstanceContext();
  const instMeta = getInstanceMeta(cfg, ctx);
  const isGenerateEndpoint = /^\/v1internal:(streamGenerateContent|generateContent|countTokens)\b/i.test(reqUrl);
  const isFetchModelsEndpoint = /^\/v1internal:fetchAvailableModels\b/i.test(reqUrl);
  const isLoadCodeAssistEndpoint = /^\/v1internal:loadCodeAssist\b/i.test(reqUrl);
  const defaultPool = getActivePersonalQuotaPool(cfg);
  const defaultUpstreamHostname = getCloudCodeHostnameForPool(defaultPool, false);

  const baseHeaders = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    const lk = k.toLowerCase();
    if (lk === "host" || lk === "connection" || lk === "content-length") continue;
    baseHeaders[k] = v;
  }
  baseHeaders["Host"] = defaultUpstreamHostname;
  const incomingUa = String(baseHeaders["user-agent"] || baseHeaders["User-Agent"] || "");
  if (!incomingUa || !/aidev_client|antigravity\/hub/i.test(incomingUa)) {
    delete baseHeaders["User-Agent"];
    baseHeaders["user-agent"] = getCloudCodeUserAgent();
  }

  const descId = ctx.isIsolatedInstance ? String(ctx.descriptor?.activeChannelId || "").trim() : "";
  const descTs = ctx.isIsolatedInstance ? Math.max(Number(ctx.descriptor?.switchedAt || 0), Number(ctx.descriptor?.launchedAt || 0)) : 0;
  const metaTs = Math.max(Number(instMeta?.switchedAt || 0), Number(instMeta?.seededLaunchAt || 0));
  const activeChannelId = String(
    (descId && descTs >= metaTs ? descId : (instMeta?.activeChannelId || descId || (!ctx.isIsolatedInstance ? cfg.__meta__?.activeChannelId : ""))) || ""
  ).trim();
  const activePersonalAcc = (activeChannelId && cfg.accounts?.[activeChannelId] && cfg.accounts[activeChannelId].channelType !== "gcp" && !cfg.accounts[activeChannelId].gcpProjectId)
    ? cfg.accounts[activeChannelId]
    : null;

  let parsedBodyJson = null;
  let rawModel = "";
  let baseFamily = "";
  let routingFamily = "";
  let isInternalHelperModel = false;
  let routeSpec = "follow_current";

  if (isGenerateEndpoint && rawBodyBuf && rawBodyBuf.length > 0) {
    try {
      parsedBodyJson = JSON.parse(rawBodyBuf.toString("utf8"));
      rawModel = String(parsedBodyJson.model || cfg.__meta__?.lastRoutedModel || "").trim();
      baseFamily = resolveBaseModelFamilyFromId(rawModel, cfg);
      const reg = ensureDynamicModelRegistry(cfg);
      if (rawModel && (!baseFamily || baseFamily.toLowerCase() === rawModel.toLowerCase())) {
        let inferred = resolveFamilyForCloudSlug(rawModel, null, reg);
        if (!inferred) {
          const convId = String(instMeta?.lastActiveConvId || cfg.__meta__?.lastActiveConvId || "").trim();
          if (convId) {
            try {
              const tPath = path.join(HOME_DIR, ".gemini", "antigravity", "brain", convId, ".system_generated", "logs", "transcript.jsonl");
              if (fs.existsSync(tPath)) {
                const st = fs.statSync(tPath);
                const readSize = Math.min(st.size, 65536);
                const fd = fs.openSync(tPath, "r");
                const buf = Buffer.alloc(readSize);
                try {
                  fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize));
                } finally {
                  fs.closeSync(fd);
                }
                const matches = [...buf.toString("utf8").matchAll(/changed setting `Model Selection` from .*? to ([^.\r\n]+)/g)];
                if (matches.length > 0) {
                  const selFam = stripModelVariantSuffix(String(matches[matches.length - 1][1] || "").trim());
                  const selLower = selFam.toLowerCase();
                  const existingSlug = reg.labelToSlug?.[selLower];
                  if (selFam && (!existingSlug || isGuessedOrchestratorSlug(existingSlug) || existingSlug.toLowerCase() === rawModel.toLowerCase())) {
                    inferred = selFam;
                  }
                }
              }
            } catch {}
          }
        }
        if (inferred) {
          baseFamily = inferred;
        }
      }
      if (rawModel && baseFamily && baseFamily.toLowerCase() !== rawModel.toLowerCase()) {
        if (learnObservedWireSlugForFamily(cfg, rawModel, baseFamily)) {
          writeRelayConfig(cfg);
        }
      }
      const resolvedRoute = resolveInternalHelperRoute(rawModel, baseFamily, cfg);
      routeSpec = resolvedRoute.routeSpec;
      routingFamily = resolvedRoute.routingFamily || baseFamily;
      isInternalHelperModel = Boolean(resolvedRoute.isInternalHelper);
      if (parsedBodyJson.model) {
        parsedBodyJson.model = normalizeConsumerModelId(parsedBodyJson.model, cfg);
      }
    } catch {}
  }

  const excludedIds = new Set();
  const targetTierKey = parseTierRouteSpec(routeSpec);
  const allowTierFallback = cfg.routing?.tierFallbackToAny !== false;
  const tierSelectOpts = targetTierKey
    ? { preferredTierKey: targetTierKey, allowFallback: allowTierFallback, ...(isInternalHelperModel ? { allowGroupFallback: true } : {}) }
    : (isInternalHelperModel ? { allowGroupFallback: true } : null);
  let pinnedCandidateAcc = null;
  let pinnedExplicitPool = "";
  if (typeof routeSpec === "string" && routeSpec.startsWith("account:")) {
    const rawRef = routeSpec.slice(8).trim();
    const hashIdx = rawRef.indexOf("#");
    const poolAtIdx = hashIdx >= 0 ? rawRef.indexOf("@", hashIdx) : -1;
    const refId = poolAtIdx >= 0 ? rawRef.slice(0, poolAtIdx) : rawRef;
    pinnedExplicitPool = poolAtIdx >= 0 ? normalizePersonalQuotaPool(rawRef.slice(poolAtIdx + 1)) : "";
    const resolvedPinned = cfg.accounts?.[refId] || (!refId.includes("#") ? cfg.accounts?.[`${refId}#personal`] : null);
    if (resolvedPinned && resolvedPinned.channelType !== "gcp" && !resolvedPinned.gcpProjectId) {
      pinnedCandidateAcc = resolvedPinned;
    }
  }

  const prepareAttemptPayload = async () => {
    const outHeaders = { ...baseHeaders };
    let outBodyBuf = rawBodyBuf || Buffer.alloc(0);
    let routedTargetAcc = null;
    let targetPool = defaultPool;
    let targetHostname = defaultUpstreamHostname;
    let strippedSigCount = 0;
    let resolvedToken = "";
    let tokenErrorAcc = null;
    let tierExhaustedError = null;

    if (isGenerateEndpoint && parsedBodyJson) {
      const bodyClone = JSON.parse(JSON.stringify(parsedBodyJson));
      const effectiveFamily = routingFamily || baseFamily;
      if (routeSpec === "auto_poll" || targetTierKey) {
        let lastTokenFailedAcc = null;
        for (let tokTry = 0; tokTry < 6; tokTry++) {
          let bestCand = selectBestPersonalRouteCandidate(effectiveFamily, cfg, excludedIds, tierSelectOpts);
          if (!bestCand && (!targetTierKey || allowTierFallback) && !tierSelectOpts?.allowGroupFallback && !isArgonGatedLabelOrId(effectiveFamily)) {
            bestCand = selectBestPersonalRouteCandidate(effectiveFamily, cfg, excludedIds, { ...(tierSelectOpts || {}), allowGroupFallback: true });
          }
          let candAcc = null;
          let candPool = defaultPool;
          const canUseActiveAsLastResort = Boolean(
            activePersonalAcc &&
            !excludedIds.has(activePersonalAcc.id) &&
            !excludedIds.has(`${activePersonalAcc.id}@${defaultPool}`) &&
            (!targetTierKey || allowTierFallback || getPersonalAccountTierKey(activePersonalAcc) === targetTierKey)
          );
          if (bestCand) {
            candAcc = bestCand.acc;
            candPool = bestCand.pool;
          } else if (canUseActiveAsLastResort) {
            candAcc = activePersonalAcc;
            candPool = defaultPool;
          } else {
            break;
          }
          const tok = await getValidPersonalAccessToken(cfg, candAcc);
          if (tok) {
            routedTargetAcc = candAcc;
            targetPool = candPool;
            targetHostname = getCloudCodeHostnameForPool(targetPool);
            resolvedToken = tok;
            break;
          }
          excludedIds.add(candAcc.id);
          excludedIds.add(`${candAcc.id}@${candPool}`);
          lastTokenFailedAcc = candAcc;
        }
        if (!routedTargetAcc) {
          if (lastTokenFailedAcc) {
            tokenErrorAcc = lastTokenFailedAcc;
          } else if (targetTierKey && !allowTierFallback) {
            tierExhaustedError = { tierKey: targetTierKey, baseFamily: effectiveFamily };
          }
        }
      } else if (pinnedCandidateAcc) {
        if (allowTierFallback) {
          let lastTokenFailedAcc = null;
          for (let tokTry = 0; tokTry < 6; tokTry++) {
            const bestCand = selectPinnedPersonalAccountCandidate(
              pinnedCandidateAcc,
              effectiveFamily,
              cfg,
              excludedIds,
              { explicitPool: pinnedExplicitPool, allowFallback: true }
            );
            if (!bestCand) break;
            const tok = await getValidPersonalAccessToken(cfg, bestCand.acc);
            if (tok) {
              routedTargetAcc = bestCand.acc;
              targetPool = bestCand.pool;
              targetHostname = getCloudCodeHostnameForPool(targetPool);
              resolvedToken = tok;
              break;
            }
            excludedIds.add(bestCand.acc.id);
            excludedIds.add(`${bestCand.acc.id}@${bestCand.pool}`);
            lastTokenFailedAcc = bestCand.acc;
          }
          if (!routedTargetAcc && lastTokenFailedAcc) {
            tokenErrorAcc = lastTokenFailedAcc;
          }
        } else {
          let chosenPool = pinnedExplicitPool || defaultPool;
          const chosenQuota = pinnedCandidateAcc.cachedQuotaByPool?.[chosenPool] || (chosenPool === defaultPool ? pinnedCandidateAcc.cachedQuota : null);
          const matchedChosen = (chosenQuota?.availableModels || []).find((m) => {
            const id = m.modelId || m.label || "";
            return id.toLowerCase() === effectiveFamily.toLowerCase() || isSameModelFamily(id, effectiveFamily);
          });
          const chosenDual = extractModelDualQuota(chosenQuota, matchedChosen, effectiveFamily);
          if (!pinnedExplicitPool && (chosenDual.weeklyPct <= 0 || chosenDual.fiveHourPct <= 0 || excludedIds.has(`${pinnedCandidateAcc.id}@${chosenPool}`))) {
            const altPool = chosenPool === "prod" ? "daily" : "prod";
            const altQuota = pinnedCandidateAcc.cachedQuotaByPool?.[altPool];
            const matchedAlt = (altQuota?.availableModels || []).find((m) => {
              const id = m.modelId || m.label || "";
              return id.toLowerCase() === effectiveFamily.toLowerCase() || isSameModelFamily(id, effectiveFamily);
            });
            const altDual = extractModelDualQuota(altQuota, matchedAlt, effectiveFamily);
            if (altDual.weeklyPct > 0 && altDual.fiveHourPct > 0 && !excludedIds.has(`${pinnedCandidateAcc.id}@${altPool}`)) {
              chosenPool = altPool;
            }
          }
          if (!excludedIds.has(pinnedCandidateAcc.id) && !excludedIds.has(`${pinnedCandidateAcc.id}@${chosenPool}`)) {
            routedTargetAcc = pinnedCandidateAcc;
            targetPool = chosenPool;
            targetHostname = getCloudCodeHostnameForPool(targetPool);
            resolvedToken = await getValidPersonalAccessToken(cfg, routedTargetAcc);
            if (!resolvedToken && routedTargetAcc.id !== activePersonalAcc?.id) {
              tokenErrorAcc = routedTargetAcc;
            }
          }
        }
      } else if (activePersonalAcc) {
        let chosenPool = defaultPool;
        if (excludedIds.has(`${activePersonalAcc.id}@${chosenPool}`)) {
          const altPool = chosenPool === "prod" ? "daily" : "prod";
          if (!excludedIds.has(`${activePersonalAcc.id}@${altPool}`)) {
            chosenPool = altPool;
          }
        }
        const shouldAutoRelayLow = Boolean(
          cfg.routing?.autoRelayOnLowQuota !== false &&
          isPersonalAccountLowQuotaForModel(activePersonalAcc, effectiveFamily || rawModel, chosenPool, cfg)
        );
        if (shouldAutoRelayLow) {
          for (let tokTry = 0; tokTry < 6; tokTry++) {
            const relayCand = selectBestPersonalRouteCandidate(
              effectiveFamily || rawModel,
              cfg,
              excludedIds,
              { allowGroupFallback: true }
            );
            if (!relayCand || relayCand.acc.id === activePersonalAcc.id) break;
            const tok = await getValidPersonalAccessToken(cfg, relayCand.acc);
            if (tok) {
              routedTargetAcc = relayCand.acc;
              targetPool = relayCand.pool;
              targetHostname = getCloudCodeHostnameForPool(targetPool);
              resolvedToken = tok;
              break;
            }
            excludedIds.add(relayCand.acc.id);
            excludedIds.add(`${relayCand.acc.id}@${relayCand.pool}`);
          }
        }
        if (!routedTargetAcc || !resolvedToken) {
          routedTargetAcc = activePersonalAcc;
          targetPool = chosenPool;
          targetHostname = getCloudCodeHostnameForPool(targetPool);
          resolvedToken = await getValidPersonalAccessToken(cfg, routedTargetAcc);
        }
      }

      outHeaders["Host"] = targetHostname;
      // 个人号之间共享同一套消费级 Tink 签名密钥，无感剥离跨通道遗留的 GCP 签名（含带 6 字节 Protobuf 长度头的长签名），防未手动点清除签名时触发 400
      strippedSigCount = stripThoughtSignaturesFromJson(bodyClone, { onlyGcpSignatures: true });

      if (routedTargetAcc && resolvedToken) {
        outHeaders["authorization"] = `Bearer ${resolvedToken}`;
        delete outHeaders["Authorization"];
        delete outHeaders["x-goog-user-project"];
        delete outHeaders["X-Goog-User-Project"];
        const targetCompanionPid = await ensurePersonalCompanionProjectId(cfg, routedTargetAcc, resolvedToken, targetHostname);
        bodyClone.project = targetCompanionPid || (targetPool === "daily" ? "aicode-consumers" : "");
        cfg.__meta__.lastRoutedChannelId = routedTargetAcc.id;
        cfg.__meta__.lastRoutedPool = targetPool;
        cfg.__meta__.lastProxyHit = {
          at: new Date().toISOString(),
          endpoint: reqUrl,
          rawModel,
          mappedModel: bodyClone.model || rawModel,
          baseFamily,
          ...(effectiveFamily && effectiveFamily !== baseFamily ? { routingFamily: effectiveFamily } : {}),
          routeSpec,
          targetChannelId: routedTargetAcc.id,
          targetEmail: routedTargetAcc.email,
          targetPool,
          targetHostname,
          targetCompanionProject: bodyClone.project || "",
          strippedSignatures: strippedSigCount
        };
        writeRelayConfig(cfg);
      }
      outBodyBuf = Buffer.from(JSON.stringify(bodyClone), "utf8");
    } else {
      outHeaders["Host"] = targetHostname;
    }

    outHeaders["Content-Length"] = outBodyBuf.length;
    return { outHeaders, outBodyBuf, routedTargetAcc, targetPool, targetHostname, tokenErrorAcc, tierExhaustedError };
  };

  const reqStartAt = Date.now();
  const isStreamOrGenerate = /^\/v1internal:(streamGenerateContent|generateContent)\b/i.test(reqUrl);
  const NETWORK_BACKOFF_MS = [800, 1800, 3200];
  const SERVER_5XX_BACKOFF_MS = [1000, 2200, 4000];
  const RATE_LIMIT_429_BACKOFF_MS = [1500, 3000];
  let networkRetryCount = 0;
  let server5xxRetryCount = 0;
  let rateLimit429BackoffCount = 0;
  let clientAborted = false;
  const markClientAborted = () => {
    if (!res.writableEnded) clientAborted = true;
  };
  req.on("aborted", markClientAborted);
  res.on("close", markClientAborted);
  const sleepAbortable = (ms) => new Promise((done) => {
    const scaledMs = Math.max(5, Math.round(ms * backoffScale));
    if (clientAborted || res.writableEnded) return done(false);
    const timer = setTimeout(() => {
      cleanup();
      done(!clientAborted && !res.writableEnded);
    }, scaledMs);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      done(false);
    };
    const cleanup = () => {
      req.off("aborted", onAbort);
      res.off("close", onAbort);
    };
    req.once("aborted", onAbort);
    res.once("close", onAbort);
  });

  const executeUpstreamAttempt = async (attemptIdx) => {
    const { outHeaders, outBodyBuf, routedTargetAcc, targetPool, targetHostname, tokenErrorAcc, tierExhaustedError } = await prepareAttemptPayload();
    if (tierExhaustedError) {
      const errMsg = `Tier '${tierExhaustedError.tierKey}' quota exhausted/unavailable for ${tierExhaustedError.baseFamily || "model"} and tier auto-fallback is disabled.`;
      recordProxyFailure(cfg, {
        statusCode: 429,
        endpoint: reqUrl,
        rawModel,
        mappedModel: parsedBodyJson?.model || rawModel,
        baseFamily,
        routeSpec,
        targetChannelId: "",
        targetEmail: "",
        targetPool,
        message: `HTTP 429: ${errMsg}`
      });
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 429, message: errMsg, status: "RESOURCE_EXHAUSTED" } }));
      return;
    }
    if (tokenErrorAcc) {
      const errMsg = tokenErrorAcc.lastTokenRefreshError?.message || "Target channel OAuth token unavailable or expired";
      recordProxyFailure(cfg, {
        statusCode: 401,
        endpoint: reqUrl,
        rawModel,
        mappedModel: parsedBodyJson?.model || rawModel,
        baseFamily,
        routeSpec,
        targetChannelId: tokenErrorAcc.id,
        targetEmail: tokenErrorAcc.email,
        targetPool,
        message: `HTTP 401: ${errMsg}`
      });
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: 401, message: errMsg, status: "UNAUTHENTICATED" } }));
      return;
    }

    const proxyCtx = await createProxiedHttpsAgent(targetHostname, 443, { timeoutMs: 6000 });
    return new Promise((rawResolve) => {
      let settled = false;
      let attemptSettled = false;
      const resolve = () => {
        if (settled) return;
        settled = true;
        proxyCtx.cleanup();
        rawResolve();
      };
      const upReq = upstreamRequestFn(
        {
          hostname: targetHostname,
          port: 443,
          path: reqUrl,
          method: req.method || "POST",
          ...(proxyCtx.agent ? { agent: proxyCtx.agent } : { family: 4 }),
          headers: outHeaders,
          timeout: 120000
        },
        async (upRes) => {
          if (attemptSettled) {
            upRes.resume();
            return;
          }
          const isTransient5xx =
            upRes.statusCode === 500 ||
            upRes.statusCode === 502 ||
            upRes.statusCode === 503 ||
            upRes.statusCode === 504;
          if (
            autoRetryEnabled &&
            !res.headersSent &&
            !clientAborted &&
            isTransient5xx &&
            server5xxRetryCount < SERVER_5XX_BACKOFF_MS.length
          ) {
            attemptSettled = true;
            upRes.resume();
            const delayMs = SERVER_5XX_BACKOFF_MS[server5xxRetryCount++];
            const canContinue = await sleepAbortable(delayMs);
            if (canContinue) {
              executeUpstreamAttempt(attemptIdx).then(resolve);
              return;
            }
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(upRes.statusCode || 502, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: { code: upRes.statusCode || 502, message: `Upstream HTTP ${upRes.statusCode} after client abort` } }));
            }
            resolve();
            return;
          }
          const retryFamily = routingFamily || baseFamily;
          const isHelperNotFoundRetry = Boolean(isInternalHelperModel && upRes.statusCode === 404);
          const isRetryableStatus =
            upRes.statusCode === 429 ||
            upRes.statusCode === 401 ||
            upRes.statusCode === 403 ||
            isHelperNotFoundRetry;
          if (
            isGenerateEndpoint &&
            isRetryableStatus &&
            routedTargetAcc?.id &&
            attemptIdx < 5
          ) {
            if (upRes.statusCode === 401 || upRes.statusCode === 403) {
              const errChunks = [];
              let errLen = 0;
              upRes.on("data", (c) => {
                if (errLen < 65536) {
                  errChunks.push(c);
                  errLen += c.length;
                }
              });
              upRes.on("end", () => {
                const errBuf = Buffer.concat(errChunks);
                const errObj = parseHttpErrorDetails(upRes.statusCode, errBuf, upRes.headers["content-encoding"], reqUrl);
                recordProxyFailure(cfg, {
                  statusCode: upRes.statusCode,
                  endpoint: reqUrl,
                  rawModel,
                  mappedModel: parsedBodyJson?.model || rawModel,
                  baseFamily,
                  routeSpec,
                  targetChannelId: routedTargetAcc.id,
                  targetEmail: routedTargetAcc.email,
                  targetPool,
                  errorObj: errObj,
                  message: errObj?.message || `HTTP ${upRes.statusCode}`
                });
                excludedIds.add(routedTargetAcc.id);
                excludedIds.add(`${routedTargetAcc.id}@${targetPool}`);
                const hasFallback =
                  ((routeSpec === "auto_poll" || Boolean(targetTierKey)) &&
                    Boolean(selectBestPersonalRouteCandidate(retryFamily, cfg, excludedIds, tierSelectOpts))) ||
                  Boolean(
                    pinnedCandidateAcc &&
                    allowTierFallback &&
                    selectPinnedPersonalAccountCandidate(pinnedCandidateAcc, retryFamily, cfg, excludedIds, {
                      explicitPool: pinnedExplicitPool,
                      allowFallback: true
                    })
                  );
                if (hasFallback) {
                  executeUpstreamAttempt(attemptIdx + 1).then(resolve);
                  return;
                }
                const respHeaders = {
                  ...upRes.headers,
                  "content-length": String(errBuf.length),
                  "x-agy-routed-channel": routedTargetAcc?.id || "",
                  "x-agy-routed-pool": targetPool || ""
                };
                delete respHeaders["transfer-encoding"];
                delete respHeaders["Transfer-Encoding"];
                res.writeHead(upRes.statusCode || 403, respHeaders);
                res.end(errBuf);
                resolve();
              });
              return;
            }
            if (upRes.statusCode === 429) {
              const errChunks = [];
              let errLen = 0;
              upRes.on("data", (c) => {
                if (errLen < 65536) {
                  errChunks.push(c);
                  errLen += c.length;
                }
              });
              upRes.on("end", async () => {
                const errBuf = Buffer.concat(errChunks);
                const errObj = parseHttpErrorDetails(429, errBuf, upRes.headers["content-encoding"], reqUrl);
                const errCombined = `${errObj?.reason || ""} ${errObj?.message || ""} ${errObj?.detailMessage || ""}`;
                const isQuotaExhausted429 = /QUOTA_EXHAUSTED|Individual quota reached|quota reached|Resets in/i.test(errCombined);
                let isLongQuotaExhausted = false;
                if (isQuotaExhausted429) {
                  const resetInfo = parseQuotaExhaustedResetMs(errCombined);
                  const untilMs = resetInfo ? resetInfo.resetAtMs : (Date.now() + 600000);
                  const resetTime = resetInfo ? resetInfo.resetTime : new Date(untilMs).toISOString();
                  isLongQuotaExhausted = untilMs - Date.now() >= 600000;
                  const familyKey = String(retryFamily || baseFamily || rawModel).trim().toLowerCase();
                  if (familyKey) {
                    if (!routedTargetAcc.quotaExhaustedByModel || typeof routedTargetAcc.quotaExhaustedByModel !== "object") {
                      routedTargetAcc.quotaExhaustedByModel = {};
                    }
                    routedTargetAcc.quotaExhaustedByModel[familyKey] = {
                      until: untilMs,
                      resetTime,
                      at: Date.now(),
                      reason: errObj?.reason || "QUOTA_EXHAUSTED",
                      message: String(errObj?.message || "").slice(0, 300)
                    };
                    applyQuotaExhaustedOverridesToQuota(routedTargetAcc, routedTargetAcc.cachedQuota);
                    if (routedTargetAcc.cachedQuotaByPool?.[targetPool]) {
                      applyQuotaExhaustedOverridesToQuota(routedTargetAcc, routedTargetAcc.cachedQuotaByPool[targetPool]);
                    }
                  }
                  routedTargetAcc.routeBlockedReason = "";
                  const list = Array.isArray(cfg.__meta__?.recentProxyErrors) ? cfg.__meta__.recentProxyErrors : [];
                  list.unshift({
                    at: new Date().toISOString(),
                    statusCode: 429,
                    endpoint: reqUrl,
                    rawModel,
                    mappedModel: parsedBodyJson?.model || rawModel,
                    baseFamily,
                    routeSpec,
                    targetChannelId: routedTargetAcc.id,
                    targetEmail: routedTargetAcc.email,
                    targetPool,
                    reason: errObj?.reason || "QUOTA_EXHAUSTED",
                    category: "quota_exhausted",
                    validationUrl: "",
                    message: String(errObj?.message || "HTTP 429: QUOTA_EXHAUSTED").slice(0, 600)
                  });
                  if (!cfg.__meta__ || typeof cfg.__meta__ !== "object") cfg.__meta__ = {};
                  cfg.__meta__.recentProxyErrors = list.slice(0, 15);
                  writeRelayConfig(cfg);
                  excludedIds.add(routedTargetAcc.id);
                }
                excludedIds.add(`${routedTargetAcc.id}@${targetPool}`);
                const altPool = targetPool === "prod" ? "daily" : "prod";
                const hasExplicitPoolLock = typeof routeSpec === "string" &&
                  routeSpec.startsWith("account:") &&
                  routeSpec.indexOf("#") >= 0 &&
                  routeSpec.indexOf("@", routeSpec.indexOf("#")) >= 0;
                const hasNextCandidate = (routeSpec === "auto_poll" || Boolean(targetTierKey))
                  ? Boolean(selectBestPersonalRouteCandidate(retryFamily, cfg, excludedIds, tierSelectOpts))
                  : (pinnedCandidateAcc && allowTierFallback
                      ? Boolean(
                          selectPinnedPersonalAccountCandidate(pinnedCandidateAcc, retryFamily, cfg, excludedIds, {
                            explicitPool: pinnedExplicitPool,
                            allowFallback: true
                          })
                        )
                      : (!isQuotaExhausted429 && !hasExplicitPoolLock && !excludedIds.has(`${routedTargetAcc.id}@${altPool}`)));
                if (hasNextCandidate) {
                  if (!isLongQuotaExhausted) {
                    setTimeout(() => {
                      probeChannelQuotaSnapshot(routedTargetAcc.id).catch(() => {});
                    }, 500);
                  }
                  executeUpstreamAttempt(attemptIdx + 1).then(resolve);
                  return;
                }
                if (
                  autoRetryEnabled &&
                  !res.headersSent &&
                  !clientAborted &&
                  rateLimit429BackoffCount < RATE_LIMIT_429_BACKOFF_MS.length
                ) {
                  attemptSettled = true;
                  const delayMs = parseRetryAfterMs(upRes.headers, RATE_LIMIT_429_BACKOFF_MS[rateLimit429BackoffCount++]);
                  const canContinue = await sleepAbortable(delayMs);
                  if (canContinue) {
                    excludedIds.clear();
                    executeUpstreamAttempt(0).then(resolve);
                    return;
                  }
                  if (!res.headersSent && !res.writableEnded) {
                    res.writeHead(429, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: { code: 429, message: "Upstream 429 rate limit after client abort" } }));
                  }
                  resolve();
                  return;
                }
                const respHeaders = {
                  ...upRes.headers,
                  "content-length": String(errBuf.length),
                  "x-agy-routed-channel": routedTargetAcc?.id || "",
                  "x-agy-routed-pool": targetPool || ""
                };
                delete respHeaders["transfer-encoding"];
                delete respHeaders["Transfer-Encoding"];
                res.writeHead(429, respHeaders);
                res.end(errBuf);
                resolve();
              });
              return;
            }
            if (isHelperNotFoundRetry) {
              excludedIds.add(routedTargetAcc.id);
              excludedIds.add(`${routedTargetAcc.id}@${targetPool}`);
              const hasNextCandidate = (routeSpec === "auto_poll" || Boolean(targetTierKey))
                ? Boolean(selectBestPersonalRouteCandidate(retryFamily, cfg, excludedIds, tierSelectOpts))
                : Boolean(
                    pinnedCandidateAcc &&
                    allowTierFallback &&
                    selectPinnedPersonalAccountCandidate(pinnedCandidateAcc, retryFamily, cfg, excludedIds, {
                      explicitPool: pinnedExplicitPool,
                      allowFallback: true
                    })
                  );
              if (hasNextCandidate) {
                upRes.resume();
                executeUpstreamAttempt(attemptIdx + 1).then(resolve);
                return;
              }
            }
          }

          if (
            autoRetryEnabled &&
            !res.headersSent &&
            !clientAborted &&
            upRes.statusCode === 429 &&
            rateLimit429BackoffCount < RATE_LIMIT_429_BACKOFF_MS.length
          ) {
            attemptSettled = true;
            upRes.resume();
            const delayMs = parseRetryAfterMs(upRes.headers, RATE_LIMIT_429_BACKOFF_MS[rateLimit429BackoffCount++]);
            const canContinue = await sleepAbortable(delayMs);
            if (canContinue) {
              excludedIds.clear();
              executeUpstreamAttempt(0).then(resolve);
              return;
            }
            if (!res.headersSent && !res.writableEnded) {
              res.writeHead(429, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ error: { code: 429, message: "Upstream 429 rate limit after client abort" } }));
            }
            resolve();
            return;
          }

          if (isLoadCodeAssistEndpoint && upRes.statusCode === 200) {
            const chunks = [];
            upRes.on("data", (c) => chunks.push(c));
            upRes.on("end", () => {
              const respBuf = Buffer.concat(chunks);
              try {
                const decodedBuf = decodeCompressedBody(respBuf, upRes.headers["content-encoding"]);
                const respJson = JSON.parse(decodedBuf.toString("utf8"));
                const cPid = String(
                  respJson?.cloudaicompanionProject?.id ||
                  respJson?.cloudaicompanionProject ||
                  ""
                ).trim();
                if (cPid && !isDowngradedConsumerPoolProject(cPid) && activePersonalAcc) {
                  activePersonalAcc.companionProjectId = cPid;
                  if (activePersonalAcc.cachedQuota && typeof activePersonalAcc.cachedQuota === "object") {
                    activePersonalAcc.cachedQuota.companionProjectId = cPid;
                  }
                  writeRelayConfig(cfg);
                }
              } catch {}
              const respHeaders = { ...upRes.headers, "content-length": String(respBuf.length) };
              delete respHeaders["transfer-encoding"];
              delete respHeaders["Transfer-Encoding"];
              res.writeHead(upRes.statusCode || 200, respHeaders);
              res.end(respBuf);
              const isLiveGcpForLoad = Boolean(
                instMeta?.lastAppliedGcpProject ||
                (!ctx.isIsolatedInstance && cfg.__meta__?.lastAppliedGcpProject)
              );
              if (!isLiveGcpForLoad && hasActivePersonalRoutingConfig(cfg)) {
                const nowMs = Date.now();
                const lastSyncAt = Math.max(
                  Number(instMeta?.cloudCodeProxySyncedAt || 0),
                  Number(cfg.__meta__?.cloudCodeProxySyncedAt || 0)
                );
                if (
                  nowMs - lastSyncAt > 8000 &&
                  nowMs - Number(globalThis.__agyLastAutonomousLoadRemountAt || 0) > 15000
                ) {
                  globalThis.__agyLastAutonomousLoadRemountAt = nowMs;
                  const remountUrl = getActiveCloudCodeProxyUrl(cfg);
                  const remountTimer = setTimeout(() => {
                    persistAndSyncProxyUrl(remountUrl, { force: true }).catch(() => {});
                  }, 200);
                  if (typeof remountTimer.unref === "function") remountTimer.unref();
                }
              }
              resolve();
            });
            return;
          }

          if (isFetchModelsEndpoint && upRes.statusCode === 200) {
            const chunks = [];
            upRes.on("data", (c) => chunks.push(c));
            upRes.on("end", () => {
              let respBuf = Buffer.concat(chunks);
              let modified = false;
              try {
                const decodedBuf = decodeCompressedBody(respBuf, upRes.headers["content-encoding"]);
                const respJson = JSON.parse(decodedBuf.toString("utf8"));
                if (respJson?.models && typeof respJson.models === "object") {
                  if (learnModelsFromCloudCodeResponse(cfg, respJson)) {
                    writeRelayConfig(cfg);
                  }
                  const routeMap = cfg.routing?.models || {};
                  const curPool = getActivePersonalQuotaPool(cfg);
                  for (const [mKey, mObj] of Object.entries(respJson.models)) {
                    if (!mObj || typeof mObj !== "object" || /disabled$/i.test(mKey)) continue;
                    const mFamily = resolveBaseModelFamilyFromId(mKey, cfg);
                    const mResolved = resolveInternalHelperRoute(mKey, mFamily, cfg);
                    const mEffectiveFamily = mResolved.routingFamily || mFamily || mKey;
                    const rSpec = mResolved.routeSpec;
                    const rTierKey = parseTierRouteSpec(rSpec);
                    let tAcc = null;
                    let tPool = curPool;
                    if (rSpec === "auto_poll" || rTierKey) {
                      const selectOpts = rTierKey
                        ? {
                            preferredTierKey: rTierKey,
                            allowFallback: allowTierFallback,
                            ...(mResolved.isInternalHelper ? { allowGroupFallback: true } : {})
                          }
                        : (mResolved.isInternalHelper ? { allowGroupFallback: true } : null);
                      let bestCand = selectBestPersonalRouteCandidate(
                        mEffectiveFamily,
                        cfg,
                        null,
                        selectOpts
                      );
                      if (!bestCand && (!rTierKey || allowTierFallback) && !selectOpts?.allowGroupFallback && !isArgonGatedLabelOrId(mEffectiveFamily)) {
                        bestCand = selectBestPersonalRouteCandidate(
                          mEffectiveFamily,
                          cfg,
                          null,
                          { ...(selectOpts || {}), allowGroupFallback: true }
                        );
                      }
                      if (bestCand) {
                        tAcc = bestCand.acc;
                        tPool = bestCand.pool;
                      }
                    } else if (typeof rSpec === "string" && rSpec.startsWith("account:")) {
                      const rawRef = rSpec.slice(8).trim();
                      const hashIdx = rawRef.indexOf("#");
                      const poolAtIdx = hashIdx >= 0 ? rawRef.indexOf("@", hashIdx) : -1;
                      const refId = poolAtIdx >= 0 ? rawRef.slice(0, poolAtIdx) : rawRef;
                      const expPool = poolAtIdx >= 0 ? rawRef.slice(poolAtIdx + 1) : "";
                      const refAcc = cfg.accounts?.[refId] || (!refId.includes("#") ? cfg.accounts?.[`${refId}#personal`] : null);
                      const normExpPool = expPool ? normalizePersonalQuotaPool(expPool) : "";
                      if (refAcc && allowTierFallback) {
                        const resolvedPinned = selectPinnedPersonalAccountCandidate(refAcc, mEffectiveFamily, cfg, null, {
                          explicitPool: normExpPool,
                          allowFallback: true
                        });
                        if (resolvedPinned) {
                          tAcc = resolvedPinned.acc;
                          tPool = resolvedPinned.pool;
                        }
                      } else {
                        tAcc = refAcc;
                        if (normExpPool) tPool = normExpPool;
                      }
                    } else if (
                      rSpec === "follow_current" &&
                      cfg.routing?.autoRelayOnLowQuota !== false &&
                      activePersonalAcc &&
                      isPersonalAccountLowQuotaForModel(activePersonalAcc, mEffectiveFamily, curPool, cfg)
                    ) {
                      const relayCand = selectBestPersonalRouteCandidate(mEffectiveFamily, cfg, null, { allowGroupFallback: true });
                      if (relayCand && relayCand.acc.id !== activePersonalAcc.id) {
                        tAcc = relayCand.acc;
                        tPool = relayCand.pool;
                      }
                    }
                    if (tAcc && tAcc.channelType !== "gcp" && !tAcc.gcpProjectId) {
                      const curFraction = mObj.quotaInfo?.remainingFraction !== undefined
                        ? Number(mObj.quotaInfo.remainingFraction)
                        : (mObj.quotaInfo?.resetTime ? 0 : 1);
                      const tQuota = tAcc.cachedQuotaByPool?.[tPool] || tAcc.cachedQuota;
                      const snapModels = tQuota?.availableModels || [];
                      const matchedModel = snapModels.find((item) => {
                        const itemId = item.modelId || item.label || "";
                        return itemId.toLowerCase() === mEffectiveFamily.toLowerCase() || isSameModelFamily(itemId, mEffectiveFamily);
                      }) || null;
                      const hasGroupMatch = Boolean(matchedModel || findQuotaGroupForModel(tQuota?.quotaGroups || [], mEffectiveFamily, null));
                      const tDual = hasGroupMatch ? extractModelDualQuota(tQuota, matchedModel, mEffectiveFamily) : { weeklyPct: 0, fiveHourPct: 0 };
                      if (
                        curFraction <= 0 &&
                        hasGroupMatch &&
                        (matchedModel ? (matchedModel.remainingPct > 0 || (tDual.weeklyPct > 0 && tDual.fiveHourPct > 0)) : (tDual.weeklyPct > 0 && tDual.fiveHourPct > 0))
                      ) {
                        if (!mObj.quotaInfo) mObj.quotaInfo = {};
                        mObj.quotaInfo.remainingFraction = 0.01;
                        modified = true;
                      }
                    }
                  }
                  if (modified) {
                    respBuf = Buffer.from(JSON.stringify(respJson), "utf8");
                  }
                }
              } catch {}
              const respHeaders = { ...upRes.headers, "content-length": String(respBuf.length) };
              if (modified) {
                delete respHeaders["content-encoding"];
                delete respHeaders["Content-Encoding"];
              }
              delete respHeaders["transfer-encoding"];
              delete respHeaders["Transfer-Encoding"];
              res.writeHead(upRes.statusCode || 200, respHeaders);
              res.end(respBuf);
              resolve();
            });
            return;
          }

          res.writeHead(upRes.statusCode || 200, {
            ...upRes.headers,
            "x-agy-routed-channel": routedTargetAcc?.id || "",
            "x-agy-routed-pool": targetPool || ""
          });
          let firstChunkAt = 0;
          const streamSampleChunks = [];
          let streamSampleLen = 0;
          const isErrorStatus = Number(upRes.statusCode || 200) >= 400;
          const errSampleChunks = [];
          let errSampleLen = 0;
          upRes.on("data", (chunk) => {
            if (!firstChunkAt) firstChunkAt = Date.now();
            if (isErrorStatus && errSampleLen < 16384) {
              errSampleChunks.push(chunk);
              errSampleLen += chunk.length;
            }
            if (isStreamOrGenerate && !upRes.headers["content-encoding"] && streamSampleLen < 524288) {
              streamSampleChunks.push(chunk);
              streamSampleLen += chunk.length;
            }
            try { res.write(chunk); } catch {}
          });
          upRes.on("end", () => {
            if (isErrorStatus) {
              const errObj = parseHttpErrorDetails(upRes.statusCode, Buffer.concat(errSampleChunks), upRes.headers["content-encoding"], reqUrl);
              recordProxyFailure(cfg, {
                statusCode: upRes.statusCode,
                endpoint: reqUrl,
                rawModel,
                mappedModel: parsedBodyJson?.model || rawModel,
                baseFamily,
                routeSpec,
                targetChannelId: routedTargetAcc?.id || "",
                targetEmail: routedTargetAcc?.email || "",
                targetPool,
                errorObj: errObj,
                message: errObj?.message || `HTTP ${upRes.statusCode}`
              });
            } else if (isStreamOrGenerate && routedTargetAcc?.id && (routedTargetAcc.lastProbeError || routedTargetAcc.routeBlockedUntil || routedTargetAcc.lastTokenRefreshError)) {
              delete routedTargetAcc.lastProbeError;
              delete routedTargetAcc.routeBlockedUntil;
              delete routedTargetAcc.routeBlockedReason;
              delete routedTargetAcc.lastTokenRefreshError;
              writeRelayConfig(cfg);
            }
            if (isStreamOrGenerate && streamSampleChunks.length > 0) {
              try {
                const endAt = Date.now();
                const text = Buffer.concat(streamSampleChunks).toString("utf8");
                const promptMatches = [...text.matchAll(/"promptTokenCount"\s*:\s*(\d+)/g)];
                const candMatches = [...text.matchAll(/"candidatesTokenCount"\s*:\s*(\d+)/g)];
                const thoughtMatches = [...text.matchAll(/"thoughtsTokenCount"\s*:\s*(\d+)/g)];
                const totalMatches = [...text.matchAll(/"totalTokenCount"\s*:\s*(\d+)/g)];
                const inTok = promptMatches.length > 0 ? Number(promptMatches[promptMatches.length - 1][1]) : 0;
                const candTok = candMatches.length > 0 ? Number(candMatches[candMatches.length - 1][1]) : 0;
                const thTok = thoughtMatches.length > 0 ? Number(thoughtMatches[thoughtMatches.length - 1][1]) : 0;
                const totTok = totalMatches.length > 0 ? Number(totalMatches[totalMatches.length - 1][1]) : (inTok + candTok + thTok);
                const outTok = (candTok + thTok) > 0 ? (candTok + thTok) : Math.max(0, Math.round(text.length / 12));
                const elapsedSec = Math.max(0.25, (endAt - (firstChunkAt || reqStartAt)) / 1000);
                const speed = Math.round((outTok / elapsedSec) * 10) / 10;
                if (outTok > 0 && speed > 0) {
                  const freshCfg = readRelayConfig();
                  if (!freshCfg.__meta__) freshCfg.__meta__ = {};
                  const prevTel = freshCfg.__meta__.telemetry || {};
                  const prevSamples = Number(prevTel.proxySampleCount || 0);
                  const prevAvg = Number(prevTel.proxyAvgTokPerSec || speed);
                  const nextAvg = Math.round((((prevAvg * prevSamples) + speed) / (prevSamples + 1)) * 10) / 10;
                  freshCfg.__meta__.telemetry = {
                    ...prevTel,
                    lastTokPerSec: speed,
                    proxyAvgTokPerSec: nextAvg,
                    proxySampleCount: prevSamples + 1,
                    lastInputTokens: inTok,
                    lastOutputTokens: outTok,
                    lastTotalTokens: totTok || (inTok + outTok),
                    updatedAt: Date.now()
                  };
                  writeRelayConfig(freshCfg);
                }
              } catch {}
            }
            try { res.end(); } catch {}
            if (routedTargetAcc?.id && isStreamOrGenerate) {
              schedulePostStreamBackgroundQuotaProbe(routedTargetAcc.id);
            }
            resolve();
          });
        }
      );
      upReq.on("error", async (err) => {
        if (attemptSettled) return;
        attemptSettled = true;
        if (
          autoRetryEnabled &&
          !res.headersSent &&
          !clientAborted &&
          networkRetryCount < NETWORK_BACKOFF_MS.length
        ) {
          const delayMs = NETWORK_BACKOFF_MS[networkRetryCount++];
          const canContinue = await sleepAbortable(delayMs);
          if (canContinue) {
            executeUpstreamAttempt(attemptIdx).then(resolve);
            return;
          }
        }
        if (!res.headersSent) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        } else {
          try { res.end(); } catch {}
        }
        resolve();
      });
      upReq.on("timeout", async () => {
        if (attemptSettled) return;
        attemptSettled = true;
        upReq.destroy();
        if (
          autoRetryEnabled &&
          !res.headersSent &&
          !clientAborted &&
          networkRetryCount < NETWORK_BACKOFF_MS.length
        ) {
          const delayMs = NETWORK_BACKOFF_MS[networkRetryCount++];
          const canContinue = await sleepAbortable(delayMs);
          if (canContinue) {
            executeUpstreamAttempt(attemptIdx).then(resolve);
            return;
          }
        }
        if (!res.headersSent) {
          res.writeHead(504, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Upstream CloudCode timeout" }));
        } else {
          try { res.end(); } catch {}
        }
        resolve();
      });
      if (outBodyBuf.length > 0) {
        upReq.write(outBodyBuf);
      }
      upReq.end();
    });
  };

  try {
    await executeUpstreamAttempt(0);
  } finally {
    req.off("aborted", markClientAborted);
    res.off("close", markClientAborted);
  }
}

const CLOUDCODE_PROXY_CANDIDATE_PORTS = [8091, 8092, 8093, 8094, 8095, 8096, 8097, 8098, 8099, 0];
globalThis.__agyCloudCodeProxyHandler = proxyCloudCodeRequest;

export function getActiveCloudCodeProxyUrl(cfg = null) {
  const boundPort = Number(globalThis.__agyCloudCodeProxyPort || 0);
  if (Number.isInteger(boundPort) && boundPort >= 1024 && boundPort <= 65535) {
    return `http://127.0.0.1:${boundPort}`;
  }
  const memUrl = String(globalThis.__agyCloudCodeProxyUrl || "").trim();
  if (isValidLocalCloudCodeProxyUrl(memUrl)) {
    return memUrl;
  }
  const ctx = resolveCurrentInstanceContext();
  const instSaved = cfg ? String(getInstanceMeta(cfg, ctx)?.cloudCodeProxyUrl || "").trim() : "";
  if (isValidLocalCloudCodeProxyUrl(instSaved)) {
    return instSaved;
  }
  const saved = !ctx.isIsolatedInstance ? String(cfg?.__meta__?.cloudCodeProxyUrl || "").trim() : "";
  if (isValidLocalCloudCodeProxyUrl(saved)) {
    return saved;
  }
  return ctx.isIsolatedInstance ? "http://127.0.0.1:8092" : "http://127.0.0.1:8091";
}

function isLocalProxyUrlListeningInProcess(proxyUrl) {
  const srv = globalThis.__agyCloudCodeProxyServer;
  const port = Number(globalThis.__agyCloudCodeProxyPort || 0);
  if (!srv || !srv.listening || port < 1024 || port > 65535) return false;
  return `http://127.0.0.1:${port}` === String(proxyUrl || "").trim();
}

async function persistAndSyncProxyUrl(proxyUrl, opts = {}) {
  const force = Boolean(opts?.force);
  const effectiveUrl = String(proxyUrl || "").trim();
  if (!isValidLocalCloudCodeProxyUrl(effectiveUrl)) return;
  const alive = isLocalProxyUrlListeningInProcess(effectiveUrl) || (await verifyLocalCloudCodeProxyAlive(effectiveUrl));
  if (!alive) return;
  globalThis.__agyCloudCodeProxyUrl = effectiveUrl;
  try {
    const cfg = readRelayConfig();
    const ctx = resolveCurrentInstanceContext();
    const instMeta = getInstanceMeta(cfg, ctx);
    const isLiveGcp = Boolean(instMeta.lastAppliedGcpProject || (!ctx.isIsolatedInstance && cfg.__meta__?.lastAppliedGcpProject));
    const hasPersonalRouting = hasActivePersonalRoutingConfig(cfg);
    const isLocalProxy = !isLiveGcp && hasPersonalRouting;
    const directUpstreamUrl = isLiveGcp
      ? "https://cloudcode-pa.googleapis.com"
      : "https://daily-cloudcode-pa.googleapis.com";
    const desiredUrl = isLocalProxy ? effectiveUrl : directUpstreamUrl;
    const desiredMode = isLocalProxy ? "local_proxy" : "direct";
    const prevMode = instMeta.cloudCodeProxyMode;
    const prevPid = Number(instMeta.cloudCodeProxyPid || 0);
    const prevUrl = instMeta.cloudCodeProxyUrl || "";
    let changed = false;
    if (prevUrl !== desiredUrl || prevMode !== desiredMode) {
      instMeta.cloudCodeProxyUrl = desiredUrl;
      instMeta.cloudCodeProxyMode = desiredMode;
      changed = true;
    }
    if (!ctx.isIsolatedInstance && (cfg.__meta__.cloudCodeProxyUrl !== desiredUrl || cfg.__meta__.cloudCodeProxyMode !== desiredMode)) {
      cfg.__meta__.cloudCodeProxyUrl = desiredUrl;
      cfg.__meta__.cloudCodeProxyMode = desiredMode;
      changed = true;
    }
    const ls = discoverLanguageServer(false);
    const nowMs = Date.now();
    const syncedAgo = nowMs - Number(instMeta.cloudCodeProxySyncedAt || 0);
    const driftedToDirect = isLocalProxy && hasLsDriftedToDirectCloudCodeUrl(ctx.lsLogFile, effectiveUrl);
    const driftOnlyTrigger = Boolean(driftedToDirect && !force && !changed && prevPid === ls?.pid && syncedAgo >= 0 && syncedAgo <= 45000);
    const driftDebounced = driftOnlyTrigger && (nowMs - Number(globalThis.__agyLastDriftRemountAt || 0) < 4000);
    const shouldCallRpc = Boolean(
      ls &&
      (isLocalProxy || (prevMode === "local_proxy" && prevPid === ls.pid)) &&
      (force || changed || prevPid !== ls.pid || prevUrl !== desiredUrl || (driftedToDirect && !driftDebounced) || syncedAgo < 0 || syncedAgo > 45000)
    );
    if (shouldCallRpc) {
      const nowSyncAt = Date.now();
      if (driftedToDirect) {
        globalThis.__agyLastDriftRemountAt = nowSyncAt;
      }
      instMeta.cloudCodeProxyPid = ls.pid;
      instMeta.cloudCodeProxySyncedAt = nowSyncAt;
      if (!ctx.isIsolatedInstance) {
        cfg.__meta__.cloudCodeProxyPid = ls.pid;
        cfg.__meta__.cloudCodeProxySyncedAt = nowSyncAt;
      }
      changed = true;
      callLsRpc(ls, "SetCloudCodeURL", { url: desiredUrl }).catch(() => {});
    }
    if (changed) {
      writeRelayConfig(cfg);
    }
  } catch {}
}

export function ensureCloudCodeProxyServer() {
  if (globalThis.__agyCloudCodeProxyServer) {
    if (globalThis.__agyCloudCodeProxyPort && !globalThis.__agyCloudCodeProxyUrl) {
      persistAndSyncProxyUrl(`http://127.0.0.1:${globalThis.__agyCloudCodeProxyPort}`).catch(() => {});
    }
    return globalThis.__agyCloudCodeProxyServer;
  }

  const createProxyHttpServer = () =>
    http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const rawBuf = Buffer.concat(chunks);
        const handler = globalThis.__agyCloudCodeProxyHandler || proxyCloudCodeRequest;
        try {
          await handler(req, res, rawBuf);
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
        }
      });
    });

  const tryBindCandidateIndex = (idx) => {
    if (idx >= CLOUDCODE_PROXY_CANDIDATE_PORTS.length) return;
    const candidatePort = CLOUDCODE_PROXY_CANDIDATE_PORTS[idx];
    const srv = createProxyHttpServer();

    srv.once("error", async (err) => {
      try { srv.close(); } catch {}
      if (err && err.code === "EADDRINUSE" && candidatePort > 0) {
        const isOurProxy = await verifyLocalCloudCodeProxyAlive(`http://127.0.0.1:${candidatePort}`, { requireSamePid: true });
        if (isOurProxy) {
          globalThis.__agyCloudCodeProxyPort = candidatePort;
          persistAndSyncProxyUrl(`http://127.0.0.1:${candidatePort}`).catch(() => {});
          return;
        }
      }
      tryBindCandidateIndex(idx + 1);
    });

    srv.once("listening", () => {
      const actualPort = srv.address()?.port || candidatePort || 8091;
      srv.unref();
      globalThis.__agyCloudCodeProxyServer = srv;
      globalThis.__agyCloudCodeProxyPort = actualPort;
      persistAndSyncProxyUrl(`http://127.0.0.1:${actualPort}`).catch(() => {});
    });

    srv.listen(candidatePort, "127.0.0.1");
  };

  tryBindCandidateIndex(0);
  return globalThis.__agyCloudCodeProxyServer || null;
}

export function startCloudCodeUrlDriftWatchdog() {
  if (globalThis.__agyCloudCodeDriftWatchdogStarted) return;
  globalThis.__agyCloudCodeDriftWatchdogStarted = true;
  let lastSize = -1;
  let lastMtimeMs = -1;
  const timer = setInterval(async () => {
    try {
      const ctx = resolveCurrentInstanceContext();
      const cfg = readRelayConfig();
      const instMeta = getInstanceMeta(cfg, ctx);
      const isLiveGcp = Boolean(instMeta.lastAppliedGcpProject || (!ctx.isIsolatedInstance && cfg.__meta__?.lastAppliedGcpProject));
      const hasPersonalRouting = hasActivePersonalRoutingConfig(cfg);
      if (isLiveGcp || !hasPersonalRouting) return;
      const proxyUrl = getActiveCloudCodeProxyUrl(cfg);
      if (!isValidLocalCloudCodeProxyUrl(proxyUrl)) return;
      const alive = isLocalProxyUrlListeningInProcess(proxyUrl) || (await verifyLocalCloudCodeProxyAlive(proxyUrl));
      if (!alive) {
        ensureCloudCodeProxyServer();
        return;
      }
      const syncedAt = Math.max(
        Number(instMeta.cloudCodeProxySyncedAt || 0),
        !ctx.isIsolatedInstance ? Number(cfg.__meta__?.cloudCodeProxySyncedAt || 0) : 0
      );
      const keepaliveDue = Date.now() - syncedAt > 45000;
      let logChanged = false;
      if (ctx?.lsLogFile && fs.existsSync(ctx.lsLogFile)) {
        const st = fs.statSync(ctx.lsLogFile);
        if (st.size !== lastSize || st.mtimeMs !== lastMtimeMs) {
          lastSize = st.size;
          lastMtimeMs = st.mtimeMs;
          logChanged = true;
        }
      }
      if (!logChanged && !keepaliveDue) return;
      if (keepaliveDue || hasLsDriftedToDirectCloudCodeUrl(ctx.lsLogFile, proxyUrl)) {
        await persistAndSyncProxyUrl(proxyUrl);
      }
    } catch {}
  }, 2000);
  if (typeof timer.unref === "function") timer.unref();
}

function tryLaunchCloudCodeProxyOnStartup() {
  const isSidecarDaemon =
    Boolean(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) ||
    Boolean(process.env.PORT) ||
    process.argv.some((a) => /main\.mjs$/i.test(String(a)));
  if (isSidecarDaemon) {
    ensureCloudCodeProxyServer();
    startCloudCodeUrlDriftWatchdog();
  }
}

tryLaunchCloudCodeProxyOnStartup();

export async function routeChannelEphemeral(accountId) {
  const cfg = readRelayConfig();
  normalizeAccountChannels(cfg);
  const target = cfg.accounts?.[accountId];
  if (!target || target.channelType === "gcp" || target.gcpProjectId) {
    return { routed: false, error: `Personal channel not found: ${accountId}` };
  }

  const isLiveGcp = Boolean(cfg.__meta__?.lastAppliedGcpProject);
  if (!isLiveGcp) {
    const ls = discoverLanguageServer(false) || discoverLanguageServer(true);
    const proxyUrl = getActiveCloudCodeProxyUrl(cfg);
    const alive = isValidLocalCloudCodeProxyUrl(proxyUrl) && (
      isLocalProxyUrlListeningInProcess(proxyUrl) ||
      (await verifyLocalCloudCodeProxyAlive(proxyUrl))
    );
    if (ls && alive) {
      await callLsRpc(ls, "SetCloudCodeURL", { url: proxyUrl }).catch(() => {});
      cfg.__meta__.cloudCodeProxyPid = ls.pid;
      cfg.__meta__.cloudCodeProxyMode = "local_proxy";
      cfg.__meta__.cloudCodeProxyUrl = proxyUrl;
    } else if (!alive) {
      ensureCloudCodeProxyServer();
    }
  }

  cfg.__meta__.lastRoutedChannelId = target.id;
  writeRelayConfig(cfg);

  return {
    routed: true,
    channelId: target.id,
    email: target.email,
    gcpProjectId: ""
  };
}
