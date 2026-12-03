"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var devicesHub_exports = {};
__export(devicesHub_exports, {
  DISCOVERY_STALE_MAX: () => DISCOVERY_STALE_MAX,
  DISCOVERY_SWEEP_MS: () => DISCOVERY_SWEEP_MS,
  DISCOVERY_TTL_MS: () => DISCOVERY_TTL_MS,
  DeviceHub: () => DeviceHub,
  MDNS_PUBLISH_CHECK_MS: () => MDNS_PUBLISH_CHECK_MS,
  PAIR_CODE_TTL_MS: () => PAIR_CODE_TTL_MS,
  PAIR_HISTORY_MAX: () => PAIR_HISTORY_MAX,
  PAIR_LOCK_MS: () => PAIR_LOCK_MS,
  PAIR_MAX_FAILS: () => PAIR_MAX_FAILS,
  PEERS_FILE: () => PEERS_FILE,
  PEERS_MAX: () => PEERS_MAX,
  PEER_ONLINE_WINDOW_MS: () => PEER_ONLINE_WINDOW_MS,
  PEER_PROBE_TIMEOUT_MS: () => PEER_PROBE_TIMEOUT_MS,
  PROXY_PAIR_TIMEOUT_MS: () => PROXY_PAIR_TIMEOUT_MS,
  TUNNEL_LOG_TAIL: () => TUNNEL_LOG_TAIL,
  discoveryKey: () => discoveryKey,
  genPairCode: () => genPairCode,
  genPeerId: () => genPeerId,
  getDevicesHub: () => getDevicesHub,
  isSelfDiscovered: () => isSelfDiscovered,
  isSelfPeer: () => isSelfPeer,
  markPairUsed: () => markPairUsed,
  newPairState: () => newPairState,
  normalizePeerHost: () => normalizePeerHost,
  pairAttemptCheck: () => pairAttemptCheck,
  pairAttemptFail: () => pairAttemptFail,
  pairAttemptReset: () => pairAttemptReset,
  pairCheck: () => pairCheck,
  parseHealthName: () => parseHealthName,
  peerIsOnline: () => peerIsOnline,
  peerPublic: () => peerPublic,
  peerUrl: () => peerUrl,
  peersRemove: () => peersRemove,
  peersSanitize: () => peersSanitize,
  peersUpsert: () => peersUpsert,
  pickPrimaryIp: () => pickPrimaryIp,
  sanitizePeerInput: () => sanitizePeerInput,
  startDevicesHub: () => startDevicesHub,
  stopDevicesHub: () => stopDevicesHub,
  tunnelInstallHint: () => tunnelInstallHint
});
module.exports = __toCommonJS(devicesHub_exports);
var os = __toESM(require("os"), 1);
var fs = __toESM(require("fs"), 1);
var path = __toESM(require("path"), 1);
var http = __toESM(require("http"), 1);
var cp = __toESM(require("child_process"), 1);
var import_crypto = require("crypto");
var import_bonjour_service = require("bonjour-service");
const PAIR_CODE_TTL_MS = 120 * 1e3;
const PAIR_MAX_FAILS = 5;
const PAIR_LOCK_MS = 60 * 1e3;
const PAIR_HISTORY_MAX = 20;
const TUNNEL_LOG_TAIL = 30;
function genPairCode(rand = () => (0, import_crypto.randomInt)(0, 1e6) / 1e6) {
  const n = Math.floor(rand() * 1e6) % 1e6;
  return String(n).padStart(6, "0");
}
function newPairState(now, ttlMs = PAIR_CODE_TTL_MS, rand) {
  return { code: genPairCode(rand), createdAt: now, expiresAt: now + ttlMs, usedAt: null };
}
function markPairUsed(state, now) {
  if (state && state.usedAt === null) state.usedAt = now;
}
function pairCheck(state, supplied, now) {
  if (!state) return { ok: false, reason: "no_code" };
  const s = String(supplied == null ? "" : supplied).trim();
  if (!/^\d{6}$/.test(s)) return { ok: false, reason: "format" };
  if (now >= state.expiresAt) return { ok: false, reason: "expired" };
  if (state.usedAt !== null) return { ok: false, reason: "used" };
  if (s !== state.code) return { ok: false, reason: "mismatch" };
  return { ok: true, state };
}
function pairAttemptCheck(rec, now) {
  if (!rec) return { locked: false, retryAfterMs: 0, fails: 0 };
  const left = rec.lockedUntil - now;
  if (left > 0) return { locked: true, retryAfterMs: left, fails: rec.fails };
  return { locked: false, retryAfterMs: 0, fails: rec.fails };
}
function pairAttemptFail(rec, now, maxFails = PAIR_MAX_FAILS, lockMs = PAIR_LOCK_MS) {
  const base = rec ? { fails: rec.fails, lockedUntil: rec.lockedUntil, lastAt: now } : { fails: 0, lockedUntil: 0, lastAt: now };
  base.fails += 1;
  if (base.fails >= maxFails) {
    base.lockedUntil = now + lockMs;
    base.fails = 0;
  }
  return base;
}
function pairAttemptReset() {
  return { fails: 0, lockedUntil: 0, lastAt: 0 };
}
const DISCOVERY_TTL_MS = 10 * 1e3;
const DISCOVERY_SWEEP_MS = 5 * 1e3;
const DISCOVERY_STALE_MAX = 50;
const PEERS_FILE = "peers.json";
const PEERS_MAX = 20;
const PEER_PROBE_TIMEOUT_MS = 2 * 1e3;
const PROXY_PAIR_TIMEOUT_MS = 5 * 1e3;
const PEER_ONLINE_WINDOW_MS = 5 * 60 * 1e3;
const MDNS_PUBLISH_CHECK_MS = 2600;
function discoveryKey(host, port) {
  const h = String(host || "").trim().replace(/\.$/, "").toLowerCase();
  return `${h}:${port}`;
}
function isSelfDiscovered(svc, self) {
  if (Math.floor(Number(svc.port) || 0) !== self.port) return false;
  const host = String(svc.host || "").trim().replace(/\.$/, "").toLowerCase();
  const selfHost = String(self.hostname || "").trim().replace(/\.$/, "").toLowerCase();
  if (host && selfHost) {
    const stripLocal = (h) => h.replace(/\.local$/, "");
    if (host === selfHost || stripLocal(host) === stripLocal(selfHost)) return true;
  }
  const cand = [];
  const ra = svc.referer && svc.referer.address ? String(svc.referer.address) : "";
  if (ra) cand.push(ra);
  if (Array.isArray(svc.addresses)) for (const a of svc.addresses) cand.push(String(a));
  const mine = new Set(self.lanIps.map((s) => String(s)));
  return cand.some((a) => mine.has(a));
}
function normalizePeerHost(host) {
  let h = String(host || "").trim();
  h = h.replace(/^https?:\/\//i, "").split(/[/?#]/)[0];
  if (h.startsWith("[")) {
    const m = h.match(/^\[([^\]]+)\]/);
    if (m) return m[1].toLowerCase();
  }
  h = h.replace(/:\d+$/, "");
  return h.trim().replace(/\.$/, "").toLowerCase();
}
function isSelfPeer(host, port, self) {
  const h = normalizePeerHost(host);
  const p = Math.floor(Number(port) || 0);
  if (!h || p !== self.port) return false;
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  const selfHost = String(self.hostname || "").trim().replace(/\.$/, "").toLowerCase();
  if (selfHost) {
    const stripLocal = (x) => x.replace(/\.local$/, "");
    if (h === selfHost || stripLocal(h) === stripLocal(selfHost)) return true;
  }
  return self.lanIps.indexOf(h) >= 0;
}
function pickPrimaryIp(ips) {
  for (const ip of Array.isArray(ips) ? ips : []) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip))) return String(ip);
  }
  return "";
}
function genPeerId(now, rand = () => (0, import_crypto.randomInt)(0, 1e6) / 1e6) {
  const tail = Math.floor(rand() * 1e6).toString(36);
  return `p_${now.toString(36)}_${tail.padStart(4, "0")}`;
}
function sanitizePeerInput(raw) {
  const host = normalizePeerHost(String(raw.host == null ? "" : raw.host));
  if (!host) return { ok: false, error: "\u7F3A\u5C11 host" };
  const port = Math.floor(Number(raw.port));
  if (!Number.isFinite(port) || port < 1 || port > 65535) return { ok: false, error: "\u7AEF\u53E3\u4E0D\u5408\u6CD5\uFF081-65535\uFF09" };
  const token = String(raw.token == null ? "" : raw.token).trim();
  if (!token) return { ok: false, error: "\u7F3A\u5C11\u5BF9\u65B9\u4EE4\u724C token" };
  const name = String(raw.name == null ? "" : raw.name).trim().slice(0, 64) || host;
  return { ok: true, value: { name, host, port, token } };
}
function peersSanitize(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const it of items.slice(0, PEERS_MAX)) {
    if (!it || typeof it !== "object") continue;
    const o = it;
    const host = normalizePeerHost(String(o.host == null ? "" : o.host));
    const port = Math.floor(Number(o.port));
    const token = String(o.token == null ? "" : o.token).trim();
    if (!host || !token || !Number.isFinite(port) || port < 1 || port > 65535) continue;
    out.push({
      id: String(o.id == null ? "" : o.id).slice(0, 64) || genPeerId(Date.now()),
      name: String(o.name == null ? "" : o.name).slice(0, 64) || host,
      host,
      port,
      token,
      addedAt: Number(o.addedAt) || 0,
      lastOkAt: Number(o.lastOkAt) || 0
    });
  }
  return out;
}
function peersUpsert(items, value, now, max = PEERS_MAX, genId = (n) => genPeerId(n)) {
  const idx = items.findIndex((p) => p.host === value.host && p.port === value.port);
  if (idx >= 0) {
    const old = items[idx];
    const merged = { ...old, name: value.name || old.name, host: value.host, port: value.port, token: value.token };
    const next = items.slice();
    next[idx] = merged;
    return { ok: true, items: next, entry: merged, created: false };
  }
  if (items.length >= max) {
    return { ok: false, reason: "limit", error: `\u4E92\u8054\u6E05\u5355\u5DF2\u8FBE\u4E0A\u9650\uFF08${max} \u53F0\uFF09\uFF0C\u8BF7\u5148\u5220\u9664\u4E0D\u518D\u4F7F\u7528\u7684\u8BBE\u5907`, items };
  }
  const entry = { id: genId(now), name: value.name, host: value.host, port: value.port, token: value.token, addedAt: now, lastOkAt: 0 };
  return { ok: true, items: items.concat([entry]), entry, created: true };
}
function peersRemove(items, id) {
  const next = items.filter((p) => p.id !== id);
  return { items: next, removed: next.length !== items.length };
}
function peerIsOnline(p, now, windowMs = PEER_ONLINE_WINDOW_MS) {
  return p.lastOkAt > 0 && now - p.lastOkAt <= windowMs;
}
function peerPublic(p, now) {
  return { id: p.id, name: p.name, host: p.host, port: p.port, addedAt: p.addedAt, lastOkAt: p.lastOkAt, online: peerIsOnline(p, now) };
}
function peerUrl(p) {
  return `http://${p.host}:${p.port}/`;
}
function parseHealthName(payload) {
  if (!payload || typeof payload !== "object") return null;
  const n = payload["name"];
  if (typeof n === "string" && n.trim()) return n.trim().slice(0, 64);
  return null;
}
function errText(e) {
  const m = e?.message;
  return String(m != null ? m : e);
}
class DeviceHub {
  opts;
  now;
  pairState = null;
  attempts = /* @__PURE__ */ new Map();
  history = [];
  // mDNS
  bonjourInstance = null;
  mdnsService = null;
  mdnsWanted = false;
  // 互发现（v18.9）：浏览器（与广播共用 Bonjour 实例，见 startDiscovery 注释）
  // + 发现缓存 + 老化清理定时器
  browser = null;
  discovered = /* @__PURE__ */ new Map();
  discoveredStale = /* @__PURE__ */ new Map();
  discoverySweep = null;
  rawBound = false;
  // proxy-pair 的每目标 IP 限速（与 pair 同一状态机、独立 Map，见 proxyPair 注释）
  proxyAttempts = /* @__PURE__ */ new Map();
  // 隧道
  tunnelProc = null;
  tunnelInstalledCache = null;
  tunnelUrl = "";
  tunnelStartedAt = 0;
  tunnelError = "";
  tunnelManualStop = false;
  tunnelLog = [];
  tunnelLineBuf = "";
  constructor(opts) {
    this.opts = opts;
    this.now = opts.nowFn || (() => Date.now());
  }
  get hostname() {
    return this.opts.hostname || os.hostname();
  }
  get port() {
    return this.opts.port;
  }
  // ── 局域网信息 ──
  lanIps() {
    const out = [];
    try {
      const ifs = os.networkInterfaces();
      for (const list of Object.values(ifs)) {
        for (const i of list || []) {
          if ((i.family === "IPv4" || i.family === 4) && !i.internal && i.address) {
            if (out.indexOf(i.address) < 0) out.push(i.address);
          }
        }
      }
    } catch {
    }
    return out;
  }
  /** /api/devices/info 的出参（全部为非敏感信息，此端点免 token） */
  info() {
    const n = this.now();
    const active = !!this.pairState && this.pairState.usedAt === null && n < this.pairState.expiresAt;
    const mdnsRunning = !!(this.mdnsWanted && this.mdnsService);
    return {
      port: this.opts.port,
      lanIps: this.lanIps(),
      mdns: { running: mdnsRunning, name: mdnsRunning ? this.mdnsName() : "" },
      tunnel: {
        installed: this.tunnelInstalledCache ? !!this.tunnelInstalledCache.bin : null,
        running: !!(this.tunnelProc && this.tunnelProc.exitCode === null && !this.tunnelProc.killed),
        url: this.tunnelUrl,
        error: this.tunnelError,
        startedAt: this.tunnelStartedAt || 0
      },
      pairCode: {
        active,
        expiresIn: active ? Math.max(0, Math.ceil((this.pairState.expiresAt - n) / 1e3)) : 0
      }
    };
  }
  // ── mDNS 广播（_jutian-agent._tcp）──
  mdnsName() {
    return `jutian-agent@${this.hostname}`;
  }
  /** serve 监听成功后调用。失败只降级（局域网发现不可用），绝不影响主服务 */
  startMdns() {
    this.mdnsWanted = true;
    if (this.mdnsService) return { started: true };
    try {
      if (!this.bonjourInstance) this.bonjourInstance = new import_bonjour_service.Bonjour({ loopback: true });
      this.mdnsService = this.publishService(this.mdnsName());
      this.startDiscovery();
      const svc = this.mdnsService;
      const t = setTimeout(() => {
        try {
          this.republishIfConflicted(svc, 1);
        } catch {
        }
      }, MDNS_PUBLISH_CHECK_MS);
      try {
        t.unref?.();
      } catch {
      }
      return { started: true };
    } catch (e) {
      this.mdnsService = null;
      return { started: false, error: errText(e) };
    }
  }
  publishService(name) {
    const svc = this.bonjourInstance.publish({
      name,
      type: "jutian-agent",
      port: this.opts.port,
      txt: { name: this.hostname, ver: String(this.opts.version || "unknown"), proto: "http" }
    });
    svc.on("error", () => {
      try {
        if (this.mdnsService === svc) this.mdnsService = null;
      } catch {
      }
    });
    return svc;
  }
  /**
   * 同名冲突静默死亡检测 + 改名重发（" (2)"、" (3)"……最多 5 次）。
   * 判据：probe 结束后服务不在 registry.services 里 = 探测期被同名实例顶掉。
   * 改名后各实例落到不同后缀，mDNS 层面恢复「一实例一名」，互发现不再互相打架。
   */
  republishIfConflicted(svc, attempt) {
    if (!this.mdnsWanted || attempt > 5 || this.mdnsService !== svc) return;
    let alive = true;
    try {
      const svcs = this.bonjourInstance?.registry?.services;
      if (Array.isArray(svcs)) alive = svcs.indexOf(svc) >= 0;
    } catch {
      alive = true;
    }
    if (alive) return;
    try {
      svc.stop(() => {
      });
    } catch {
    }
    this.mdnsService = null;
    if (!this.bonjourInstance) return;
    try {
      this.mdnsService = this.publishService(`${this.mdnsName()} (${attempt + 1})`);
      const again = this.mdnsService;
      const t = setTimeout(() => {
        try {
          this.republishIfConflicted(again, attempt + 1);
        } catch {
        }
      }, MDNS_PUBLISH_CHECK_MS);
      try {
        t.unref?.();
      } catch {
      }
    } catch {
    }
  }
  /** 面板可手动关闭广播（互发现随开关一起停） */
  stopMdns() {
    this.mdnsWanted = false;
    this.stopDiscovery();
    try {
      if (this.mdnsService) this.mdnsService.stop(() => {
      });
    } catch {
    }
    this.mdnsService = null;
  }
  // ── mDNS 互发现（v18.9）──
  /** 本机端点信息（排除自己 / 拒绝自环用） */
  selfInfo() {
    return { port: this.opts.port, hostname: this.hostname, lanIps: this.lanIps() };
  }
  /**
   * 与广播**共用同一 Bonjour 实例**挂浏览器（同一组播 socket，publish + find 是
   * bonjour-service 的标准用法，互不冲突）。实例 loopback:true（见 startMdns
   * 注释）——自己的公告会回环进浏览器，由 isSelfDiscovered 在
   * onDiscovered / discoverList 双重排除。失败只降级（发现不可用不影响广播）。
   */
  startDiscovery() {
    if (this.browser) return;
    try {
      if (!this.bonjourInstance) this.bonjourInstance = new import_bonjour_service.Bonjour({ loopback: true });
      this.browser = this.bonjourInstance.find({ type: "jutian-agent" });
      this.browser.on("up", (svc) => {
        try {
          this.onDiscovered(svc);
        } catch {
        }
      });
      this.browser.on("txt-update", (svc) => {
        try {
          this.onDiscovered(svc);
        } catch {
        }
      });
      this.browser.on("srv-update", (svc) => {
        try {
          this.onDiscovered(svc);
        } catch {
        }
      });
      this.browser.on("down", (svc) => {
        try {
          this.onDiscoveredGone(svc);
        } catch {
        }
      });
      this.browser.on("error", () => {
      });
      this.bindRawResponse();
      this.discoverySweep = setInterval(() => {
        try {
          this.sweepDiscovery();
        } catch {
        }
      }, DISCOVERY_SWEEP_MS);
      try {
        this.discoverySweep.unref?.();
      } catch {
      }
    } catch {
      this.browser = null;
    }
  }
  /** 停止发现并清空缓存（mDNS 关闭 / serve 退出时调用）；广播实例保留（面板可重新打开） */
  stopDiscovery() {
    try {
      if (this.discoverySweep) clearInterval(this.discoverySweep);
    } catch {
    }
    this.discoverySweep = null;
    try {
      if (this.browser) this.browser.stop();
    } catch {
    }
    this.browser = null;
    this.unbindRawResponse();
    this.discovered.clear();
    this.discoveredStale.clear();
  }
  onRawMdnsResponse = (packet) => {
    try {
      this.touchFromRawPacket(packet);
    } catch {
    }
  };
  /**
   * 挂裸 mDNS 应答监听（bonjour.server.mdns）。浏览器只对「新增/变更」发事件，
   * 已知服务原样应答时什么都不发——没有这层监听，10 秒老化会把活机器也清掉
   * 且永远无法自动回来（浏览器去重会吞掉第二次 up）。
   */
  bindRawResponse() {
    if (this.rawBound) return;
    try {
      const raw = this.bonjourInstance?.server?.mdns;
      if (raw) {
        raw.on("response", this.onRawMdnsResponse);
        this.rawBound = true;
      }
    } catch {
    }
  }
  unbindRawResponse() {
    try {
      if (this.rawBound) this.bonjourInstance?.server?.mdns?.removeListener?.("response", this.onRawMdnsResponse);
    } catch {
    }
    this.rawBound = false;
  }
  /**
   * 裸应答包刷新活性：包里出现某实例 fqdn（PTR data / SRV、TXT 的记录名）
   * 即视为「刚应答过」——刷新 live 条目的 lastSeen；stale 条目则原样复活。
   */
  touchFromRawPacket(packet) {
    const records = [];
    for (const pool of [packet.answers, packet.additionals]) {
      if (Array.isArray(pool)) for (const rr of pool) {
        if (rr) records.push(rr);
      }
    }
    if (!records.length) return;
    const seen = /* @__PURE__ */ new Set();
    for (const rr of records) {
      const n2 = rr.name != null ? String(rr.name).trim().replace(/\.$/, "").toLowerCase() : "";
      if (n2) seen.add(n2);
      if (typeof rr.data === "string") {
        const d = rr.data.trim().replace(/\.$/, "").toLowerCase();
        if (d.indexOf("_jutian-agent._tcp") >= 0) seen.add(d);
      }
    }
    if (!seen.size) return;
    const n = this.now();
    for (const [k, v] of this.discovered) {
      if (seen.has(v.fqdn)) v.lastSeen = n;
    }
    for (const [k, v] of this.discoveredStale) {
      if (!seen.has(v.fqdn)) continue;
      this.discoveredStale.delete(k);
      this.discovered.set(k, { ...v, lastSeen: n });
    }
  }
  onDiscovered(svc) {
    const port = Math.floor(Number(svc.port) || 0);
    if (!port || port < 1 || port > 65535) return;
    const host = String(svc.host || "").trim().replace(/\.$/, "");
    if (!host) return;
    if (isSelfDiscovered(svc, this.selfInfo())) return;
    const txt = svc.txt && typeof svc.txt === "object" ? svc.txt : {};
    const key = discoveryKey(host, port);
    const prev = this.discovered.get(key);
    const ips = prev ? prev.ips.slice() : [];
    const pushIp = (a) => {
      const s = String(a == null ? "" : a).trim();
      if (s && ips.indexOf(s) < 0) ips.push(s);
      if (ips.length > 8) ips.length = 8;
    };
    const ra = svc.referer && svc.referer.address ? svc.referer.address : "";
    if (ra) pushIp(ra);
    if (Array.isArray(svc.addresses)) for (const a of svc.addresses) pushIp(a);
    const fqdn = String(svc.fqdn || `${String(svc.name || "unknown")}._jutian-agent._tcp.local`).trim().replace(/\.$/, "").toLowerCase();
    for (const [k, v] of this.discovered) {
      if (v.fqdn === fqdn && k !== key) {
        this.discovered.delete(k);
        this.discoveredStale.delete(k);
      }
    }
    this.discovered.set(key, {
      key,
      fqdn,
      name: String(txt.name != null ? txt.name : svc.name || host).slice(0, 100),
      host,
      port,
      ips,
      ver: String(txt.ver != null ? txt.ver : prev && prev.ver || "").slice(0, 32),
      lastSeen: this.now()
    });
    this.discoveredStale.delete(key);
  }
  /** down（goodbye TTL=0）：即时删除。goodbye 包可能只带 PTR（无 SRV），按 fqdn 兜底匹配 */
  onDiscoveredGone(svc) {
    const keys = /* @__PURE__ */ new Set();
    const port = Math.floor(Number(svc.port) || 0);
    const host = String(svc.host || "").trim().replace(/\.$/, "");
    if (host && port) keys.add(discoveryKey(host, port));
    const fqdn = String(svc.fqdn || "").trim().replace(/\.$/, "").toLowerCase();
    if (fqdn) {
      for (const [k, v] of this.discovered) {
        if (v.fqdn === fqdn) keys.add(k);
      }
      for (const [k, v] of this.discoveredStale) {
        if (v.fqdn === fqdn) this.discoveredStale.delete(k);
      }
    }
    for (const k of keys) {
      this.discovered.delete(k);
      this.discoveredStale.delete(k);
    }
  }
  /**
   * 老化清理（每 DISCOVERY_SWEEP_MS）：先主动问一圈（谁活着？活着者 ~1s 内应答，
   * 裸应答包刷新 lastSeen），再把 10 秒没动静的条目移入 stale 复活缓存。
   */
  sweepDiscovery() {
    const n = this.now();
    try {
      if (this.browser) this.browser.update();
    } catch {
    }
    for (const [k, v] of this.discovered) {
      if (n - v.lastSeen > DISCOVERY_TTL_MS) {
        this.discovered.delete(k);
        this.discoveredStale.set(k, v);
        while (this.discoveredStale.size > DISCOVERY_STALE_MAX) {
          const first = this.discoveredStale.keys().next();
          if (first.done) break;
          this.discoveredStale.delete(first.value);
        }
      }
    }
  }
  /** /api/devices/discover 出参（要 token）：排除自己，host 用可直连的 IPv4 优先 */
  discoverList() {
    const n = this.now();
    const self = this.selfInfo();
    const out = [];
    for (const v of this.discovered.values()) {
      if (n - v.lastSeen > DISCOVERY_TTL_MS) continue;
      if (isSelfDiscovered({ host: v.host, port: v.port, addresses: v.ips }, self)) continue;
      out.push({ name: v.name, host: pickPrimaryIp(v.ips) || v.host, port: v.port, ver: v.ver, lastSeen: v.lastSeen });
    }
    out.sort((a, b) => a.name.localeCompare(b.name) || `${a.host}:${a.port}`.localeCompare(`${b.host}:${b.port}`));
    return out;
  }
  // ── 配对码 ──
  /** 桌面端创建配对码（要 token 的端点调用）。新码覆盖旧码 */
  createPairCode() {
    const n = this.now();
    this.pairState = newPairState(n);
    const ip = this.lanIps()[0] || "127.0.0.1";
    const qr = `http://${ip}:${this.opts.port}/#/pair?host=${ip}&port=${this.opts.port}&code=${this.pairState.code}`;
    return { code: this.pairState.code, expiresAt: this.pairState.expiresAt, createdAt: this.pairState.createdAt, qr };
  }
  /** 是否有未用未过期的活动码 */
  hasActivePairCode() {
    const s = this.pairState;
    return !!s && s.usedAt === null && this.now() < s.expiresAt;
  }
  /**
   * 手机端提交配对码（免 token 端点）。限速/锁定全部走纯函数状态机。
   * 返回 ok=false 时带 status 供 HTTP 层使用（400 业务失败 / 429 限速锁定）。
   */
  pair(supplied, meta) {
    const n = this.now();
    const ip = String(meta.ip || "unknown").replace(/^::ffff:/, "");
    const lock = pairAttemptCheck(this.attempts.get(ip), n);
    if (lock.locked) {
      return { ok: false, status: 429, error: `\u5931\u8D25\u6B21\u6570\u8FC7\u591A\uFF0C\u5DF2\u9501\u5B9A\uFF0C\u8BF7 ${Math.ceil(lock.retryAfterMs / 1e3)} \u79D2\u540E\u518D\u8BD5`, retryAfterMs: lock.retryAfterMs };
    }
    const chk = pairCheck(this.pairState, supplied, n);
    if (!chk.ok) {
      const rec = pairAttemptFail(this.attempts.get(ip), n);
      this.attempts.set(ip, rec);
      this.pruneAttempts(n);
      const msgs = {
        no_code: "\u5F53\u524D\u6CA1\u6709\u6709\u6548\u914D\u5BF9\u7801\uFF0C\u8BF7\u5148\u5728\u684C\u9762\u7AEF\u751F\u6210",
        format: "\u914D\u5BF9\u7801\u683C\u5F0F\u4E0D\u6B63\u786E\uFF08\u5E94\u4E3A 6 \u4F4D\u6570\u5B57\uFF09",
        expired: "\u914D\u5BF9\u7801\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u751F\u6210",
        used: "\u914D\u5BF9\u7801\u5DF2\u88AB\u4F7F\u7528\uFF0C\u8BF7\u91CD\u65B0\u751F\u6210",
        mismatch: "\u914D\u5BF9\u7801\u4E0D\u6B63\u786E"
      };
      const justLocked = rec.lockedUntil > n;
      const suffix = justLocked ? `\uFF1B\u5931\u8D25\u6B21\u6570\u8FC7\u591A\uFF0C\u5DF2\u9501\u5B9A ${PAIR_LOCK_MS / 1e3} \u79D2` : "";
      return { ok: false, status: 400, error: msgs[chk.reason] + suffix };
    }
    markPairUsed(this.pairState, n);
    this.attempts.set(ip, pairAttemptReset());
    this.history.unshift({
      time: new Date(n).toISOString(),
      ua: String(meta.ua || "").slice(0, 200),
      ip,
      deviceName: String(meta.deviceName || guessDeviceName(meta.ua)).slice(0, 64)
    });
    if (this.history.length > PAIR_HISTORY_MAX) this.history.length = PAIR_HISTORY_MAX;
    return { ok: true, token: this.opts.getRemoteToken(), name: this.hostname };
  }
  /** 配对成功记录（环形 20 条） */
  pairHistory() {
    return this.history.slice();
  }
  /** 顺手清理：超过锁定窗 + 15 分钟没动静的记录（防 Map 无限膨胀） */
  pruneAttempts(n) {
    const stale = n - PAIR_LOCK_MS - 15 * 60 * 1e3;
    for (const [k, v] of this.attempts) {
      if (v.lastAt < stale && v.lockedUntil < n) this.attempts.delete(k);
    }
  }
  // ── 互联清单 peers（v18.9）──
  /** peers.json 路径：DATA_DIR 下，与 remote.json 同目录同权限 */
  peersPath() {
    const dir = this.opts.dataDir || path.join(os.homedir(), ".lyclaw", "data");
    return path.join(dir, PEERS_FILE);
  }
  /** 读盘（与 serve.ts loadJson 同款容错：文件缺失回空表，不抛）。
   *  v18.9.14：损坏文件不再静默回 []——先改名备份（peers.json.corrupt-时间戳）
   *  再回空表。此前坏文件被当空表，下一次 savePeers 就把「空表+新条目」写回去，
   *  旧互联记录（含 token）被真删且无从恢复；备份后至少可人工找回。 */
  loadPeers() {
    const p = this.peersPath();
    try {
      return peersSanitize(JSON.parse(fs.readFileSync(p, "utf-8")).items);
    } catch (e) {
      if (e?.code !== "ENOENT") {
        try {
          fs.renameSync(p, `${p}.corrupt-${Date.now()}`);
        } catch {
        }
      }
      return [];
    }
  }
  /** 写盘（与 serve.ts saveJson 同款：pretty JSON；token 明文，口径见 peers.json 文件头注释）。
   *  v18.9.14：原子写——先写 .tmp 再 rename。此前直接 writeFileSync 截断重写，
   *  写一半断电/磁盘满会留下半截 JSON（下次 loadPeers 判损坏丢全表）。
   *  进程内并发无需锁：load→save 是同步调用链，Node 单线程下天然串行；
   *  跨进程（双 serve 实例共享数据目录）低频且可凭配对码恢复，不引入文件锁。 */
  savePeers(items) {
    try {
      const p = this.peersPath();
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const tmp = `${p}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2), "utf-8");
      fs.renameSync(tmp, p);
    } catch {
    }
  }
  /** GET /api/devices/peers：token 字段绝不回传（peerPublic 已剥） */
  peersList() {
    const n = this.now();
    return this.loadPeers().map((p) => peerPublic(p, n));
  }
  /** POST /api/devices/peers：校验非自身 + host:port 去重覆盖 + 上限，落盘 */
  peersAdd(raw) {
    const s = sanitizePeerInput(raw);
    if (!s.ok) return { ok: false, status: 400, error: s.error };
    if (isSelfPeer(s.value.host, s.value.port, this.selfInfo())) {
      return { ok: false, status: 400, error: "\u4E0D\u80FD\u6DFB\u52A0\u672C\u673A\u4F5C\u4E3A\u4E92\u8054\u8BBE\u5907" };
    }
    const n = this.now();
    const up = peersUpsert(this.loadPeers(), s.value, n);
    if (!up.ok) return { ok: false, status: 409, error: up.error };
    this.savePeers(up.items);
    return { ok: true, peer: peerPublic(up.entry, n), created: up.created };
  }
  /** DELETE /api/devices/peers/:id */
  peersDelete(id) {
    const r = peersRemove(this.loadPeers(), String(id || ""));
    if (!r.removed) return { ok: false };
    this.savePeers(r.items);
    return { ok: true };
  }
  /** GET /api/devices/peers/:id/url */
  peerUrlById(id) {
    const p = this.loadPeers().find((x) => x.id === String(id || ""));
    if (!p) return { ok: false, error: "\u4E92\u8054\u8BBE\u5907\u4E0D\u5B58\u5728" };
    return { ok: true, url: peerUrl(p) };
  }
  /**
   * POST /api/devices/peers/:id/check：后端向 http://host:port/api/health 发起
   * 2 秒超时探测。在线判据是「拿到任何 HTTP 应答（含 401/403）」——因为本服务
   * 的远程门卫对非本机请求的 /api/health 同样回 401（实测），能应答本身就证明
   * host:port 上有活着的巨天 agent serve。健康端点若返回 name 则更新之。
   */
  async peersCheck(id) {
    const p = this.loadPeers().find((x) => x.id === String(id || ""));
    if (!p) return { online: false, error: "\u4E92\u8054\u8BBE\u5907\u4E0D\u5B58\u5728" };
    const n = this.now();
    let r;
    try {
      r = await httpRequestJson({ host: p.host, port: p.port, path: "/api/health", method: "GET", timeoutMs: PEER_PROBE_TIMEOUT_MS });
    } catch (e) {
      return { online: false, error: errText(e) };
    }
    const name = parseHealthName(r.body) || void 0;
    const cur = this.loadPeers();
    const idx = cur.findIndex((x) => x.id === p.id);
    if (idx >= 0) {
      cur[idx] = { ...cur[idx], lastOkAt: n, name: name || cur[idx].name };
      this.savePeers(cur);
    }
    return name ? { online: true, name } : { online: true };
  }
  /**
   * POST /api/devices/peers/proxy-pair：A 的 serve 后端向 B 的
   * http://host:port/api/devices/pair 发起 server-to-server 配对（无 CORS 问题；
   * Node 请求无 Origin 头，B 的跨站门卫放行；/api/devices/pair 是 B 的免 token 公开端点）。
   * 成功拿到 B 的 remote token → 自动写入 peers.json → 返回单条形状。
   *
   * 限速：复用配对限速状态机（每目标 host 5 败锁 60 秒），但用**独立的 Map**——
   * /api/devices/pair 的限速键是「发起配对的客户端 IP」，本端点的键是「被接入的
   * 目标 host」；共用一份 Map 会让「某手机 IP 配对失败 4 次」误伤「向该 IP 发起
   * 接入」的合法场景。
   */
  async proxyPair(input) {
    const host = normalizePeerHost(String(input.host == null ? "" : input.host));
    const port = Math.floor(Number(input.port));
    const code = String(input.code == null ? "" : input.code).trim();
    const name = String(input.name == null ? "" : input.name).trim().slice(0, 64);
    const auto = input.auto === true;
    if (!host || !Number.isFinite(port) || port < 1 || port > 65535) return { ok: false, status: 400, error: "\u7F3A\u5C11 host \u6216\u7AEF\u53E3\u4E0D\u5408\u6CD5" };
    if (!auto && !/^\d{6}$/.test(code)) return { ok: false, status: 400, error: "\u914D\u5BF9\u7801\u683C\u5F0F\u4E0D\u6B63\u786E\uFF08\u5E94\u4E3A 6 \u4F4D\u6570\u5B57\uFF09" };
    if (isSelfPeer(host, port, this.selfInfo())) return { ok: false, status: 400, error: "\u76EE\u6807\u5C31\u662F\u672C\u673A\uFF0C\u65E0\u9700\u63A5\u5165" };
    const n = this.now();
    const lock = pairAttemptCheck(this.proxyAttempts.get(host), n);
    if (lock.locked) {
      return { ok: false, status: 429, error: `\u5931\u8D25\u6B21\u6570\u8FC7\u591A\uFF0C\u5DF2\u9501\u5B9A\uFF0C\u8BF7 ${Math.ceil(lock.retryAfterMs / 1e3)} \u79D2\u540E\u518D\u8BD5`, retryAfterMs: lock.retryAfterMs };
    }
    let r;
    try {
      r = await httpRequestJson({
        host,
        port,
        path: "/api/devices/pair",
        method: "POST",
        body: auto ? { auto: true, name: this.hostname } : { code, name: this.hostname },
        // 对方配对历史里记下「是谁接入的」
        timeoutMs: PROXY_PAIR_TIMEOUT_MS
      });
    } catch (e) {
      this.proxyAttempts.set(host, pairAttemptFail(this.proxyAttempts.get(host), n));
      return { ok: false, status: 502, error: `\u65E0\u6CD5\u8FDE\u63A5\u76EE\u6807\uFF08${errText(e)}\uFF09` };
    }
    const body = r.body && typeof r.body === "object" ? r.body : {};
    const retryAfter = typeof body.retryAfterMs === "number" ? body.retryAfterMs : void 0;
    if (r.status !== 200 || body.success !== true || !body.token) {
      if (r.status === 429) {
        return { ok: false, status: 429, error: String(body.error || "\u5BF9\u65B9\u914D\u5BF9\u901A\u9053\u5DF2\u9501\u5B9A"), ...retryAfter != null ? { retryAfterMs: retryAfter } : {} };
      }
      this.proxyAttempts.set(host, pairAttemptFail(this.proxyAttempts.get(host), n));
      return { ok: false, status: 400, error: String(body.error || `\u914D\u5BF9\u5931\u8D25\uFF08HTTP ${r.status}\uFF09`) };
    }
    this.proxyAttempts.set(host, pairAttemptReset());
    const value = { name: name || String(body.name || host).slice(0, 64), host, port, token: String(body.token) };
    const up = peersUpsert(this.loadPeers(), value, n);
    if (!up.ok) return { ok: false, status: 409, error: up.error };
    this.savePeers(up.items);
    return { ok: true, peer: peerPublic(up.entry, n) };
  }
  // ── cloudflared quick tunnel ──
  /** which/where 检测 cloudflared，30 秒缓存 */
  async detectCloudflared() {
    const n = this.now();
    if (this.tunnelInstalledCache && n - this.tunnelInstalledCache.at < 30 * 1e3) {
      return this.tunnelInstalledCache.bin;
    }
    const isWin = process.platform === "win32";
    let bin = null;
    await new Promise((resolve) => {
      try {
        cp.execFile(isWin ? "where" : "which", [isWin ? "cloudflared.exe" : "cloudflared"], { timeout: 5e3 }, (err, stdout) => {
          if (!err && stdout) {
            const first = String(stdout).split(/\r?\n/)[0]?.trim();
            if (first) bin = first;
          }
          resolve();
        });
      } catch {
        resolve();
      }
    });
    this.tunnelInstalledCache = { at: n, bin };
    return bin;
  }
  /** 启动 quick tunnel。未安装返回 hint（按平台给出安装命令） */
  async tunnelStart() {
    if (this.tunnelProc && this.tunnelProc.exitCode === null && !this.tunnelProc.killed) {
      return { success: true, url: this.tunnelUrl || void 0 };
    }
    const bin = await this.detectCloudflared();
    if (!bin) {
      return {
        success: false,
        installed: false,
        error: "cloudflared \u672A\u5B89\u88C5",
        hint: tunnelInstallHint()
      };
    }
    this.tunnelManualStop = false;
    this.tunnelError = "";
    this.tunnelUrl = "";
    this.tunnelLog = [];
    this.tunnelLineBuf = "";
    let proc;
    try {
      proc = cp.spawn(bin, ["tunnel", "--url", `http://127.0.0.1:${this.opts.port}`, "--no-autoupdate"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (e) {
      this.tunnelError = errText(e);
      return { success: false, error: this.tunnelError };
    }
    this.tunnelProc = proc;
    const onLine = (line) => {
      if (!line.trim()) return;
      this.tunnelLog.push(line.slice(0, 500));
      if (this.tunnelLog.length > TUNNEL_LOG_TAIL) this.tunnelLog.shift();
      const m = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && !this.tunnelUrl) {
        this.tunnelUrl = m[0];
        this.tunnelStartedAt = this.now();
        this.tunnelError = "";
      }
    };
    const pump = (chunk) => {
      this.tunnelLineBuf += chunk.toString("utf8");
      let nl;
      while ((nl = this.tunnelLineBuf.indexOf("\n")) >= 0) {
        const line = this.tunnelLineBuf.slice(0, nl).replace(/\r$/, "");
        this.tunnelLineBuf = this.tunnelLineBuf.slice(nl + 1);
        onLine(line);
      }
    };
    proc.stdout?.on("data", pump);
    proc.stderr?.on("data", pump);
    proc.on("error", (e) => {
      this.tunnelError = errText(e);
    });
    proc.on("exit", (code, signal) => {
      if (!this.tunnelManualStop) {
        this.tunnelError = `cloudflared \u5DF2\u9000\u51FA\uFF08code=${code == null ? "null" : code}${signal ? ` signal=${signal}` : ""}\uFF09`;
      }
      this.tunnelUrl = "";
      this.tunnelStartedAt = 0;
      this.tunnelProc = null;
    });
    return { success: true };
  }
  /** 停止隧道（proc.kill 即可，cloudflared 单进程） */
  tunnelStop() {
    this.tunnelManualStop = true;
    try {
      if (this.tunnelProc) this.tunnelProc.kill("SIGTERM");
    } catch {
    }
    this.tunnelProc = null;
    this.tunnelUrl = "";
    this.tunnelStartedAt = 0;
    return { success: true };
  }
  /** /api/devices/tunnel/status 出参（免 token，无敏感信息） */
  tunnelStatus() {
    return {
      installed: this.tunnelInstalledCache ? !!this.tunnelInstalledCache.bin : null,
      running: !!(this.tunnelProc && this.tunnelProc.exitCode === null && !this.tunnelProc.killed),
      url: this.tunnelUrl,
      logTail: this.tunnelLog.slice(-TUNNEL_LOG_TAIL),
      error: this.tunnelError,
      startedAt: this.tunnelStartedAt || 0
    };
  }
  /** serve 退出钩子：同步清理（mDNS 退播 + 杀隧道子进程） */
  stopAll() {
    this.stopMdns();
    try {
      if (this.bonjourInstance) this.bonjourInstance.destroy();
    } catch {
    }
    this.bonjourInstance = null;
    this.tunnelManualStop = true;
    try {
      if (this.tunnelProc) this.tunnelProc.kill("SIGTERM");
    } catch {
    }
    this.tunnelProc = null;
  }
}
function guessDeviceName(ua) {
  const s = String(ua || "");
  if (/iphone/i.test(s)) return "iPhone";
  if (/ipad/i.test(s)) return "iPad";
  if (/android/i.test(s)) return "Android";
  if (/mobile/i.test(s)) return "\u79FB\u52A8\u8BBE\u5907";
  return "\u6D4F\u89C8\u5668\u8BBE\u5907";
}
function tunnelInstallHint() {
  switch (process.platform) {
    case "darwin":
      return "brew install cloudflared";
    case "win32":
      return "winget install Cloudflare.cloudflared";
    default:
      return "linux \u5B98\u65B9\u5B89\u88C5\uFF1Adeb \u2192 https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb\uFF08sudo dpkg -i\uFF09\uFF1Brpm \u7528 cloudflared-linux-x86_64.rpm";
  }
}
function httpRequestJson(opts) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ok = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const fail = (msg) => {
      if (!settled) {
        settled = true;
        reject(new Error(msg));
      }
    };
    const payload = opts.body === void 0 ? null : Buffer.from(JSON.stringify(opts.body), "utf-8");
    let req;
    try {
      req = http.request(
        {
          host: opts.host,
          port: opts.port,
          path: opts.path,
          method: opts.method || "GET",
          headers: payload ? { "Content-Type": "application/json", "Content-Length": String(payload.length) } : void 0
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => {
            if (chunks.length < 64) chunks.push(c);
          });
          res.on("end", () => {
            let parsed = null;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
            } catch {
              parsed = null;
            }
            ok({ status: res.statusCode || 0, body: parsed });
          });
          res.on("error", () => fail("\u54CD\u5E94\u8BFB\u53D6\u5931\u8D25"));
        }
      );
    } catch (e) {
      fail(errText(e));
      return;
    }
    req.setTimeout(Math.max(1, opts.timeoutMs), () => {
      try {
        req.destroy();
      } catch {
      }
      fail("\u8BF7\u6C42\u8D85\u65F6");
    });
    req.on("error", () => fail("\u8FDE\u63A5\u5931\u8D25"));
    if (payload) req.write(payload);
    req.end();
  });
}
let _hub = null;
function startDevicesHub(opts) {
  _hub = new DeviceHub(opts);
  try {
    _hub.startMdns();
  } catch {
  }
  return _hub;
}
function getDevicesHub() {
  return _hub;
}
function stopDevicesHub() {
  if (!_hub) return;
  try {
    _hub.stopAll();
  } catch {
  }
  _hub = null;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DISCOVERY_STALE_MAX,
  DISCOVERY_SWEEP_MS,
  DISCOVERY_TTL_MS,
  DeviceHub,
  MDNS_PUBLISH_CHECK_MS,
  PAIR_CODE_TTL_MS,
  PAIR_HISTORY_MAX,
  PAIR_LOCK_MS,
  PAIR_MAX_FAILS,
  PEERS_FILE,
  PEERS_MAX,
  PEER_ONLINE_WINDOW_MS,
  PEER_PROBE_TIMEOUT_MS,
  PROXY_PAIR_TIMEOUT_MS,
  TUNNEL_LOG_TAIL,
  discoveryKey,
  genPairCode,
  genPeerId,
  getDevicesHub,
  isSelfDiscovered,
  isSelfPeer,
  markPairUsed,
  newPairState,
  normalizePeerHost,
  pairAttemptCheck,
  pairAttemptFail,
  pairAttemptReset,
  pairCheck,
  parseHealthName,
  peerIsOnline,
  peerPublic,
  peerUrl,
  peersRemove,
  peersSanitize,
  peersUpsert,
  pickPrimaryIp,
  sanitizePeerInput,
  startDevicesHub,
  stopDevicesHub,
  tunnelInstallHint
});
