/**
 * 多设备互联模块（devices hub，v18.8）
 *
 * 解决的问题：桌面端（Electron）与手机/平板之间此前只有一条 remote.html?t=<token>
 * 的旧配对链路——token 直接印在二维码里，泄露即永久有效（只能手动 rotate）。
 * 本模块提供一条「短码配对」链路：
 *   桌面生成 6 位一次性配对码（120 秒过期）→ 手机扫码/输码 → 换回正式远程令牌。
 *
 * 安全设计（从严）：
 *   - 配对码 6 位数字，码空间 10^6；120 秒过期 + 一次性（用掉即失效）。
 *   - 每 IP 限速：累计 5 次失败锁定 60 秒（内存 Map，不落盘）。锁定窗口过后
 *     计数清零重新计——5 次失败/60 秒/10^6 码空间，暴力枚举在数学上不可行
 *     （期望需要 ~50 万次尝试 × 60 秒窗口 ≈ 347 天，且每次尝试都被限速卡死）。
 *   - 配对成功返回的 token 与 serve.ts 远程门卫校验的是**同一份** remote.json
 *     令牌（通过可注入的 getRemoteToken 获取），绝不另造第二套令牌体系。
 *
 * 与 serve.ts 的接线方式（同 FAILURE_RECOVERY / MISSION_TRACKER 的 .cjs 旁加载模式）：
 *   const DEVICES_HUB = require("./src/server/devicesHub.cjs")
 *   在 http 监听回调里：DEVICES_HUB.startDevicesHub({ port, version, getRemoteToken })
 *   退出钩子里：DEVICES_HUB.stopDevicesHub()
 *
 * 状态机（配对码 + 限速）写成可导出纯函数，见文件尾部导出——tests/devicesHub.test.ts
 * 直接单测这些纯函数，不依赖网络/文件系统。
 *
 * 注意编译方式：esbuild 无 --bundle（npm run build:server），import 的 npm 包
 * 保留为运行时 require——bonjour-service 已加入 dependencies 且在
 * electron-builder build.files 里（含传递依赖 multicast-dns/dns-packet 等），
 * node -e "require('bonjour-service')" 已验证可解析。
 */
import * as os from "os"
import * as cp from "child_process"
import { randomInt } from "crypto"
import { Bonjour } from "bonjour-service"

// ─────────────────────────────────────────────────────────────
// 常量：配对码安全参数
// ─────────────────────────────────────────────────────────────

/** 配对码有效期（毫秒）：120 秒，与二维码上的码同寿命 */
export const PAIR_CODE_TTL_MS = 120 * 1000
/** 每 IP 最大连续失败次数，超过即锁定 */
export const PAIR_MAX_FAILS = 5
/** 锁定时长（毫秒） */
export const PAIR_LOCK_MS = 60 * 1000
/** 配对历史环形缓冲上限 */
export const PAIR_HISTORY_MAX = 20
/** 隧道日志尾迹保留行数 */
export const TUNNEL_LOG_TAIL = 30

// ─────────────────────────────────────────────────────────────
// 纯函数：配对码状态机（无副作用，时间由调用方注入）
// ─────────────────────────────────────────────────────────────

/** 一个活动配对码的完整状态 */
export interface PairCodeState {
  /** 6 位数字字符串（保留前导零） */
  code: string
  createdAt: number
  /** 过期时刻（毫秒时间戳）= createdAt + PAIR_CODE_TTL_MS */
  expiresAt: number
  /** 被用掉的时刻；null = 尚未使用（一次性语义） */
  usedAt: number | null
}

/** pairCheck 的失败原因。no_code=当前无活动码；format=不是 6 位数字 */
export type PairCheckFail = "no_code" | "format" | "expired" | "used" | "mismatch"

export type PairCheckResult =
  | { ok: true; state: PairCodeState }
  | { ok: false; reason: PairCheckFail }

