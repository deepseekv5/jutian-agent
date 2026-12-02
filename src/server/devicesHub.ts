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
 * v18.9 新增「电脑之间的对等互联」（本文件后半）：
 *   - mDNS 互发现：与广播共用同一 Bonjour 实例（loopback:true，见 startMdns/
 *     startDiscovery 注释）挂 find({ type: 'jutian-agent' }) 浏览器，
 *     维护发现缓存（10 秒无 mDNS 流量即老化下线），/api/devices/discover 列出
 *     局域网里其它运行巨天 agent 的电脑（排除自己）。
 *   - 互联清单 peers：DATA_DIR/peers.json 持久化（与 remote.json 同目录同权限）。
 *     token 字段为**对方机器的 remote token，明文存储**——与 remote.json 的存储
 *     口径一致：都位于用户主目录（~/.lyclaw/data，权限同用户文件，不进代码仓库、
 *     不进任何打包产物），换 remote.json 明文存令牌的既有先例（v5.5 起如此）。
 *     GET /api/devices/peers 永不回传 token。
 *   - 输码接入 proxy-pair：A 面板输 B 的 6 位码 + host:port → A 的 serve 后端向
 *     B 的 /api/devices/pair 发起 server-to-server 配对（无 CORS），拿到 B 的
 *     remote token 自动写入 peers.json。
 *
 * 注意编译方式：esbuild 无 --bundle（npm run build:server），import 的 npm 包
 * 保留为运行时 require——bonjour-service 已加入 dependencies 且在
 * electron-builder build.files 里（含传递依赖 multicast-dns/dns-packet 等），
 * node -e "require('bonjour-service')" 已验证可解析。
 */
import * as os from "os"
import * as fs from "fs"
import * as path from "path"
import * as http from "http"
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
// v18.9 常量：互发现 + 互联清单
// ─────────────────────────────────────────────────────────────

/** 发现缓存老化阈值：10 秒内没有任何 mDNS 应答流量即视为下线 */
export const DISCOVERY_TTL_MS = 10 * 1000
/** 发现老化清理 / 主动探测一圈的扫描周期 */
export const DISCOVERY_SWEEP_MS = 5 * 1000
/** 下线条目的「复活」缓存上限（服务短暂离线又回来时用它秒回，不丢 ver/name） */
export const DISCOVERY_STALE_MAX = 50
/** peers.json 文件名（DATA_DIR 下，与 remote.json 同目录同权限） */
export const PEERS_FILE = "peers.json"
/** 互联清单数量上限：超出拒绝创建 */
export const PEERS_MAX = 20
/** 探测对方 /api/health 的超时 */
export const PEER_PROBE_TIMEOUT_MS = 2 * 1000
/** proxy-pair（server-to-server 配对）的超时 */
export const PROXY_PAIR_TIMEOUT_MS = 5 * 1000
/** lastOkAt 距今多久以内算「在线」（peers 列表的 online 字段） */
export const PEER_ONLINE_WINDOW_MS = 5 * 60 * 1000
/** mDNS 发布后同名冲突复查延迟（bonjour-service probe ≈ 3×250ms + 随机 ≤250ms） */
export const MDNS_PUBLISH_CHECK_MS = 2600

// ─────────────────────────────────────────────────────────────
// 纯函数：mDNS 互发现（去 keys / 排除自己 / 选主连接地址）
// ─────────────────────────────────────────────────────────────

/** 发现缓存的一条记录（fqdn 仅用于 raw mDNS 包的活性匹配，不出端点） */
export interface DiscoveredEntry {
  key: string
  fqdn: string
  name: string
  host: string
  port: number
  ips: string[]
  ver: string
  lastSeen: number
}

/** bonjour-service 浏览器抛上来的 service 对象的最小结构面 */
export interface DiscoveredServiceLike {
  name?: string
  host?: string
  port?: number
  fqdn?: string
  txt?: Record<string, unknown> | null
  addresses?: string[]
  referer?: { address?: string } | null
}

/** 本机端点信息（判断「是不是自己」用，时间无关、可注入便于测试） */
export interface SelfEndpoint {
  port: number
  hostname: string
  lanIps: string[]
}

/** mDNS 缓存 key：host 归一化（去尾部点、小写）后 `${host}:${port}` */
export function discoveryKey(host: string, port: number): string {
  const h = String(host || "").trim().replace(/\.$/, "").toLowerCase()
  return `${h}:${port}`
}

/**
 * 判定一个 mDNS 发现的服务是不是本机自己的广播。
 * 依 port 相等 + 以下任一：SRV target 等于本机 hostname（容忍 .local 后缀差——
 * mDNS 主机名常是 <hostname>.local.，os.hostname() 只有短名）；referer/A 记录 IP
 * 命中本机任一局域网 IPv4。bonjour 已 loopback:false（收不到自己的组播包），
 * 这里是多实例/回环异常时的兜底。
 */
