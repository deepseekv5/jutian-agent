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
  DeviceHub: () => DeviceHub,
  PAIR_CODE_TTL_MS: () => PAIR_CODE_TTL_MS,
  PAIR_HISTORY_MAX: () => PAIR_HISTORY_MAX,
  PAIR_LOCK_MS: () => PAIR_LOCK_MS,
  PAIR_MAX_FAILS: () => PAIR_MAX_FAILS,
  TUNNEL_LOG_TAIL: () => TUNNEL_LOG_TAIL,
  genPairCode: () => genPairCode,
  getDevicesHub: () => getDevicesHub,
  markPairUsed: () => markPairUsed,
  newPairState: () => newPairState,
  pairAttemptCheck: () => pairAttemptCheck,
  pairAttemptFail: () => pairAttemptFail,
  pairAttemptReset: () => pairAttemptReset,
  pairCheck: () => pairCheck,
  startDevicesHub: () => startDevicesHub,
  stopDevicesHub: () => stopDevicesHub,
  tunnelInstallHint: () => tunnelInstallHint
});
module.exports = __toCommonJS(devicesHub_exports);
var os = __toESM(require("os"), 1);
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
      if (!this.bonjourInstance) this.bonjourInstance = new import_bonjour_service.Bonjour({ loopback: false });
      this.mdnsService = this.bonjourInstance.publish({
        name: this.mdnsName(),
        type: "jutian-agent",
        port: this.opts.port,
        txt: { name: this.hostname, ver: String(this.opts.version || "unknown"), proto: "http" }
      });
      this.mdnsService.on("error", () => {
        try {
          this.mdnsService = null;
        } catch {
        }
      });
      return { started: true };
    } catch (e) {
      this.mdnsService = null;
      return { started: false, error: errText(e) };
    }
  }
  /** 面板可手动关闭广播 */
  stopMdns() {
    this.mdnsWanted = false;
    try {
      if (this.mdnsService) this.mdnsService.stop(() => {
      });
    } catch {
    }
    this.mdnsService = null;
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
  DeviceHub,
  PAIR_CODE_TTL_MS,
  PAIR_HISTORY_MAX,
  PAIR_LOCK_MS,
  PAIR_MAX_FAILS,
  TUNNEL_LOG_TAIL,
  genPairCode,
  getDevicesHub,
  markPairUsed,
  newPairState,
  pairAttemptCheck,
  pairAttemptFail,
  pairAttemptReset,
  pairCheck,
  startDevicesHub,
  stopDevicesHub,
  tunnelInstallHint
});