/**
 * 生成 6 位数字码。默认用 crypto.randomInt（密码学强度，防猜码偏差）；
 * 测试可注入确定性 rand。
 */
export function genPairCode(rand: () => number = () => randomInt(0, 1_000_000) / 1_000_000): string {
  const n = Math.floor(rand() * 1_000_000) % 1_000_000
  return String(n).padStart(6, "0")
}

/** 新建一个活动配对码（创建即覆盖旧码——同一时刻只有一个有效码，码空间不叠加） */
export function newPairState(now: number, ttlMs: number = PAIR_CODE_TTL_MS, rand?: () => number): PairCodeState {
  return { code: genPairCode(rand), createdAt: now, expiresAt: now + ttlMs, usedAt: null }
}

/** 一次性语义：标记为已用 */
export function markPairUsed(state: PairCodeState | null, now: number): void {
  if (state && state.usedAt === null) state.usedAt = now
}

/**
 * 校验一个提交的配对码。顺序（从严）：
 *   无活动码 → 格式 → 过期 → 已用 → 不匹配。
 * 格式先于过期/已用：垃圾输入不泄露码的存活状态。
 * 过期先于已用：一枚「既过期又已用」的码只报过期，不给探测者额外信息。
 */
export function pairCheck(state: PairCodeState | null | undefined, supplied: string, now: number): PairCheckResult {
  if (!state) return { ok: false, reason: "no_code" }
  const s = String(supplied == null ? "" : supplied).trim()
  if (!/^\d{6}$/.test(s)) return { ok: false, reason: "format" }
  if (now >= state.expiresAt) return { ok: false, reason: "expired" }
  if (state.usedAt !== null) return { ok: false, reason: "used" }
  if (s !== state.code) return { ok: false, reason: "mismatch" }
  return { ok: true, state }
}

// ─────────────────────────────────────────────────────────────
// 纯函数：每 IP 失败限速 / 锁定
// ─────────────────────────────────────────────────────────────

/** 每 IP 的尝试记录（内存态，进程重启即清零——限速不需要持久化） */
export interface PairAttemptRec {
  /** 当前窗口内的失败次数 */
  fails: number
  /** 锁定截止时刻；0 = 未锁定 */
  lockedUntil: number
  /** 最近一次失败时刻（用于清理陈旧记录） */
  lastAt: number
}

/** 该 IP 当前是否处于锁定中 */
export function pairAttemptCheck(rec: PairAttemptRec | null | undefined, now: number): { locked: boolean; retryAfterMs: number; fails: number } {
  if (!rec) return { locked: false, retryAfterMs: 0, fails: 0 }
  const left = rec.lockedUntil - now
  if (left > 0) return { locked: true, retryAfterMs: left, fails: rec.fails }
  return { locked: false, retryAfterMs: 0, fails: rec.fails }
}

/**
 * 记一次失败。第 PAIR_MAX_FAILS 次失败触发锁定：lockedUntil = now + PAIR_LOCK_MS，
 * 同时把 fails 清零——锁定结束后是全新窗口（不会出现「历史失败」永远压着新尝试）。
 */
export function pairAttemptFail(rec: PairAttemptRec | null | undefined, now: number, maxFails: number = PAIR_MAX_FAILS, lockMs: number = PAIR_LOCK_MS): PairAttemptRec {
  const base: PairAttemptRec = rec ? { fails: rec.fails, lockedUntil: rec.lockedUntil, lastAt: now } : { fails: 0, lockedUntil: 0, lastAt: now }
  base.fails += 1
  if (base.fails >= maxFails) {
    base.lockedUntil = now + lockMs
    base.fails = 0
  }
  return base
}

/** 配对成功后清空该 IP 的失败记录（不惩罚已成功者） */
export function pairAttemptReset(): PairAttemptRec {
  return { fails: 0, lockedUntil: 0, lastAt: 0 }
}