export function isSelfDiscovered(svc: DiscoveredServiceLike, self: SelfEndpoint): boolean {
  if (Math.floor(Number(svc.port) || 0) !== self.port) return false
  const host = String(svc.host || "").trim().replace(/\.$/, "").toLowerCase()
  const selfHost = String(self.hostname || "").trim().replace(/\.$/, "").toLowerCase()
  if (host && selfHost) {
    const stripLocal = (h: string) => h.replace(/\.local$/, "")
    if (host === selfHost || stripLocal(host) === stripLocal(selfHost)) return true
  }
  const cand: string[] = []
  const ra = svc.referer && svc.referer.address ? String(svc.referer.address) : ""
  if (ra) cand.push(ra)
  if (Array.isArray(svc.addresses)) for (const a of svc.addresses) cand.push(String(a))
  const mine = new Set(self.lanIps.map((s) => String(s)))
  return cand.some((a) => mine.has(a))
}

/** 归一化对方 host：剥 scheme/路径/尾部端口（容忍粘贴整条 URL），去尾部点、小写 */
export function normalizePeerHost(host: string): string {
  let h = String(host || "").trim()
  h = h.replace(/^https?:\/\//i, "").split(/[/?#]/)[0]
  if (h.startsWith("[")) {
    const m = h.match(/^\[([^\]]+)\]/)
    if (m) return m[1].toLowerCase()
  }
  h = h.replace(/:\d+$/, "")
  return h.trim().replace(/\.$/, "").toLowerCase()
}

/** 判定 peer 的 host:port 是否就是本机自己（本机不算互联设备，防自环；hostname 容忍 .local 后缀差） */
export function isSelfPeer(host: string, port: number, self: SelfEndpoint): boolean {
  const h = normalizePeerHost(host)
  const p = Math.floor(Number(port) || 0)
  if (!h || p !== self.port) return false
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true
  const selfHost = String(self.hostname || "").trim().replace(/\.$/, "").toLowerCase()
  if (selfHost) {
    const stripLocal = (x: string) => x.replace(/\.local$/, "")
    if (h === selfHost || stripLocal(h) === stripLocal(selfHost)) return true
  }
  return self.lanIps.indexOf(h) >= 0
}

/** 从 ips 里挑主连接地址：优先点分 IPv4（.local 域名在 Windows 上解析不可靠） */
export function pickPrimaryIp(ips: string[]): string {
  for (const ip of Array.isArray(ips) ? ips : []) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip))) return String(ip)
  }
  return ""
}

// ─────────────────────────────────────────────────────────────
// 纯函数：互联清单（peers）——去重 / 上限 / 清洗 / 出参形状
// ─────────────────────────────────────────────────────────────

/** peers.json 里的一条互联记录 */
export interface PeerEntry {
  id: string
  name: string
  host: string
  port: number
  /**
   * 对方机器的 remote token——明文存储，与 remote.json 同目录同权限
   * （~/.lyclaw/data，用户主目录权限；GET /api/devices/peers 永不回传）。
   */
  token: string
  addedAt: number
  lastOkAt: number
}

/** /api/devices/peers 对外形状：无 token，附 online 推断 */
export interface PeerPublic {
  id: string
  name: string
  host: string
  port: number
  addedAt: number
  lastOkAt: number
  online: boolean
}

export interface PeerInput {
  name?: unknown
  host?: unknown
  port?: unknown
  token?: unknown
}

/** 生成 peer id（时间戳 36 进制 + 随机尾，测试可注入确定性 rand） */
export function genPeerId(now: number, rand: () => number = () => randomInt(0, 1_000_000) / 1_000_000): string {
  const tail = Math.floor(rand() * 1_000_000).toString(36)
  return `p_${now.toString(36)}_${tail.padStart(4, "0")}`
}

/** 校验并清洗 POST /api/devices/peers 的入参 */
export function sanitizePeerInput(raw: PeerInput): { ok: true; value: { name: string; host: string; port: number; token: string } } | { ok: false; error: string } {
  const host = normalizePeerHost(String(raw.host == null ? "" : raw.host))
  if (!host) return { ok: false, error: "缺少 host" }
  const port = Math.floor(Number(raw.port))
  if (!Number.isFinite(port) || port < 1 || port > 65535) return { ok: false, error: "端口不合法（1-65535）" }
  const token = String(raw.token == null ? "" : raw.token).trim()
  if (!token) return { ok: false, error: "缺少对方令牌 token" }
  const name = String(raw.name == null ? "" : raw.name).trim().slice(0, 64) || host
  return { ok: true, value: { name, host, port, token } }
}

/**
 * 清洗从磁盘读到的 peers.json（坏条目丢弃不抛，数量截到上限）。
 * 写盘口径见 savePeers：token 明文与 remote.json 同级同权限。
 */
