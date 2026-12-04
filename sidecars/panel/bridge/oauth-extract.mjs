// 从本机 Antigravity PE64 二进制动态提取官方 OAuth Client ID 与 Secret（零源码硬编码）

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const OAUTH_CLIENT_ID_RE = /^\d+-[\w-]+\.apps\.googleusercontent\.com$/;
const OAUTH_CLIENT_SECRET_RE = /^GOCSPX-[\w-]+$/;

const PE_ID_LEN_OP = Buffer.from([0x48, 0xc7, 0x40, 0x08]);
const PE_SEC_LEN_OP = Buffer.from([0x48, 0xc7, 0x40, 0x18]);
const PE_LEA_RIP_OP = Buffer.from([0x48, 0x8d, 0x0d]);
const PE_BETWEEN_OP = Buffer.from([0x48, 0x89, 0x08, 0x48, 0xc7, 0x40, 0x18]);
const RDATA_ID_RE = /\d{6,20}-[\w-]{16,64}\.apps\.googleusercontent\.com/g;
const RDATA_SEC_RE = /GOCSPX-[\w-]{12,64}/g;

let cachedNativeOAuthClients = null;

function isRipRelLea(buf, pos) {
  if (!buf || pos < 0 || pos + 7 > buf.length) return false;
  const rex = buf[pos];
  return (rex === 0x48 || rex === 0x4c) && buf[pos + 1] === 0x8d && (buf[pos + 2] & 0xc7) === 0x05;
}

function isStoreToRax(buf, pos) {
  if (!buf || pos < 0 || pos + 3 > buf.length) return false;
  const rex = buf[pos];
  const modrm = buf[pos + 2];
  return (rex === 0x48 || rex === 0x4c) && buf[pos + 1] === 0x89 && (modrm & 0xc7) === 0x00 && (modrm & 0x38) !== 0x20;
}

function resolveHomeDir() {
  const realEnv = String(process.env.AGY_REAL_USERPROFILE || "").trim();
  if (realEnv && fs.existsSync(realEnv)) return path.normalize(realEnv);
  return os.homedir();
}

export function parsePeTextAndRdata(headerBuf) {
  if (!Buffer.isBuffer(headerBuf) || headerBuf.length < 64) return null;
  const pe = headerBuf.readUInt16LE(0) === 0x5a4d ? headerBuf.readUInt32LE(60) : 0;
  if (!pe || pe + 24 > headerBuf.length || headerBuf.readUInt32LE(pe) !== 0x4550 || headerBuf.readUInt16LE(pe + 4) !== 0x8664) {
    return null;
  }
  const count = headerBuf.readUInt16LE(pe + 6);
  const table = pe + 24 + headerBuf.readUInt16LE(pe + 20);
  if (table + count * 40 > headerBuf.length) return null;

  let text = null;
  let rodata = null;
  for (let i = 0; i < count; i += 1) {
    const offset = table + i * 40;
    const name = headerBuf.toString("ascii", offset, offset + 8).replace(/\0+$/, "");
    const section = {
      name,
      rva: headerBuf.readUInt32LE(offset + 12),
      size: headerBuf.readUInt32LE(offset + 16),
      start: headerBuf.readUInt32LE(offset + 20)
    };
    if (name === ".text") text = section;
    else if (name === ".rdata") rodata = section;
  }
  return text && rodata ? { text, rodata } : null;
}

export function scanGoOAuthInitializerMatches(machineCode, textRva, rodata) {
  const matches = [];
  for (
    let i = machineCode.indexOf(PE_ID_LEN_OP);
    i >= 0 && i + 33 <= machineCode.length;
    i = machineCode.indexOf(PE_ID_LEN_OP, i + 1)
  ) {
    // 兼容 <=2.37.0 (rcx) 与 2.38.0+ (rdx / 任意非 rsp 通用寄存器) 的 Go x64 字符串对初始化指令序列
    if (
      !isRipRelLea(machineCode, i + 8) ||
      !isStoreToRax(machineCode, i + 15) ||
      !machineCode.subarray(i + 18, i + 22).equals(PE_SEC_LEN_OP) ||
      !isRipRelLea(machineCode, i + 26)
    ) {
      continue;
    }
    const idLen = machineCode.readUInt32LE(i + 4);
    const secretLen = machineCode.readUInt32LE(i + 22);
    if (idLen <= 0 || idLen > 100 || secretLen <= 0 || secretLen > 100) continue;
    const idRva = textRva + (i + 11) + 4 + machineCode.readInt32LE(i + 11);
    const secretRva = textRva + (i + 29) + 4 + machineCode.readInt32LE(i + 29);
    const idOffset = idRva - rodata.rva;
    const secretOffset = secretRva - rodata.rva;
    if (
      idOffset < 0 ||
      idOffset + idLen > rodata.size ||
      secretOffset < 0 ||
      secretOffset + secretLen > rodata.size
    ) {
      continue;
    }
    matches.push({ idOffset, idLen, secretOffset, secretLen });
  }
  return matches;
}