// ─────────────────────────────────────────────────────────────
// DeviceHub：mDNS 广播 + cloudflared 隧道 + 配对编排
// ─────────────────────────────────────────────────────────────

/** bonjour-service 的最小结构面（免引其类型包，运行时才是 require） */
interface MdnsServiceLike {
  stop(cb?: () => void): void
  on(event: string, cb: (...args: unknown[]) => void): void
}
interface BonjourLike {
  publish(opts: { name: string; type: string; port: number; txt: Record<string, string> }): MdnsServiceLike
  destroy(): void
}

/** 统一的错误文本（避免 catch (e: any)） */
function errText(e: unknown): string {
  const m = (e as { message?: unknown } | null)?.message
  return String(m != null ? m : e)
}

export interface DeviceHubOptions {
  /** 服务端口（serve.ts 的 PORT，含环境变量覆盖） */
  port: number
  /** 应用版本（package.json version，进 mDNS TXT） */
  version?: string
  /** 服务名（默认 os.hostname()） */
  hostname?: string
  /** 取正式远程令牌（serve.ts 注入：读写 ~/.lyclaw/data/remote.json，与远程门卫同一份） */
  getRemoteToken: () => string
  /** 时间源（测试注入） */
  nowFn?: () => number
}

export interface PairHistoryEntry {
  time: string
  ua: string
  ip: string
  deviceName: string
}

export class DeviceHub {
  private opts: DeviceHubOptions
  private now: () => number
  private pairState: PairCodeState | null = null
  private attempts = new Map<string, PairAttemptRec>()
  private history: PairHistoryEntry[] = []
  // mDNS
  private bonjourInstance: BonjourLike | null = null
  private mdnsService: MdnsServiceLike | null = null
  private mdnsWanted = false
  // 隧道
  private tunnelProc: cp.ChildProcess | null = null
  private tunnelInstalledCache: { at: number; bin: string | null } | null = null
  private tunnelUrl = ""
  private tunnelStartedAt = 0
  private tunnelError = ""
  private tunnelManualStop = false
  private tunnelLog: string[] = []
  private tunnelLineBuf = ""

  constructor(opts: DeviceHubOptions) {
    this.opts = opts
    this.now = opts.nowFn || (() => Date.now())
  }

  get hostname(): string {
    return this.opts.hostname || os.hostname()
  }

  get port(): number {
    return this.opts.port
  }

  // ── 局域网信息 ──
  lanIps(): string[] {
    const out: string[] = []
    try {
      const ifs = os.networkInterfaces()
      for (const list of Object.values(ifs)) {
        for (const i of list || []) {
          // Node ≥18.1 family 是 "IPv4" 字符串，旧版是数字 4——两种都认
          if ((i.family === "IPv4" || (i.family as unknown) === 4) && !i.internal && i.address) {
            if (out.indexOf(i.address) < 0) out.push(i.address)
          }
        }
      }
    } catch { /* 拿不到网卡信息就报空列表，info() 用 127.0.0.1 兜底 */ }
    return out
  }

  /** /api/devices/info 的出参（全部为非敏感信息，此端点免 token） */
  info() {
    const n = this.now()
    const active = !!this.pairState && this.pairState.usedAt === null && n < this.pairState.expiresAt
    const mdnsRunning = !!(this.mdnsWanted && this.mdnsService)
    return {
      port: this.opts.port,
      lanIps: this.lanIps(),
      mdns: { running: mdnsRunning, name: mdnsRunning ? this.mdnsName() : "" },
      tunnel: {
        installed: this.tunnelInstalledCache ? !!this.tunnelInstalledCache.bin : null,
        running: !!(this.tunnelProc && this.tunnelProc.exitCode === null && !this.tunnelProc.killed),
        url: this.tunnelUrl,
        error: this.tunnelError,
        startedAt: this.tunnelStartedAt || 0,
      },
      pairCode: {
        active,
        expiresIn: active ? Math.max(0, Math.ceil((this.pairState!.expiresAt - n) / 1000)) : 0,
      },
    }
  }