export function peersSanitize(items: unknown): PeerEntry[] {
  if (!Array.isArray(items)) return []
  const out: PeerEntry[] = []
  for (const it of items.slice(0, PEERS_MAX)) {
    if (!it || typeof it !== "object") continue
    const o = it as Record<string, unknown>
    const host = normalizePeerHost(String(o.host == null ? "" : o.host))
    const port = Math.floor(Number(o.port))
    const token = String(o.token == null ? "" : o.token).trim()
    if (!host || !token || !Number.isFinite(port) || port < 1 || port > 65535) continue
    out.push({
      id: String(o.id == null ? "" : o.id).slice(0, 64) || genPeerId(Date.now()),
      name: String(o.name == null ? "" : o.name).slice(0, 64) || host,
      host,
      port,
      token,
      addedAt: Number(o.addedAt) || 0,
      lastOkAt: Number(o.lastOkAt) || 0,
    })
  }
  return out
}

export type PeersUpsertResult =
  | { ok: true; items: PeerEntry[]; entry: PeerEntry; created: boolean }
  | { ok: false; reason: "limit"; error: string; items: PeerEntry[] }

/**
 * 去重插入：同 host:port 视为同一台——覆盖 name/host/port/token，但保留
 * 原有的 id / addedAt / lastOkAt（历史事实不因换令牌而清零）。新增受 PEERS_MAX 上限约束。
 */
export function peersUpsert(
  items: PeerEntry[],
  value: { name: string; host: string; port: number; token: string },
  now: number,
  max: number = PEERS_MAX,
  genId: (n: number) => string = (n) => genPeerId(n),
): PeersUpsertResult {
  const idx = items.findIndex((p) => p.host === value.host && p.port === value.port)
  if (idx >= 0) {
    const old = items[idx]
    const merged: PeerEntry = { ...old, name: value.name || old.name, host: value.host, port: value.port, token: value.token }
    const next = items.slice()
    next[idx] = merged
    return { ok: true, items: next, entry: merged, created: false }
  }
  if (items.length >= max) {
    return { ok: false, reason: "limit", error: `互联清单已达上限（${max} 台），请先删除不再使用的设备`, items }
  }
  const entry: PeerEntry = { id: genId(now), name: value.name, host: value.host, port: value.port, token: value.token, addedAt: now, lastOkAt: 0 }
  return { ok: true, items: items.concat([entry]), entry, created: true }
}

/** 按 id 移除；id 不存在返回 removed:false（幂等） */
export function peersRemove(items: PeerEntry[], id: string): { items: PeerEntry[]; removed: boolean } {
  const next = items.filter((p) => p.id !== id)
  return { items: next, removed: next.length !== items.length }
}

/** lastOkAt 在窗口内即在线（不做主动探测的推断口径） */
export function peerIsOnline(p: Pick<PeerEntry, "lastOkAt">, now: number, windowMs: number = PEER_ONLINE_WINDOW_MS): boolean {
  return p.lastOkAt > 0 && now - p.lastOkAt <= windowMs
}

/** 列表/单条出参：剥 token、附 online */
export function peerPublic(p: PeerEntry, now: number): PeerPublic {
  return { id: p.id, name: p.name, host: p.host, port: p.port, addedAt: p.addedAt, lastOkAt: p.lastOkAt, online: peerIsOnline(p, now) }
}

/** 对方面板地址：简单化直接回根 URL（B 已配对 A 的浏览器时 localStorage 有 token 直接进） */
export function peerUrl(p: Pick<PeerEntry, "host" | "port">): string {
  return `http://${p.host}:${p.port}/`
}

/** 从对方 /api/health 响应提取机器名（只认 name 字段；现行健康端点不返回，属前瞻兼容） */
export function parseHealthName(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null
  const n = (payload as Record<string, unknown>)["name"]
  if (typeof n === "string" && n.trim()) return n.trim().slice(0, 64)
  return null
}