function inferImmLenBeforeTextOffset(machineCode, textOff) {
  const start = Math.max(0, textOff - 16);
  for (let p = textOff - 4; p >= start; p -= 1) {
    // 匹配 mov qword [reg+off], imm32 中常见的 len=35(0x23) 常量（范围 20..64）
    if (machineCode[p] >= 20 && machineCode[p] <= 64 && machineCode[p + 1] === 0 && machineCode[p + 2] === 0 && machineCode[p + 3] === 0) {
      if (p >= 3 && machineCode[p - 3] === 0x48 && machineCode[p - 2] === 0xc7) {
        return machineCode[p];
      }
      if (p >= 4 && machineCode[p - 4] === 0x48 && machineCode[p - 3] === 0xc7) {
        return machineCode[p];
      }
    }
  }
  return 35;
}

// Tier 2 兜底：若未来编译器重排结构体偏移或溢出栈变量，先收集 .rdata 中的 ID/Secret RVA，再在 .text 内按 RIP 相对寻址临近距离配对
function scanGoRipRelativeProximityPairs(fd, machineCode, textRva, rodata) {
  const idByRva = new Map();
  const secByRva = new Map();
  const chunkSize = 4 * 1024 * 1024;
  const overlap = 4096;

  for (let rel = 0; rel < rodata.size; rel += chunkSize - overlap) {
    const len = Math.min(chunkSize, rodata.size - rel);
    if (len <= 0) break;
    const buf = Buffer.allocUnsafe(len);
    const read = fs.readSync(fd, buf, 0, len, rodata.start + rel);
    if (read <= 0) break;
    const ascii = buf.subarray(0, read).toString("latin1");

    RDATA_ID_RE.lastIndex = 0;
    let idMatch;
    while ((idMatch = RDATA_ID_RE.exec(ascii)) !== null) {
      if (!OAUTH_CLIENT_ID_RE.test(idMatch[0])) continue;
      const rva = rodata.rva + rel + idMatch.index;
      if (!idByRva.has(rva)) idByRva.set(rva, idMatch[0]);
    }

    RDATA_SEC_RE.lastIndex = 0;
    let secMatch;
    while ((secMatch = RDATA_SEC_RE.exec(ascii)) !== null) {
      const rva = rodata.rva + rel + secMatch.index;
      if (!secByRva.has(rva)) {
        secByRva.set(rva, ascii.slice(secMatch.index, secMatch.index + 64));
      }
    }
    if (rel + len >= rodata.size) break;
  }

  if (idByRva.size === 0 || secByRva.size === 0) return [];

  const textRefs = [];
  for (let idx = machineCode.indexOf(0x8d, 1); idx > 0 && idx + 6 <= machineCode.length; idx = machineCode.indexOf(0x8d, idx + 1)) {
    const pos = idx - 1;
    if (!isRipRelLea(machineCode, pos)) continue;
    const targetRva = textRva + (pos + 7) + machineCode.readInt32LE(pos + 3);
    if (idByRva.has(targetRva)) {
      textRefs.push({ pos, kind: "ID", rva: targetRva });
    } else if (secByRva.has(targetRva)) {
      textRefs.push({ pos, kind: "SEC", rva: targetRva });
    }
  }

  const clients = new Map();
  for (let i = 0; i < textRefs.length; i += 1) {
    const ref = textRefs[i];
    if (ref.kind !== "ID") continue;
    let bestSec = null;
    let bestDist = 2049;
    for (let j = 0; j < textRefs.length; j += 1) {
      const cand = textRefs[j];
      if (cand.kind !== "SEC") continue;
      const dist = Math.abs(cand.pos - ref.pos);
      if (dist < bestDist) {
        bestDist = dist;
        bestSec = cand;
      }
    }
    if (!bestSec) continue;
    const rawSec = secByRva.get(bestSec.rva) || "";
    const inferredLen = inferImmLenBeforeTextOffset(machineCode, bestSec.pos);
    let secret = rawSec.slice(0, inferredLen);
    if (!OAUTH_CLIENT_SECRET_RE.test(secret)) {
      const m = /^GOCSPX-[A-Za-z0-9_-]{12,64}/.exec(rawSec);
      secret = m ? m[0] : "";
    }
    const clientId = idByRva.get(ref.rva);
    if (clientId && OAUTH_CLIENT_SECRET_RE.test(secret)) {
      clients.set(clientId, { clientId, clientSecret: secret });
    }
  }
  return Array.from(clients.values()).reverse();
}