  // ── mDNS 广播（_jutian-agent._tcp）──
  private mdnsName(): string {
    return `jutian-agent@${this.hostname}`
  }

  /** serve 监听成功后调用。失败只降级（局域网发现不可用），绝不影响主服务 */
  startMdns(): { started: boolean; error?: string } {
    this.mdnsWanted = true
    if (this.mdnsService) return { started: true }
    try {
      if (!this.bonjourInstance) this.bonjourInstance = new Bonjour({ loopback: false }) as unknown as BonjourLike
      this.mdnsService = this.bonjourInstance.publish({
        name: this.mdnsName(),
        type: "jutian-agent",
        port: this.opts.port,
        txt: { name: this.hostname, ver: String(this.opts.version || "unknown"), proto: "http" },
      })
      this.mdnsService.on("error", () => { try { this.mdnsService = null; } catch {} })
      return { started: true }
    } catch (e) {
      this.mdnsService = null
      return { started: false, error: errText(e) }
    }
  }

  /** 面板可手动关闭广播 */
  stopMdns(): void {
    this.mdnsWanted = false
    try { if (this.mdnsService) this.mdnsService.stop(() => {}); } catch {}
    this.mdnsService = null
  }

  // ── 配对码 ──
  /** 桌面端创建配对码（要 token 的端点调用）。新码覆盖旧码 */
  createPairCode(): { code: string; expiresAt: number; createdAt: number; qr: string } {
    const n = this.now()
    this.pairState = newPairState(n)
    const ip = this.lanIps()[0] || "127.0.0.1"
    // 多网卡取第一个 IPv4；前端用 qrcode 库把这个 payload 渲染成二维码
    const qr = `http://${ip}:${this.opts.port}/#/pair?host=${ip}&port=${this.opts.port}&code=${this.pairState.code}`
    return { code: this.pairState.code, expiresAt: this.pairState.expiresAt, createdAt: this.pairState.createdAt, qr }
  }

  /** 是否有未用未过期的活动码 */
  hasActivePairCode(): boolean {
    const s = this.pairState
    return !!s && s.usedAt === null && this.now() < s.expiresAt
  }

  /**
   * 手机端提交配对码（免 token 端点）。限速/锁定全部走纯函数状态机。
   * 返回 ok=false 时带 status 供 HTTP 层使用（400 业务失败 / 429 限速锁定）。
   */
  pair(supplied: string, meta: { ip: string; ua?: string; deviceName?: string }): { ok: true; token: string; name: string } | { ok: false; status: number; error: string; retryAfterMs?: number } {
    const n = this.now()
    const ip = String(meta.ip || "unknown").replace(/^::ffff:/, "")
    const lock = pairAttemptCheck(this.attempts.get(ip), n)
    if (lock.locked) {
      return { ok: false, status: 429, error: `失败次数过多，已锁定，请 ${Math.ceil(lock.retryAfterMs / 1000)} 秒后再试`, retryAfterMs: lock.retryAfterMs }
    }
    const chk = pairCheck(this.pairState, supplied, n)
    if (!chk.ok) {
      const rec = pairAttemptFail(this.attempts.get(ip), n)
      this.attempts.set(ip, rec)
      this.pruneAttempts(n)
      const msgs: Record<PairCheckFail, string> = {
        no_code: "当前没有有效配对码，请先在桌面端生成",
        format: "配对码格式不正确（应为 6 位数字）",
        expired: "配对码已过期，请重新生成",
        used: "配对码已被使用，请重新生成",
        mismatch: "配对码不正确",
      }
      const justLocked = rec.lockedUntil > n
      const suffix = justLocked ? `；失败次数过多，已锁定 ${PAIR_LOCK_MS / 1000} 秒` : ""
      return { ok: false, status: 400, error: msgs[chk.reason] + suffix }
    }
    // 成功：一次性消费 + 清该 IP 失败计数 + 记历史
    markPairUsed(this.pairState, n)
    this.attempts.set(ip, pairAttemptReset())
    this.history.unshift({
      time: new Date(n).toISOString(),
      ua: String(meta.ua || "").slice(0, 200),
      ip,
      deviceName: String(meta.deviceName || guessDeviceName(meta.ua)).slice(0, 64),
    })
    if (this.history.length > PAIR_HISTORY_MAX) this.history.length = PAIR_HISTORY_MAX
    return { ok: true, token: this.opts.getRemoteToken(), name: this.hostname }
  }