/** bonjour-service 的最小结构面（免引其类型包，运行时才是 require） */
interface MdnsServiceLike {
  stop(cb?: () => void): void
  on(event: string, cb: (...args: unknown[]) => void): void
}
interface MdnsBrowserLike {
  on(event: string, cb: (...args: unknown[]) => void): unknown
  start(): void
  stop(): void
  update(): void
}
/** 裸 mDNS 响应包（multicast-dns 的 response 事件参数，只取用到的字段） */
interface RawMdnsPacket {
  answers?: Array<{ name?: unknown; data?: unknown } | null>
  additionals?: Array<{ name?: unknown; data?: unknown } | null>
}
interface RawMdnsLike {
  on(event: string, cb: (packet: RawMdnsPacket, rinfo: unknown) => void): unknown
  removeListener(event: string, cb: (packet: RawMdnsPacket, rinfo: unknown) => void): unknown
}
interface BonjourLike {
  publish(opts: { name: string; type: string; port: number; txt: Record<string, string> }): MdnsServiceLike
  find(opts: { type: string }): MdnsBrowserLike
  destroy(): void
  /** bonjour-service 的 Bonjour 把 mdns-server 挂在 .server.mdns（raw 包监听用） */
  server?: { mdns?: RawMdnsLike }
  /** 服务注册表（同名探测冲突的静默死亡检测用） */
  registry?: { services?: unknown[] }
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
  /** 数据目录（serve.ts 注入 DATA_DIR；peers.json 落在这里。缺省 ~/.lyclaw/data） */
  dataDir?: string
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
  // 互发现（v18.9）：浏览器（与广播共用 Bonjour 实例，见 startDiscovery 注释）
  // + 发现缓存 + 老化清理定时器
  private browser: MdnsBrowserLike | null = null
  private discovered = new Map<string, DiscoveredEntry>()
  private discoveredStale = new Map<string, DiscoveredEntry>()
  private discoverySweep: ReturnType<typeof setInterval> | null = null
  private rawBound = false
  // proxy-pair 的每目标 IP 限速（与 pair 同一状态机、独立 Map，见 proxyPair 注释）
  private proxyAttempts = new Map<string, PairAttemptRec>()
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
      // loopback:true（v18.9 起从 false 改为 true）：IP_MULTICAST_LOOP 是**发送端**
      // socket 选项，false 会阻止本机任何 socket 收到自己发出去的组播包——同一台
      // 电脑上的多个巨天实例将互相不可见（实测确认）。改 true 后自己的公告也会
      // 回环，由 isSelfDiscovered 在发现侧排除自己；对其它机器看到的广播内容零影响。
      if (!this.bonjourInstance) this.bonjourInstance = new Bonjour({ loopback: true } as unknown as ConstructorParameters<typeof Bonjour>[0]) as unknown as BonjourLike
      this.mdnsService = this.publishService(this.mdnsName())
      this.startDiscovery()
      // bonjour-service 的同名探测冲突是「静默死亡」：service.stop() + console.log，
      // 不发 error 事件（本机多实例时必现）。延迟复查，被顶掉则改名重发。
      const svc = this.mdnsService
      const t = setTimeout(() => { try { this.republishIfConflicted(svc, 1); } catch {} }, MDNS_PUBLISH_CHECK_MS)
      try { (t as unknown as { unref?: () => void }).unref?.(); } catch {}
      return { started: true }
    } catch (e) {
      this.mdnsService = null
      return { started: false, error: errText(e) }
    }
  }

  private publishService(name: string): MdnsServiceLike {
    const svc = this.bonjourInstance!.publish({
      name,
      type: "jutian-agent",
      port: this.opts.port,
      txt: { name: this.hostname, ver: String(this.opts.version || "unknown"), proto: "http" },
    })
    svc.on("error", () => { try { if (this.mdnsService === svc) this.mdnsService = null; } catch {} })
    return svc
  }

  /**
   * 同名冲突静默死亡检测 + 改名重发（" (2)"、" (3)"……最多 5 次）。
   * 判据：probe 结束后服务不在 registry.services 里 = 探测期被同名实例顶掉。
   * 改名后各实例落到不同后缀，mDNS 层面恢复「一实例一名」，互发现不再互相打架。
   */
  private republishIfConflicted(svc: MdnsServiceLike, attempt: number): void {
    if (!this.mdnsWanted || attempt > 5 || this.mdnsService !== svc) return
    let alive = true
    try {
      const svcs = this.bonjourInstance?.registry?.services
      if (Array.isArray(svcs)) alive = svcs.indexOf(svc) >= 0
    } catch { alive = true } // 拿不到注册表就不折腾（保守：假定活着）
    if (alive) return
    try { svc.stop(() => {}); } catch {}
    this.mdnsService = null
    if (!this.bonjourInstance) return
    try {
      this.mdnsService = this.publishService(`${this.mdnsName()} (${attempt + 1})`)
      const again = this.mdnsService
      const t = setTimeout(() => { try { this.republishIfConflicted(again, attempt + 1); } catch {} }, MDNS_PUBLISH_CHECK_MS)
      try { (t as unknown as { unref?: () => void }).unref?.(); } catch {}
    } catch { /* 重发失败只降级 */ }
  }

  /** 面板可手动关闭广播（互发现随开关一起停） */
  stopMdns(): void {
    this.mdnsWanted = false
    this.stopDiscovery()
    try { if (this.mdnsService) this.mdnsService.stop(() => {}); } catch {}
    this.mdnsService = null
  }

  // ── mDNS 互发现（v18.9）──
  /** 本机端点信息（排除自己 / 拒绝自环用） */
  selfInfo(): SelfEndpoint {
    return { port: this.opts.port, hostname: this.hostname, lanIps: this.lanIps() }
  }

  /**
   * 与广播**共用同一 Bonjour 实例**挂浏览器（同一组播 socket，publish + find 是
   * bonjour-service 的标准用法，互不冲突）。实例 loopback:true（见 startMdns
   * 注释）——自己的公告会回环进浏览器，由 isSelfDiscovered 在
   * onDiscovered / discoverList 双重排除。失败只降级（发现不可用不影响广播）。
   */
  startDiscovery(): void {
    if (this.browser) return
    try {
      if (!this.bonjourInstance) this.bonjourInstance = new Bonjour({ loopback: true } as unknown as ConstructorParameters<typeof Bonjour>[0]) as unknown as BonjourLike
      this.browser = this.bonjourInstance.find({ type: "jutian-agent" })
      this.browser.on("up", (svc: unknown) => { try { this.onDiscovered(svc as DiscoveredServiceLike); } catch {} })
      this.browser.on("txt-update", (svc: unknown) => { try { this.onDiscovered(svc as DiscoveredServiceLike); } catch {} })
      this.browser.on("srv-update", (svc: unknown) => { try { this.onDiscovered(svc as DiscoveredServiceLike); } catch {} })
      this.browser.on("down", (svc: unknown) => { try { this.onDiscoveredGone(svc as DiscoveredServiceLike); } catch {} })
      this.browser.on("error", () => { /* 浏览器报错只降级，缓存交由老化清理收敛 */ })
      this.bindRawResponse()
      this.discoverySweep = setInterval(() => { try { this.sweepDiscovery(); } catch {} }, DISCOVERY_SWEEP_MS)
      try { (this.discoverySweep as unknown as { unref?: () => void }).unref?.(); } catch {}
    } catch {
      this.browser = null
    }
  }

  /** 停止发现并清空缓存（mDNS 关闭 / serve 退出时调用）；广播实例保留（面板可重新打开） */
  stopDiscovery(): void {
    try { if (this.discoverySweep) clearInterval(this.discoverySweep); } catch {}
    this.discoverySweep = null
    try { if (this.browser) this.browser.stop(); } catch {}
    this.browser = null
    this.unbindRawResponse()
    this.discovered.clear()
    this.discoveredStale.clear()
  }

  private onRawMdnsResponse = (packet: RawMdnsPacket): void => {
    try { this.touchFromRawPacket(packet); } catch {}
  }

  /**
   * 挂裸 mDNS 应答监听（bonjour.server.mdns）。浏览器只对「新增/变更」发事件，
   * 已知服务原样应答时什么都不发——没有这层监听，10 秒老化会把活机器也清掉
   * 且永远无法自动回来（浏览器去重会吞掉第二次 up）。
   */
  private bindRawResponse(): void {
    if (this.rawBound) return
    try {
      const raw = this.bonjourInstance?.server?.mdns
      if (raw) { raw.on("response", this.onRawMdnsResponse); this.rawBound = true }
    } catch { /* 拿不到 raw 通道就退化为纯事件+老化（列表可能偏保守） */ }
  }

  private unbindRawResponse(): void {
    try { if (this.rawBound) this.bonjourInstance?.server?.mdns?.removeListener?.("response", this.onRawMdnsResponse); } catch {}
    this.rawBound = false
  }

  /**
   * 裸应答包刷新活性：包里出现某实例 fqdn（PTR data / SRV、TXT 的记录名）
   * 即视为「刚应答过」——刷新 live 条目的 lastSeen；stale 条目则原样复活。
   */
  private touchFromRawPacket(packet: RawMdnsPacket): void {
    const records: Array<{ name?: unknown; data?: unknown }> = []
    for (const pool of [packet.answers, packet.additionals]) {
      if (Array.isArray(pool)) for (const rr of pool) { if (rr) records.push(rr) }
    }
    if (!records.length) return
    const seen = new Set<string>()
    for (const rr of records) {
      const n = rr.name != null ? String(rr.name).trim().replace(/\.$/, "").toLowerCase() : ""
      if (n) seen.add(n)
      // PTR 的 data 是实例 fqdn；SRV data.target 是主机名（不参与 fqdn 匹配）
      if (typeof rr.data === "string") {
        const d = rr.data.trim().replace(/\.$/, "").toLowerCase()
        if (d.indexOf("_jutian-agent._tcp") >= 0) seen.add(d)
      }
    }
    if (!seen.size) return
    const n = this.now()
    for (const [k, v] of this.discovered) {
      if (seen.has(v.fqdn)) v.lastSeen = n
    }
    for (const [k, v] of this.discoveredStale) {
      if (!seen.has(v.fqdn)) continue
      this.discoveredStale.delete(k)
      this.discovered.set(k, { ...v, lastSeen: n })
    }
  }

  private onDiscovered(svc: DiscoveredServiceLike): void {
    const port = Math.floor(Number(svc.port) || 0)
    if (!port || port < 1 || port > 65535) return
    const host = String(svc.host || "").trim().replace(/\.$/, "")
    if (!host) return
    if (isSelfDiscovered(svc, this.selfInfo())) return // 排除自己（host:port 等于自身不进缓存）
    const txt = svc.txt && typeof svc.txt === "object" ? svc.txt as Record<string, unknown> : {}
    const key = discoveryKey(host, port)
    const prev = this.discovered.get(key)
    const ips: string[] = prev ? prev.ips.slice() : []
    const pushIp = (a: unknown) => {
      const s = String(a == null ? "" : a).trim()
      if (s && ips.indexOf(s) < 0) ips.push(s)
      if (ips.length > 8) ips.length = 8
    }
    const ra = svc.referer && svc.referer.address ? svc.referer.address : ""
    if (ra) pushIp(ra)
    if (Array.isArray(svc.addresses)) for (const a of svc.addresses) pushIp(a)
    const fqdn = String(svc.fqdn || `${String(svc.name || "unknown")}._jutian-agent._tcp.local`).trim().replace(/\.$/, "").toLowerCase()
    // 同一实例换了 host:port（srv-update / 端口变化）：旧 key 迁移，不留双条目
    for (const [k, v] of this.discovered) {
      if (v.fqdn === fqdn && k !== key) {
        this.discovered.delete(k)
        this.discoveredStale.delete(k)
      }
    }
    this.discovered.set(key, {
      key,
      fqdn,
      name: String(txt.name != null ? txt.name : svc.name || host).slice(0, 100),
      host,
      port,
      ips,
      ver: String(txt.ver != null ? txt.ver : (prev && prev.ver) || "").slice(0, 32),
      lastSeen: this.now(),
    })
    this.discoveredStale.delete(key)
  }

  /** down（goodbye TTL=0）：即时删除。goodbye 包可能只带 PTR（无 SRV），按 fqdn 兜底匹配 */
  private onDiscoveredGone(svc: DiscoveredServiceLike): void {
    const keys = new Set<string>()
    const port = Math.floor(Number(svc.port) || 0)
    const host = String(svc.host || "").trim().replace(/\.$/, "")
    if (host && port) keys.add(discoveryKey(host, port))
    const fqdn = String(svc.fqdn || "").trim().replace(/\.$/, "").toLowerCase()
    if (fqdn) {
      for (const [k, v] of this.discovered) { if (v.fqdn === fqdn) keys.add(k) }
      for (const [k, v] of this.discoveredStale) { if (v.fqdn === fqdn) this.discoveredStale.delete(k) }
    }
    for (const k of keys) {
      this.discovered.delete(k)
      this.discoveredStale.delete(k)
    }
  }

  /**
   * 老化清理（每 DISCOVERY_SWEEP_MS）：先主动问一圈（谁活着？活着者 ~1s 内应答，
   * 裸应答包刷新 lastSeen），再把 10 秒没动静的条目移入 stale 复活缓存。
   */
  private sweepDiscovery(): void {
    const n = this.now()
    try { if (this.browser) this.browser.update(); } catch {}
    for (const [k, v] of this.discovered) {
      if (n - v.lastSeen > DISCOVERY_TTL_MS) {
        this.discovered.delete(k)
        this.discoveredStale.set(k, v)
        while (this.discoveredStale.size > DISCOVERY_STALE_MAX) {
          const first = this.discoveredStale.keys().next()
          if (first.done) break
          this.discoveredStale.delete(first.value)
        }
      }
    }
  }

  /** /api/devices/discover 出参（要 token）：排除自己，host 用可直连的 IPv4 优先 */
  discoverList(): Array<{ name: string; host: string; port: number; ver: string; lastSeen: number }> {
    const n = this.now()
    const self = this.selfInfo()
    const out: Array<{ name: string; host: string; port: number; ver: string; lastSeen: number }> = []
    for (const v of this.discovered.values()) {
      if (n - v.lastSeen > DISCOVERY_TTL_MS) continue // sweep 周期之间的老化兜底
      if (isSelfDiscovered({ host: v.host, port: v.port, addresses: v.ips }, self)) continue
      out.push({ name: v.name, host: pickPrimaryIp(v.ips) || v.host, port: v.port, ver: v.ver, lastSeen: v.lastSeen })
    }
    out.sort((a, b) => (a.name.localeCompare(b.name) || `${a.host}:${a.port}`.localeCompare(`${b.host}:${b.port}`)))
    return out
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

  // ── 互联清单 peers（v18.9）──
  /** peers.json 路径：DATA_DIR 下，与 remote.json 同目录同权限 */
  private peersPath(): string {
    const dir = this.opts.dataDir || path.join(os.homedir(), ".lyclaw", "data")
    return path.join(dir, PEERS_FILE)
  }

  /** 读盘（与 serve.ts loadJson 同款容错：文件缺失回空表，不抛）。
   *  v18.9.14：损坏文件不再静默回 []——先改名备份（peers.json.corrupt-时间戳）
   *  再回空表。此前坏文件被当空表，下一次 savePeers 就把「空表+新条目」写回去，
   *  旧互联记录（含 token）被真删且无从恢复；备份后至少可人工找回。 */
  private loadPeers(): PeerEntry[] {
    const p = this.peersPath()
    try {
      return peersSanitize(JSON.parse(fs.readFileSync(p, "utf-8")).items)
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        try { fs.renameSync(p, `${p}.corrupt-${Date.now()}`) } catch { /* 备份失败也继续，至少不抛 */ }
      }
      return []
    }
  }

  /** 写盘（与 serve.ts saveJson 同款：pretty JSON；token 明文，口径见 peers.json 文件头注释）。
   *  v18.9.14：原子写——先写 .tmp 再 rename。此前直接 writeFileSync 截断重写，
   *  写一半断电/磁盘满会留下半截 JSON（下次 loadPeers 判损坏丢全表）。
   *  进程内并发无需锁：load→save 是同步调用链，Node 单线程下天然串行；
   *  跨进程（双 serve 实例共享数据目录）低频且可凭配对码恢复，不引入文件锁。 */
  private savePeers(items: PeerEntry[]): void {
    try {
      const p = this.peersPath()
      fs.mkdirSync(path.dirname(p), { recursive: true })
      const tmp = `${p}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2), "utf-8")
      fs.renameSync(tmp, p)
    } catch { /* 落盘失败不影响内存态，下次操作重试 */ }
  }

  /** GET /api/devices/peers：token 字段绝不回传（peerPublic 已剥） */
  peersList(): PeerPublic[] {
    const n = this.now()
    return this.loadPeers().map((p) => peerPublic(p, n))
  }

  /** POST /api/devices/peers：校验非自身 + host:port 去重覆盖 + 上限，落盘 */
  peersAdd(raw: PeerInput): { ok: true; peer: PeerPublic; created: boolean } | { ok: false; status: number; error: string } {
    const s = sanitizePeerInput(raw)
    if (!s.ok) return { ok: false, status: 400, error: s.error }
    if (isSelfPeer(s.value.host, s.value.port, this.selfInfo())) {
      return { ok: false, status: 400, error: "不能添加本机作为互联设备" }
    }
    const n = this.now()
    const up = peersUpsert(this.loadPeers(), s.value, n)
    if (!up.ok) return { ok: false, status: 409, error: up.error }
    this.savePeers(up.items)
    return { ok: true, peer: peerPublic(up.entry, n), created: up.created }
  }

  /** DELETE /api/devices/peers/:id */
  peersDelete(id: string): { ok: boolean } {
    const r = peersRemove(this.loadPeers(), String(id || ""))
    if (!r.removed) return { ok: false }
    this.savePeers(r.items)
    return { ok: true }
  }

  /** GET /api/devices/peers/:id/url */
  peerUrlById(id: string): { ok: true; url: string } | { ok: false; error: string } {
    const p = this.loadPeers().find((x) => x.id === String(id || ""))
    if (!p) return { ok: false, error: "互联设备不存在" }
    return { ok: true, url: peerUrl(p) }
  }

  /**
   * POST /api/devices/peers/:id/check：后端向 http://host:port/api/health 发起
   * 2 秒超时探测。在线判据是「拿到任何 HTTP 应答（含 401/403）」——因为本服务
   * 的远程门卫对非本机请求的 /api/health 同样回 401（实测），能应答本身就证明
   * host:port 上有活着的巨天 agent serve。健康端点若返回 name 则更新之。
   */
  async peersCheck(id: string): Promise<{ online: boolean; name?: string; error?: string }> {
    const p = this.loadPeers().find((x) => x.id === String(id || ""))
    if (!p) return { online: false, error: "互联设备不存在" }
    const n = this.now()
    let r: { status: number; body: unknown }
    try {
      r = await httpRequestJson({ host: p.host, port: p.port, path: "/api/health", method: "GET", timeoutMs: PEER_PROBE_TIMEOUT_MS })
    } catch (e) {
      return { online: false, error: errText(e) }
    }
    const name = parseHealthName(r.body) || undefined
    const cur = this.loadPeers()
    const idx = cur.findIndex((x) => x.id === p.id)
    if (idx >= 0) {
      cur[idx] = { ...cur[idx], lastOkAt: n, name: name || cur[idx].name }
      this.savePeers(cur)
    }
    return name ? { online: true, name } : { online: true }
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
  async proxyPair(input: PeerInput & { code?: unknown; auto?: boolean }): Promise<{ ok: true; peer: PeerPublic } | { ok: false; status: number; error: string; retryAfterMs?: number }> {
    const host = normalizePeerHost(String(input.host == null ? "" : input.host))
    const port = Math.floor(Number(input.port))
    const code = String(input.code == null ? "" : input.code).trim()
    const name = String(input.name == null ? "" : input.name).trim().slice(0, 64)
    const auto = input.auto === true
    if (!host || !Number.isFinite(port) || port < 1 || port > 65535) return { ok: false, status: 400, error: "缺少 host 或端口不合法" }
    // v18.9.1 自动组网：auto=true 时免码（对端也开了自动组网才接受）
    if (!auto && !/^\d{6}$/.test(code)) return { ok: false, status: 400, error: "配对码格式不正确（应为 6 位数字）" }
    if (isSelfPeer(host, port, this.selfInfo())) return { ok: false, status: 400, error: "目标就是本机，无需接入" }
    const n = this.now()
    const lock = pairAttemptCheck(this.proxyAttempts.get(host), n)
    if (lock.locked) {
      return { ok: false, status: 429, error: `失败次数过多，已锁定，请 ${Math.ceil(lock.retryAfterMs / 1000)} 秒后再试`, retryAfterMs: lock.retryAfterMs }
    }
    let r: { status: number; body: unknown }
    try {
      r = await httpRequestJson({
        host, port,
        path: "/api/devices/pair",
        method: "POST",
        body: auto ? { auto: true, name: this.hostname } : { code, name: this.hostname }, // 对方配对历史里记下「是谁接入的」
        timeoutMs: PROXY_PAIR_TIMEOUT_MS,
      })
    } catch (e) {
      this.proxyAttempts.set(host, pairAttemptFail(this.proxyAttempts.get(host), n))
      return { ok: false, status: 502, error: `无法连接目标（${errText(e)}）` }
    }
    const body = r.body && typeof r.body === "object" ? r.body as Record<string, unknown> : {}
    const retryAfter = typeof body.retryAfterMs === "number" ? body.retryAfterMs : undefined
    if (r.status !== 200 || body.success !== true || !body.token) {
      // 429 = 对方自己已被锁（如实透传，不重复计数）；400 类业务失败本地计一次
      if (r.status === 429) {
        return { ok: false, status: 429, error: String(body.error || "对方配对通道已锁定"), ...(retryAfter != null ? { retryAfterMs: retryAfter } : {}) }
      }
      this.proxyAttempts.set(host, pairAttemptFail(this.proxyAttempts.get(host), n))
      return { ok: false, status: 400, error: String(body.error || `配对失败（HTTP ${r.status}）`) }
    }
    this.proxyAttempts.set(host, pairAttemptReset())
    const value = { name: name || String(body.name || host).slice(0, 64), host, port, token: String(body.token) }
    const up = peersUpsert(this.loadPeers(), value, n)
    if (!up.ok) return { ok: false, status: 409, error: up.error }
    this.savePeers(up.items)
    return { ok: true, peer: peerPublic(up.entry, n) }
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

/**
 * 极简 JSON HTTP 客户端（仅 http——peers 走局域网明文网段，与 WebUI 同信道）。
 * 网络错误/超时 reject；任何 HTTP 应答 resolve {status, body}（body 解析失败为 null）。
 * 响应体限 64 个 chunk，防异常目标把内存打爆。
 */
function httpRequestJson(opts: { host: string; port: number; path: string; method?: string; body?: unknown; timeoutMs: number }): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    let settled = false
    const ok = (v: { status: number; body: unknown }) => { if (!settled) { settled = true; resolve(v) } }
    const fail = (msg: string) => { if (!settled) { settled = true; reject(new Error(msg)) } }
    const payload = opts.body === undefined ? null : Buffer.from(JSON.stringify(opts.body), "utf-8")
    let req: http.ClientRequest
    try {
      req = http.request(
        {
          host: opts.host,
          port: opts.port,
          path: opts.path,
          method: opts.method || "GET",
          headers: payload
            ? { "Content-Type": "application/json", "Content-Length": String(payload.length) }
            : undefined,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on("data", (c: Buffer) => { if (chunks.length < 64) chunks.push(c) })
          res.on("end", () => {
            let parsed: unknown = null
            try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")); } catch { parsed = null }
            ok({ status: res.statusCode || 0, body: parsed })
          })
          res.on("error", () => fail("响应读取失败"))
        },
      )
    } catch (e) {
      fail(errText(e))
      return
    }
    req.setTimeout(Math.max(1, opts.timeoutMs), () => {
      try { req.destroy(); } catch {}
      fail("请求超时")
    })
    req.on("error", () => fail("连接失败"))
    if (payload) req.write(payload)
    req.end()
  })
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