function fallbackScanRdataPairs(fd, rodata) {
  const clients = new Map();
  const chunkSize = 2 * 1024 * 1024;
  const overlap = 4096;
  const secretGlobalRe = /GOCSPX-[\w-]{12,64}/g;
  const idGlobalRe = /\d{6,20}-[\w-]{16,64}\.apps\.googleusercontent\.com/g;

  for (let rel = 0; rel < rodata.size; rel += chunkSize - overlap) {
    const len = Math.min(chunkSize, rodata.size - rel);
    if (len <= 0) break;
    const buf = Buffer.allocUnsafe(len);
    const read = fs.readSync(fd, buf, 0, len, rodata.start + rel);
    if (read <= 0) break;
    const ascii = buf.subarray(0, read).toString("latin1");
    secretGlobalRe.lastIndex = 0;
    let secMatch;
    while ((secMatch = secretGlobalRe.exec(ascii)) !== null) {
      let secret = secMatch[0];
      if (secret.length > 35 && /^GOCSPX-[A-Za-z0-9_-]{28}/.test(secret)) {
        secret = secret.slice(0, 35);
      }
      if (!OAUTH_CLIENT_SECRET_RE.test(secret)) continue;
      const winStart = Math.max(0, secMatch.index - 4096);
      const winEnd = Math.min(ascii.length, secMatch.index + secret.length + 4096);
      const win = ascii.slice(winStart, winEnd);
      idGlobalRe.lastIndex = 0;
      const idMatch = idGlobalRe.exec(win);
      if (idMatch && OAUTH_CLIENT_ID_RE.test(idMatch[0])) {
        clients.set(idMatch[0], { clientId: idMatch[0], clientSecret: secret });
      }
    }
    if (rel + len >= rodata.size) break;
  }
  return Array.from(clients.values()).reverse();
}