  /** 配对成功记录（环形 20 条） */
  pairHistory(): PairHistoryEntry[] {
    return this.history.slice()
  }

  /** 顺手清理：超过锁定窗 + 15 分钟没动静的记录（防 Map 无限膨胀） */
  private pruneAttempts(n: number): void {
    const stale = n - PAIR_LOCK_MS - 15 * 60 * 1000
    for (const [k, v] of this.attempts) {
      if (v.lastAt < stale && v.lockedUntil < n) this.attempts.delete(k)
    }
  }

  // ── cloudflared quick tunnel ──
  /** which/where 检测 cloudflared，30 秒缓存 */
  async detectCloudflared(): Promise<string | null> {
    const n = this.now()
    if (this.tunnelInstalledCache && n - this.tunnelInstalledCache.at < 30 * 1000) {
      return this.tunnelInstalledCache.bin
    }
    const isWin = process.platform === "win32"
    let bin: string | null = null
    await new Promise<void>((resolve) => {
      try {
        cp.execFile(isWin ? "where" : "which", [isWin ? "cloudflared.exe" : "cloudflared"], { timeout: 5000 }, (err, stdout) => {
          if (!err && stdout) {
            const first = String(stdout).split(/\r?\n/)[0]?.trim()
            if (first) bin = first
          }
          resolve()
        })
      } catch { resolve() }
    })
    this.tunnelInstalledCache = { at: n, bin }
    return bin
  }

  /** 启动 quick tunnel。未安装返回 hint（按平台给出安装命令） */
  async tunnelStart(): Promise<{ success: boolean; url?: string; error?: string; hint?: string; installed?: boolean }> {
    if (this.tunnelProc && this.tunnelProc.exitCode === null && !this.tunnelProc.killed) {
      return { success: true, url: this.tunnelUrl || undefined }
    }
    const bin = await this.detectCloudflared()
    if (!bin) {
      return {
        success: false,
        installed: false,
        error: "cloudflared 未安装",
        hint: tunnelInstallHint(),
      }
    }
    this.tunnelManualStop = false
    this.tunnelError = ""
    this.tunnelUrl = ""
    this.tunnelLog = []
    this.tunnelLineBuf = ""
    let proc: cp.ChildProcess
    try {
      proc = cp.spawn(bin, ["tunnel", "--url", `http://127.0.0.1:${this.opts.port}`, "--no-autoupdate"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (e) {
      this.tunnelError = errText(e)
      return { success: false, error: this.tunnelError }
    }
    this.tunnelProc = proc
    const onLine = (line: string) => {
      if (!line.trim()) return
      this.tunnelLog.push(line.slice(0, 500))
      if (this.tunnelLog.length > TUNNEL_LOG_TAIL) this.tunnelLog.shift()
      // trycloudflare 把分配的临时域名打在输出里（stdout/stderr 都可能）
      const m = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)
      if (m && !this.tunnelUrl) {
        this.tunnelUrl = m[0]
        this.tunnelStartedAt = this.now()
        this.tunnelError = ""
      }
    }
    const pump = (chunk: Buffer) => {
      this.tunnelLineBuf += chunk.toString("utf8")
      let nl: number
      while ((nl = this.tunnelLineBuf.indexOf("\n")) >= 0) {
        const line = this.tunnelLineBuf.slice(0, nl).replace(/\r$/, "")
        this.tunnelLineBuf = this.tunnelLineBuf.slice(nl + 1)
        onLine(line)
      }
    }
    proc.stdout?.on("data", pump)
    proc.stderr?.on("data", pump)
    proc.on("error", (e: Error) => {
      this.tunnelError = errText(e)
    })
    proc.on("exit", (code: number | null, signal: string | null) => {
      // 异常退出自动清状态；用户手动 stop 不算异常
      if (!this.tunnelManualStop) {
        this.tunnelError = `cloudflared 已退出（code=${code == null ? "null" : code}${signal ? ` signal=${signal}` : ""}）`
      }
      this.tunnelUrl = ""
      this.tunnelStartedAt = 0
      this.tunnelProc = null
    })
    return { success: true }
  }

  /** 停止隧道（proc.kill 即可，cloudflared 单进程） */
  tunnelStop(): { success: boolean } {
    this.tunnelManualStop = true
    try { if (this.tunnelProc) this.tunnelProc.kill("SIGTERM"); } catch {}
    this.tunnelProc = null
    this.tunnelUrl = ""
    this.tunnelStartedAt = 0
    return { success: true }
  }

  /** /api/devices/tunnel/status 出参（免 token，无敏感信息） */
  tunnelStatus() {
    return {
      installed: this.tunnelInstalledCache ? !!this.tunnelInstalledCache.bin : null,
      running: !!(this.tunnelProc && this.tunnelProc.exitCode === null && !this.tunnelProc.killed),
      url: this.tunnelUrl,
      logTail: this.tunnelLog.slice(-TUNNEL_LOG_TAIL),
      error: this.tunnelError,
      startedAt: this.tunnelStartedAt || 0,
    }
  }

  /** serve 退出钩子：同步清理（mDNS 退播 + 杀隧道子进程） */
  stopAll(): void {
    this.stopMdns()
    try { if (this.bonjourInstance) this.bonjourInstance.destroy(); } catch {}
    this.bonjourInstance = null
    this.tunnelManualStop = true
    try { if (this.tunnelProc) this.tunnelProc.kill("SIGTERM"); } catch {}
    this.tunnelProc = null
  }
}

/** 按 UA 猜设备名（手机端没带 name 字段时的兜底） */
function guessDeviceName(ua?: string): string {
  const s = String(ua || "")
  if (/iphone/i.test(s)) return "iPhone"
  if (/ipad/i.test(s)) return "iPad"
  if (/android/i.test(s)) return "Android"
  if (/mobile/i.test(s)) return "移动设备"
  return "浏览器设备"
}

/** cloudflared 安装提示（按平台） */
export function tunnelInstallHint(): string {
  switch (process.platform) {
    case "darwin": return "brew install cloudflared"
    case "win32": return "winget install Cloudflare.cloudflared"
    default: return "linux 官方安装：deb → https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb（sudo dpkg -i）；rpm 用 cloudflared-linux-x86_64.rpm"
  }
}

// ─────────────────────────────────────────────────────────────
// 单例门面（serve.ts 旁加载入口，同 mcp.cjs 的 init 模式）
// ─────────────────────────────────────────────────────────────

let _hub: DeviceHub | null = null

/** serve 监听成功后调用；mDNS 失败只降级不抛出 */
export function startDevicesHub(opts: DeviceHubOptions): DeviceHub {
  _hub = new DeviceHub(opts)
  try { _hub.startMdns(); } catch {}
  return _hub
}

export function getDevicesHub(): DeviceHub | null {
  return _hub
}

/** serve 退出钩子（exit/SIGTERM/SIGINT），必须同步、绝不抛 */
export function stopDevicesHub(): void {
  if (!_hub) return
  try { _hub.stopAll(); } catch {}
  _hub = null
}