export function extractNativeOAuthClientsFromFileSync(filePath) {
  if (!filePath) return [];
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 64) return [];

    const headerLen = Math.min(4096, st.size);
    const headerBuf = Buffer.allocUnsafe(headerLen);
    fs.readSync(fd, headerBuf, 0, headerLen, 0);
    const sections = parsePeTextAndRdata(headerBuf);
    if (!sections) return [];

    const { text, rodata } = sections;
    if (text.start + text.size > st.size || rodata.start + rodata.size > st.size) {
      return [];
    }

    const textBuf = Buffer.allocUnsafe(text.size);
    let offset = 0;
    while (offset < text.size) {
      const n = fs.readSync(fd, textBuf, offset, text.size - offset, text.start + offset);
      if (n <= 0) break;
      offset += n;
    }

    const machineCode = textBuf.subarray(0, offset);
    const matches = scanGoOAuthInitializerMatches(machineCode, text.rva, rodata);
    const clients = new Map();
    for (const m of matches) {
      const idBuf = Buffer.allocUnsafe(m.idLen);
      const secBuf = Buffer.allocUnsafe(m.secretLen);
      const idRead = fs.readSync(fd, idBuf, 0, m.idLen, rodata.start + m.idOffset);
      const secRead = fs.readSync(fd, secBuf, 0, m.secretLen, rodata.start + m.secretOffset);
      if (idRead !== m.idLen || secRead !== m.secretLen) continue;
      const clientId = idBuf.toString("ascii");
      const clientSecret = secBuf.toString("ascii");
      if (OAUTH_CLIENT_ID_RE.test(clientId) && OAUTH_CLIENT_SECRET_RE.test(clientSecret)) {
        clients.set(clientId, { clientId, clientSecret });
      }
    }

    if (clients.size > 0) {
      return Array.from(clients.values()).reverse();
    }
    const textProxClients = scanGoRipRelativeProximityPairs(fd, machineCode, text.rva, rodata);
    if (textProxClients.length > 0) {
      return textProxClients;
    }
    return fallbackScanRdataPairs(fd, rodata);
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function collectNativeOAuthBinaryCandidates({ env = process.env, homeDir = resolveHomeDir() } = {}) {
  const seen = new Set();
  const candidates = [];
  const add = (filePath) => {
    const clean = String(filePath || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(clean);
  };
  const addFromInstallRoot = (installRoot) => {
    if (!installRoot) return;
    add(path.join(installRoot, "resources", "bin", "language_server.exe"));
    add(path.join(installRoot, "resources", "app", "extensions", "antigravity", "bin", "language_server_windows_x64.exe"));
  };

  add(env?.ANTIGRAVITY_LS_BIN);
  const hints = [
    env?.ANTIGRAVITY_AGENTAPI_EXE,
    env?.CHROME_DEVTOOLS_MCP_JS,
    process.execPath
  ];
  for (const rawHint of hints) {
    const hint = String(rawHint || "").trim();
    if (!hint) continue;
    const leaf = path.basename(hint).toLowerCase();
    if (/^(?:language_server.*|agy)\.exe$/i.test(leaf)) {
      add(hint);
      continue;
    }
    if (/\.exe$/i.test(leaf)) {
      addFromInstallRoot(path.dirname(hint));
    }
    let cur = hint;
    for (let depth = 0; depth < 8 && cur && path.dirname(cur) !== cur; depth += 1) {
      if (path.basename(cur).toLowerCase() === "resources") {
        addFromInstallRoot(path.dirname(cur));
        break;
      }
      cur = path.dirname(cur);
    }
  }

  const localAppData = String(env?.LOCALAPPDATA || "").trim() || path.join(homeDir, "AppData", "Local");
  const programFiles = String(env?.ProgramFiles || "").trim() || "C:\\Program Files";
  const geminiBase = String(env?.ANTIGRAVITY_GEMINI_DIR || "").trim() || path.join(homeDir, ".gemini");
  addFromInstallRoot(path.join(localAppData, "Programs", "Antigravity"));
  addFromInstallRoot(path.join(localAppData, "Programs", "Antigravity IDE"));
  addFromInstallRoot(path.join(programFiles, "Antigravity"));
  addFromInstallRoot(path.join(programFiles, "Antigravity IDE"));
  add(path.join(geminiBase, "bin", "agy.exe"));

  return candidates.filter((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}

function discoverRunningOAuthBinaryPathsSync() {
  if (process.platform !== "win32") return [];
  const shell = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  const cmd =
    "Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%' OR Name LIKE 'agy%'\" | Select-Object -ExpandProperty ExecutablePath -Unique";
  try {
    const out = execFileSync(shell, ["-NoProfile", "-NonInteractive", "-Command", cmd], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true
    });
    return String(out || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((p) => p && /^(?:language_server.*|agy)\.exe$/i.test(path.basename(p)));
  } catch {
    return [];
  }
}

export function getDynamicOAuthClientsSync(force = false) {
  if (!force && Array.isArray(cachedNativeOAuthClients) && cachedNativeOAuthClients.length > 0) {
    return cachedNativeOAuthClients;
  }
  const tried = new Set();
  for (const filePath of collectNativeOAuthBinaryCandidates()) {
    tried.add(filePath.toLowerCase());
    const clients = extractNativeOAuthClientsFromFileSync(filePath);
    if (clients.length > 0) {
      cachedNativeOAuthClients = Object.freeze(clients.map((c) => Object.freeze({ ...c })));
      return cachedNativeOAuthClients;
    }
  }
  for (const filePath of discoverRunningOAuthBinaryPathsSync()) {
    const key = String(filePath || "").trim().toLowerCase();
    if (!key || tried.has(key)) continue;
    tried.add(key);
    const clients = extractNativeOAuthClientsFromFileSync(filePath);
    if (clients.length > 0) {
      cachedNativeOAuthClients = Object.freeze(clients.map((c) => Object.freeze({ ...c })));
      return cachedNativeOAuthClients;
    }
  }
  return [];
}

export function clearDynamicOAuthCache() {
  cachedNativeOAuthClients = null;
}
