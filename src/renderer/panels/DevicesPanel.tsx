/**
 * 多设备互联中心（前端入口）
 *
 * 后端契约（已与 serve.ts/devicesHub.ts 实际实现核对，v18.8）：
 *   GET  /api/devices/info            免 token
 *        -> { port, lanIps: string[], mdns: { running, name },
 *             tunnel: { installed(null=未探测), running, url, error, startedAt },
 *             pairCode: { active, expiresIn(秒) } }
 *   POST /api/devices/pair-code       要 token -> { code, expiresAt(ISO 串), ttlMs, qr }
 *        局域网二维码 payload: http://<ip>:<port>/#/pair?host=<ip>&port=<port>&code=<code>
 *   POST /api/devices/pair            免 token  body { code } -> { success, token, name }（手机端用，见 app/PairGate.tsx）
 *   POST /api/devices/tunnel/start    要 token -> { success, url?, error?, hint?, installed? }
 *   POST /api/devices/tunnel/stop     要 token -> { success }
 *   GET  /api/devices/tunnel/status   免 token -> { installed(null=未探测), running, url, logTail(行数组), error, startedAt }
 *   GET  /api/devices/history         要 token -> { items: [{ time(ISO), ua, ip, deviceName }] }
 *   另有 POST /api/devices/mdns/toggle（面板按任务要求 mDNS 只展示，不接）
 *
 * 电脑对等互联（电脑 ↔ 电脑，全部走本机相对路径——绝不从页面直连对方机器，跨源会被对方门卫拒）：
 *   GET  /api/devices/discover            要 token -> { items: [{ name, host, port, ver, lastSeen }] }
 *                                         （同网其他巨天实例，已排除自己；失败静默，后端未就绪不打断面板）
 *   GET  /api/devices/peers               要 token -> { items: [{ id, name, host, port, addedAt, lastOkAt, online }] }
 *                                         （token 不回传）
 *   POST /api/devices/peers               要 token body { name, host, port, token } -> peers 单条（手工录入）
 *   POST /api/devices/peers/proxy-pair    要 token body { host, port, code, name? } -> 服务端向对方 pair 发起配对，
 *                                         成功返回 peers 单条形状（含 id）；失败 { success: false, error }
 *   POST /api/devices/peers/:id/check     要 token -> { online, name? }
 *   DELETE /api/devices/peers/:id         要 token
 *
 * 四个区块（上下排列，卡片风格对齐 MissionsPanel）：
 *   1. 本机服务：serve 端口 / 是否 Electron 内嵌 / 局域网 IP / mDNS 状态（只展示，广播由 serve 自动开）/
 *      局域网接入二维码（先取配对码再生成，过期自动刷新倒计时）+ 配对码大号展示
 *   2. 云隧道（Cloudflare）：cloudflared 安装检测（未装给各平台安装命令 + 「已安装好？点此刷新」）→
 *      启动/停止 → starting→ready → ready 后 trycloudflare URL + 该 URL 二维码 + logTail 折叠（最近 30 行）
 *   3. 已配对设备：history 列表（时间 / UA 摘要 / IP）+ 空态引导
 *   4. 电脑互联：本网发现（discover → 输对方 6 位配对码 proxy-pair 接入）/
 *      互联设备清单（打开对方工作台 · 测活 · 移除）/ 手工添加（高级，折叠）
 *
 * 轮询：info / tunnel/status / history / discover / peers 每 5s，document.hidden 时暂停
 * （对齐 MissionsPanel 写法）；discover / peers 失败一律静默，不污染其余区块状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { requestJson, post, del, storedUiToken, ApiError } from '../api'
import { relativeShort } from '../utils/datetime'

/* ─── 契约类型 ───────────────────────────────────────────── */

interface DevicesInfo {
  port: number
  lanIps: string[]
  mdns: { running: boolean; name: string }
  tunnel: { installed: boolean; running: boolean; url: string; error: string; startedAt: string }
  pairCode: { active: boolean; expiresIn: number }
}

interface TunnelStatus {
  installed: boolean | null
  running: boolean
  url: string
  /** 实测 serve.ts 回行数组；契约写作 string——两种都接 */
  logTail: string[] | string
  error: string
}

interface PairCodeResp { code: string; expiresAt: number | string; ttlMs?: number; qr?: string }
interface TunnelActionResp { success: boolean; error?: string; hint?: string; installed?: boolean }
interface HistoryItem { time: number | string; ua: string; ip: string; deviceName: string }
/** 后端可能回 { items } 包装或裸数组——两种都接 */
type HistoryResp = { items: HistoryItem[] } | HistoryItem[]

/* ─── 电脑互联契约 ─────────────────────────────────────────── */

interface DiscoverItem { name?: string; host: string; port: number; ver?: string; lastSeen?: number | string | null }
interface PeerItem {
  id: string
  name?: string
  host: string
  port: number
  addedAt?: number | string | null
  lastOkAt?: number | string | null
  online?: boolean
}
/** { items } 包装或裸数组都接（对齐 history 的宽容口径） */
type DiscoverResp = { items: DiscoverItem[] } | DiscoverItem[]
type PeersResp = { items: PeerItem[] } | PeerItem[]
/** proxy-pair / 手工添加的出参：成功是 peers 单条形状；失败 { success:false, error } */
type PeerActionResp = PeerItem & { success?: boolean; error?: string }
interface PeerCheckResp { online?: boolean; name?: string }

/** expiresAt 三种口径都接：ISO 字符串（serve.ts 实际返回）、毫秒、秒 */
function normExpiry(v: unknown): number {
  if (typeof v === 'string' && v !== '' && !/^\d+$/.test(v)) {
    const p = Date.parse(v)
    if (Number.isFinite(p)) return p
  }
  const n = Number(v) || 0
  return n > 0 && n < 1e12 ? n * 1000 : n
}

/**
 * 把底层 ApiError 翻成面板顶部横幅的用户文案。
 * 轮询每 5s 自动重试，所以网络类错误要说「正在重试」而不是让用户去查网络；
 * bad=false（琥珀）= 会自愈的瞬态，bad=true（红）= 需要用户行动。
 * 原始信息（kind/status/detail）放进 detail 供 title 排查。
 */
function friendlyErr(e: unknown): { zh: string; en: string; bad: boolean; detail: string } {
  const ae = e instanceof ApiError ? e : null
  const detail = String(ae?.detail || (e as Error)?.message || e || '')
  if (!ae) return { zh: detail || '请求失败', en: detail || 'Request failed', bad: true, detail }
  if (ae.status === 401) return { zh: '未授权：请从巨天agent 窗口打开本面板，或先完成设备配对', en: 'Unauthorized — open this panel from the 巨天agent window, or pair this device first', bad: true, detail }
  if (ae.status === 503) return { zh: '设备中心启动中，稍候自动重试…', en: 'Device hub starting — retrying…', bad: false, detail }
  if (ae.kind === 'network') return { zh: '与本机服务连接中断，正在自动重试…', en: 'Lost connection to the local service — retrying…', bad: false, detail }
  if (ae.kind === 'timeout') return { zh: '本机服务响应超时，正在自动重试…', en: 'Local service timed out — retrying…', bad: false, detail }
  return { zh: ae.message, en: ae.message, bad: true, detail }
}

/** 时间字段宽容归一：Date.parse 失败回 0（调用方以 0 判无效） */
function normTs(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
  if (typeof v === 'string' && v !== '') {
    const p = Date.parse(v)
    if (Number.isFinite(p)) return p
  }
  return 0
}

/** 未知形状 → 数组：裸数组直接用，{ items: [...] } 取 items，其余空数组兜底 */
function listOf<T>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[]
  const items = (raw as { items?: unknown } | null | undefined)?.items
  return Array.isArray(items) ? (items as T[]) : []
}

/** 发现项 / 手工录入目标是否同一台（host 不分大小写，port 数字比较） */
function sameTarget(a: { host: string; port: number }, b: { host: string; port: number }): boolean {
  return String(a.host || '').toLowerCase() === String(b.host || '').toLowerCase() && Number(a.port) === Number(b.port)
}

/** 打开对方工作台的 URL：IPv6 主机补方括号；始终 http 直达（对端未配对时走它的 PairGate） */
function peerUrl(host: string, port: number): string {
  const h = String(host || '')
  const hostPart = h.includes(':') ? `[${h}]` : h
  return `http://${hostPart}:${Number(port) || 80}/`
}

/** UA 摘要：系统 · 浏览器，一眼认出是哪台设备 */
function uaSummary(ua: string): string {
  const s = String(ua || '')
  const os = /iPhone/.test(s) ? 'iPhone'
    : /iPad/.test(s) ? 'iPad'
    : /Android/.test(s) ? 'Android'
    : /Macintosh/.test(s) ? 'Mac'
    : /Windows/.test(s) ? 'Windows'
    : /Linux/.test(s) ? 'Linux' : ''
  const br = /MicroMessenger/.test(s) ? 'WeChat'
    : /Edg\//.test(s) ? 'Edge'
    : /OPR\//.test(s) ? 'Opera'
    : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome'
    : /Safari\//.test(s) ? 'Safari' : ''
  const out = [os, br].filter(Boolean).join(' · ')
  return out || (s ? s.slice(0, 48) : '—')
}

/** 当前平台对应的 cloudflared 安装命令（navigator.platform 判断） */
function cloudflaredInstallCmd(): { label: string; lines: string[] } {
  const p = typeof navigator !== 'undefined' ? String(navigator.platform || '') : ''
  if (/Win/i.test(p)) {
    return {
      label: 'Windows (winget)',
      lines: ['winget install --id Cloudflare.cloudflared -e'],
    }
  }
  if (/Mac/i.test(p)) {
    return {
      label: 'macOS (Homebrew)',
      lines: ['brew install cloudflared'],
    }
  }
  return {
    label: 'Linux (deb)',
    lines: [
      'curl -fsSL -o /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb',
      'sudo dpkg -i /tmp/cloudflared.deb',
    ],
  }
}

/* ─── 小组件 ─────────────────────────────────────────────── */

function StatusDot({ color, pulse = false }: { color: string; pulse?: boolean }) {
  return (
    <span
      className={`inline-block w-2 h-2 rounded-full shrink-0 ${pulse ? 'animate-pulse' : ''}`}
      style={{ background: color }}
    />
  )
}

export default function DevicesPanel({ onClose }: { onClose: () => void }) {
  const { c } = useTheme()
  const { t } = useLanguage()

  /* ─── 状态 ─── */
  const [info, setInfo] = useState<DevicesInfo | null>(null)
  const [tunnel, setTunnel] = useState<TunnelStatus | null>(null)
  const [history, setHistory] = useState<HistoryItem[]>([])
  const [pairCode, setPairCode] = useState<{ code: string; expiresAt: number } | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [activeIp, setActiveIp] = useState('')
  const [lanQr, setLanQr] = useState('')
  const [tunnelQr, setTunnelQr] = useState('')
  const [tunnelBusy, setTunnelBusy] = useState<'' | 'start' | 'stop'>('')
  const [tunnelMsg, setTunnelMsg] = useState<{ text: string; hint?: string; bad: boolean } | null>(null)
  // 后端 installed 在首次探测前是 null；启动失败返回 installed:false 时立即按「未安装」展示
  const [startFailNoBin, setStartFailNoBin] = useState(false)
  const [logOpen, setLogOpen] = useState(false)
  const [copied, setCopied] = useState('')
  const [err, setErr] = useState<{ zh: string; en: string; bad: boolean; detail: string } | null>(null)
  const [loading, setLoading] = useState(true)

  // ── 电脑互联（第四区块）状态 ──
  const [discover, setDiscover] = useState<DiscoverItem[]>([])
  const [peers, setPeers] = useState<PeerItem[]>([])
  // 本网发现里展开配对表单的那一项（同时只展开一行）
  const [pairTarget, setPairTarget] = useState<DiscoverItem | null>(null)
  const [pairInput, setPairInput] = useState('')
  const [proxyBusy, setProxyBusy] = useState(false)
  const [manualOpen, setManualOpen] = useState(false)
  const [manual, setManual] = useState({ name: '', host: '', port: '', token: '' })
  const [manualBusy, setManualBusy] = useState(false)
  const [checkBusyId, setCheckBusyId] = useState('')
  const [removeBusyId, setRemoveBusyId] = useState('')
  // 两步确认移除：armed 的 id（4 秒不确认自动解除）
  const [removeArm, setRemoveArm] = useState('')
  // 测活失败过的 peer id → 红灯（lastOkAt 变新鲜后绿灯优先）
  const [checkFail, setCheckFail] = useState<Record<string, boolean>>({})
  // 电脑互联区块的行内提示（成功/失败），风格对齐 tunnelMsg
  const [peerMsg, setPeerMsg] = useState<{ text: string; bad: boolean } | null>(null)
  // 远程桌面：主机 VNC（5900）探测结果——probe 探测中 / open / closed
  const [vncStatus, setVncStatus] = useState<'probe' | 'open' | 'closed'>('probe')
  // v18.9.1 远程操控：VNC 一键配置 / 文件互传 / 自动组网开关
  const [vncSetupOpen, setVncSetupOpen] = useState(false)
  const [vncAdminPw, setVncAdminPw] = useState('')
  const [vncSetupBusy, setVncSetupBusy] = useState(false)
  const [vncSetupMsg, setVncSetupMsg] = useState<{ text: string; bad: boolean } | null>(null)
  const [sharedFiles, setSharedFiles] = useState<{ id: string; name: string; size: number; ts: number }[]>([])
  const [uploadBusy, setUploadBusy] = useState(false)
  const [fileMsg, setFileMsg] = useState<{ text: string; bad: boolean } | null>(null)
  const [autoPairOn, setAutoPairOn] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const inElectron = useMemo(() => /Electron\/\d+/.test(typeof navigator !== 'undefined' ? navigator.userAgent : ''), [])
  const installCmd = useMemo(() => cloudflaredInstallCmd(), [])

  // 只为在轮询回调里读最新 pairCode，避免把刷新函数拖进依赖环
  const pairCodeRef = useRef(pairCode)
  pairCodeRef.current = pairCode

  /* ─── 数据加载 ─── */

  // 刷新中标志：过期后倒计时每秒 tick，没有它会每秒重发一个 pair-code POST
  const pairRefreshingRef = useRef(false)
  // 配对码错误走独立 state：此前混进全局 err，5s 轮询 info 成功即被 setErr(null)
  // 清掉——用户看到的是永久「获取配对码…」而无任何提示（实测 401 场景复现）。
  const [codeErr, setCodeErr] = useState<{ zh: string; en: string; detail: string } | null>(null)
  // info.pairCode.active 连续 false 的轮数——首屏快照竞态过滤（见 load 内注释）
  const [activeFalseStreak, setActiveFalseStreak] = useState(0)
  const refreshPairCode = useCallback(async () => {
    if (pairRefreshingRef.current) return
    pairRefreshingRef.current = true
    try {
      const d = await post<PairCodeResp>('/api/devices/pair-code', {}, { timeoutMs: 10000 })
      if (d?.code) {
        setPairCode({
          code: String(d.code),
          expiresAt: normExpiry(d.expiresAt) || Date.now() + 5 * 60 * 1000,
        })
        setCodeErr(null)
      }
    } catch (e) {
      const fe = friendlyErr(e)
      setCodeErr({ zh: fe.zh, en: fe.en, detail: fe.detail })
    } finally {
      pairRefreshingRef.current = false
    }
  }, [])

  const load = useCallback(async () => {
    const [infoR, tunnelR, histR, discR, peersR, vncR, filesR, apR] = await Promise.allSettled([
      requestJson<DevicesInfo>('/api/devices/info', { timeoutMs: 8000 }),
      requestJson<TunnelStatus>('/api/devices/tunnel/status', { timeoutMs: 8000 }),
      requestJson<HistoryResp>('/api/devices/history', { timeoutMs: 8000 }),
      requestJson<DiscoverResp>('/api/devices/discover', { timeoutMs: 8000 }),
      requestJson<PeersResp>('/api/devices/peers', { timeoutMs: 8000 }),
      requestJson<{ open: boolean }>('/api/devices/vnc/status', { timeoutMs: 8000 }),
      requestJson<{ items: { id: string; name: string; size: number; ts: number }[] }>('/api/devices/files', { timeoutMs: 8000 }),
      requestJson<{ enabled: boolean }>('/api/devices/autopair', { timeoutMs: 8000 }),
    ])
    if (infoR.status === 'fulfilled') {
      setInfo(infoR.value)
      setErr(null)
      // 「配对码未激活」黄提示需要连续两轮确认：首屏时 info 快照可能比
      // pair-code 响应旧（码还没生成 → active=false），单轮就报会误警（实测）。
      if (infoR.value?.pairCode?.active === false) setActiveFalseStreak((s) => s + 1)
      else setActiveFalseStreak(0)
    } else if (infoR.reason) {
      setErr(friendlyErr(infoR.reason))
    }
    if (tunnelR.status === 'fulfilled') setTunnel(tunnelR.value)
    if (histR.status === 'fulfilled') {
      const raw = histR.value
      const items: HistoryItem[] = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : []
      setHistory([...items].sort((a, b) => {
        const ta = typeof a.time === 'number' ? a.time : Date.parse(String(a.time)) || 0
        const tb = typeof b.time === 'number' ? b.time : Date.parse(String(b.time)) || 0
        return tb - ta
      }))
    }
    // 电脑互联：失败一律静默（后端 devicesHub 未就绪时保持现状，不打断其余区块）
    if (discR.status === 'fulfilled') setDiscover(listOf<DiscoverItem>(discR.value))
    if (peersR.status === 'fulfilled') setPeers(listOf<PeerItem>(peersR.value))
    // 远程桌面：VNC 探测同样静默容错
    if (vncR.status === 'fulfilled') setVncStatus(vncR.value?.open ? 'open' : 'closed')
    if (filesR.status === 'fulfilled') setSharedFiles(Array.isArray(filesR.value?.items) ? filesR.value.items : [])
    if (apR.status === 'fulfilled') setAutoPairOn(apR.value?.enabled === true)
    setLoading(false)
  }, [])

  // 轮询：每 5s；后台标签页暂停（对齐 MissionsPanel 写法）。history 一并随周期刷新，
  // 手机刚配对完列表不用等下次手动刷新。
  useEffect(() => {
    load()
    const iv = setInterval(() => { if (!document.hidden) load() }, 5000)
    return () => clearInterval(iv)
  }, [load])

  // 首次进面板取一个配对码（二维码 payload 需要它）
  useEffect(() => { refreshPairCode() }, [refreshPairCode])

  // 1s 倒计时：驱动「Xs 后刷新」展示，到点自动换新码
  useEffect(() => {
    const iv = setInterval(() => {
      const t0 = Date.now()
      setNow(t0)
      const pc = pairCodeRef.current
      if (pc && t0 >= pc.expiresAt) refreshPairCode()
    }, 1000)
    return () => clearInterval(iv)
  }, [refreshPairCode])

  /* ─── 二维码 payload ─── */

  const lanIps = useMemo(() => (Array.isArray(info?.lanIps) ? info!.lanIps : []), [info])
  const ip = activeIp && lanIps.includes(activeIp) ? activeIp : (lanIps[0] || '')

  // 局域网 payload：http://<ip>:<port>/#/pair?host=<ip>&port=<port>&code=<code>
  const lanPayload = useMemo(() => {
    if (!info || !ip || !pairCode?.code) return ''
    return `http://${ip}:${info.port}/#/pair?host=${encodeURIComponent(ip)}&port=${info.port}&code=${encodeURIComponent(pairCode.code)}`
  }, [info, ip, pairCode?.code])

  // 隧道 payload：同一个配对码，host 换成 trycloudflare 域名
  const tunnelPayload = useMemo(() => {
    const u = tunnel?.url || info?.tunnel?.url || ''
    if (!u || !pairCode?.code) return ''
    try {
      const parsed = new URL(u)
      const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
      return `${parsed.origin}/#/pair?host=${encodeURIComponent(parsed.hostname)}&port=${port}&code=${encodeURIComponent(pairCode.code)}`
    } catch { return '' }
  }, [tunnel?.url, info?.tunnel?.url, pairCode?.code])

  // payload 变了才重新生成二维码（动态 import，对齐 RemoteAccess 的用法）
  useEffect(() => {
    let alive = true
    if (!lanPayload) { setLanQr(''); return () => { alive = false } }
    import('qrcode')
      .then((QR) => QR.toDataURL(lanPayload, { width: 220, margin: 1, color: { dark: '#0a0a0b', light: '#ffffff' } }))
      .then((url) => { if (alive) setLanQr(url) })
      .catch(() => { if (alive) setLanQr('') })
    return () => { alive = false }
  }, [lanPayload])

  useEffect(() => {
    let alive = true
    if (!tunnelPayload) { setTunnelQr(''); return () => { alive = false } }
    import('qrcode')
      .then((QR) => QR.toDataURL(tunnelPayload, { width: 220, margin: 1, color: { dark: '#0a0a0b', light: '#ffffff' } }))
      .then((url) => { if (alive) setTunnelQr(url) })
      .catch(() => { if (alive) setTunnelQr('') })
    return () => { alive = false }
  }, [tunnelPayload])

  /* ─── 隧道操作 ─── */

  const tunnelAct = async (action: 'start' | 'stop') => {
    setTunnelBusy(action)
    setTunnelMsg(null)
    try {
      const d = await post<TunnelActionResp>(`/api/devices/tunnel/${action}`, {}, { timeoutMs: 60000 })
      if (d?.success) {
        if (action === 'start') setTunnelMsg({ text: t('启动指令已发出，正在等待隧道就绪…', 'Start requested, waiting for the tunnel…'), bad: false })
      } else {
        if (d?.installed === false) setStartFailNoBin(true)
        setTunnelMsg({ text: d?.error || t('操作失败', 'Operation failed'), hint: d?.hint, bad: true })
      }
    } catch (e) {
      setTunnelMsg({ text: String((e as Error)?.message || e), bad: true })
    } finally {
      setTunnelBusy('')
      load()
    }
  }

  /* ─── 电脑互联操作 ─── */

  // 展开某台发现设备的配对码表单（再点同一台收起；换目标清空输入）
  const togglePairTarget = (it: DiscoverItem) => {
    setPeerMsg(null)
    setPairTarget((cur) => (cur && sameTarget(cur, it) ? null : it))
    setPairInput('')
  }

  // 代配对：本机 serve 向对方机器发起 pair（页面绝不直连对方，跨源会被对方门卫拒）
  const proxyPair = async () => {
    const target = pairTarget
    if (!target || proxyBusy) return
    setProxyBusy(true)
    setPeerMsg(null)
    try {
      const body: Record<string, unknown> = { host: target.host, port: target.port, code: pairInput.trim() }
      if (target.name) body.name = target.name
      const d = await post<PeerActionResp>('/api/devices/peers/proxy-pair', body, { timeoutMs: 30000 })
      if (d && d.success === false) {
        setPeerMsg({ text: d.error || t('配对失败：请核对方面板上的配对码后重试', 'Pairing failed — double-check the code on the other computer and retry'), bad: true })
      } else {
        const who = d?.name || target.name || `${target.host}:${target.port}`
        setPairTarget(null)
        setPairInput('')
        setPeerMsg({ text: t(`已接入 ${who}，已加入下方互联清单`, `Paired with ${who} — added to the list below`), bad: false })
        load()
      }
    } catch (e) {
      setPeerMsg({ text: String((e as Error)?.message || e), bad: true })
    } finally {
      setProxyBusy(false)
    }
  }

  // 手工添加（高级）：已拿到对方 token 但没走 proxy-pair 的场景
  const manualOk = manual.host.trim() !== '' && manual.port.trim() !== '' && manual.token.trim() !== ''
  const addManual = async () => {
    if (!manualOk || manualBusy) return
    setManualBusy(true)
    setPeerMsg(null)
    try {
      const d = await post<PeerActionResp>('/api/devices/peers', {
        name: manual.name.trim(),
        host: manual.host.trim(),
        port: Number(manual.port),
        token: manual.token.trim(),
      }, { timeoutMs: 15000 })
      if (d && d.success === false) {
        setPeerMsg({ text: d.error || t('添加失败', 'Failed to add'), bad: true })
      } else {
        setManual({ name: '', host: '', port: '', token: '' })
        setManualOpen(false)
        setPeerMsg({ text: t('已添加互联电脑', 'Peer computer added'), bad: false })
        load()
      }
    } catch (e) {
      setPeerMsg({ text: String((e as Error)?.message || e), bad: true })
    } finally {
      setManualBusy(false)
    }
  }

  // 测活：结果只反映到状态灯（红/绿），不弹提示
  const checkPeer = async (p: PeerItem) => {
    if (!p.id || checkBusyId) return
    setCheckBusyId(p.id)
    try {
      const d = await post<PeerCheckResp>(`/api/devices/peers/${encodeURIComponent(p.id)}/check`, {}, { timeoutMs: 15000 })
      if (d?.online === true) {
        setCheckFail((m) => {
          if (!m[p.id]) return m
          const n = { ...m }
          delete n[p.id]
          return n
        })
        // 本地立即亮灯（把 lastOkAt 抬到现在），下轮轮询会再以服务端为准校正
        setPeers((list) => list.map((x) => (x.id === p.id ? { ...x, lastOkAt: new Date().toISOString(), online: true } : x)))
      } else {
        setCheckFail((m) => (m[p.id] ? m : { ...m, [p.id]: true }))
      }
    } catch {
      setCheckFail((m) => (m[p.id] ? m : { ...m, [p.id]: true }))
    } finally {
      setCheckBusyId('')
    }
  }

  // 两步确认移除：第一次点武装，4 秒内再点才真正 DELETE
  const armRemove = (id: string) => {
    setPeerMsg(null)
    setRemoveArm(id)
    setTimeout(() => setRemoveArm((cur) => (cur === id ? '' : cur)), 4000)
  }
  const removePeer = async (p: PeerItem) => {
    if (!p.id || removeBusyId) return
    setRemoveBusyId(p.id)
    setPeerMsg(null)
    try {
      await del(`/api/devices/peers/${encodeURIComponent(p.id)}`)
      setPeers((list) => list.filter((x) => x.id !== p.id))
      setCheckFail((m) => {
        if (!m[p.id]) return m
        const n = { ...m }
        delete n[p.id]
        return n
      })
      setRemoveArm('')
      const who = p.name || `${p.host}:${p.port}`
      setPeerMsg({ text: t(`已移除 ${who}`, `Removed ${who}`), bad: false })
    } catch (e) {
      setPeerMsg({ text: String((e as Error)?.message || e), bad: true })
    } finally {
      setRemoveBusyId('')
    }
  }

  /** 状态灯口径：绿 = lastOkAt 5 分钟内（或后端明确 online）；红 = 测活失败且无近期 OK；灰 = 未知 */
  const peerDot = (p: PeerItem): { color: string; label: string } => {
    const ts = normTs(p.lastOkAt)
    const fresh = ts > 0 && now - ts < 5 * 60 * 1000
    if (fresh) return { color: '#22c55e', label: t('在线', 'Online') }
    if (checkFail[p.id]) return { color: c.toolErr, label: t('测活失败', 'Check failed') }
    if (p.online === true) return { color: '#22c55e', label: t('在线', 'Online') }
    return { color: c.textMuted, label: t('未知', 'Unknown') }
  }

  /* ─── 派生状态 ─── */

  const tInstalled = tunnel?.installed ?? info?.tunnel?.installed ?? null
  const tRunning = tunnel?.running ?? info?.tunnel?.running ?? false
  const tUrl = tunnel?.url || info?.tunnel?.url || ''
  const tError = tunnel?.error || info?.tunnel?.error || ''
  const starting = tunnelBusy === 'start'
  const codeLeft = pairCode ? Math.max(0, Math.round((pairCode.expiresAt - now) / 1000)) : 0
  const codeLeftText = `${String(Math.floor(codeLeft / 60)).padStart(2, '0')}:${String(codeLeft % 60).padStart(2, '0')}`
  const logLines = useMemo(() => {
    const lt = tunnel?.logTail
    const raw = Array.isArray(lt) ? lt.join('\n') : String(lt || '')
    return raw.split('\n').filter((l) => l.trim() !== '').slice(-30)
  }, [tunnel?.logTail])

  // 本网发现：滤掉已进互联清单的（host:port 相同 → 「移入下方清单」）与重复广播项
  const shownDiscover = useMemo(() => {
    const peerKeys = new Set(peers.map((p) => `${String(p.host || '').toLowerCase()}:${Number(p.port)}`))
    const seen = new Set<string>()
    const out: DiscoverItem[] = []
    for (const it of discover) {
      if (!it || !it.host) continue
      const key = `${String(it.host).toLowerCase()}:${Number(it.port)}`
      if (peerKeys.has(key) || seen.has(key)) continue
      seen.add(key)
      out.push(it)
    }
    return out
  }, [discover, peers])
  const onlineCount = peers.filter((p) => peerDot(p).color === '#22c55e').length

  const copy = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(id)
      setTimeout(() => setCopied((cur) => (cur === id ? '' : cur)), 1500)
    } catch { /* 剪贴板不可用就静默 */ }
  }

  const secBtn = (label: string, onClick: () => void, opts: { danger?: boolean; disabled?: boolean; title?: string } = {}) => (
    <button
      onClick={onClick}
      disabled={!!opts.disabled}
      title={opts.title}
      className="px-2.5 py-1 rounded-lg text-[11px] transition-opacity disabled:opacity-40 shrink-0"
      style={opts.danger
        ? { color: c.toolErr, background: `${c.toolErr}15` }
        : { color: c.textSecondary, border: `1px solid ${c.borderLight}` }}>
      {label}
    </button>
  )

  // 电脑互联的主操作按钮（接入 / 添加），同尺寸、accent 底色
  const accentBtn = (label: string, onClick: () => void, opts: { disabled?: boolean; title?: string } = {}) => (
    <button
      onClick={onClick}
      disabled={!!opts.disabled}
      title={opts.title}
      className="px-2.5 py-1 rounded-lg text-[11px] transition-opacity disabled:opacity-40 shrink-0"
      style={{ background: c.accent, color: c.accentText }}>
      {label}
    </button>
  )

  const qrBox = (dataUrl: string) => (
    <div className="shrink-0 p-2 rounded-xl inline-block self-start" style={{ background: '#ffffff', border: `1px solid ${c.border}` }}>
      {dataUrl
        ? <img src={dataUrl} alt={t('配对二维码', 'Pairing QR')} width={132} height={132} style={{ display: 'block' }} />
        : <div style={{ width: 132, height: 132, display: 'grid', placeItems: 'center', color: c.textMuted, fontSize: 11 }}>…</div>}
    </div>
  )

  const copyRow = (text: string, id: string) => (
    <div
      className="flex items-center gap-2 px-2.5 py-2 rounded-lg font-mono text-[11px] cursor-pointer min-w-0"
      style={{ background: c.bgInput, color: c.textSecondary }}
      onClick={() => copy(text, id)}
      title={t('点击复制', 'Click to copy')}>
      <span className="truncate flex-1">{text}</span>
      <span className="shrink-0" style={{ color: copied === id ? c.accent : c.textTertiary }}>{copied === id ? '✓' : t('复制', 'Copy')}</span>
    </div>
  )

  /* ─── 渲染 ─── */

  return (
    <div className="h-full flex flex-col min-h-0">
      {/* 头部 */}
      <div className="px-5 py-3 border-b flex items-center gap-2 flex-wrap shrink-0" style={{ borderColor: c.borderLight }}>
        <span className="text-[14px] font-bold" style={{ color: c.textHead }}>{t('多设备互联', 'Devices')}</span>
        <span className="text-[10.5px]" style={{ color: c.textTertiary }}>
          {t('手机扫码配对 → 全功能 WebUI 即在手 · 局域网 / 云隧道两种通道', 'Scan to pair — full WebUI on your phone · LAN or cloud tunnel')}
        </span>
        <span className="flex-1" />
        {info && (
          <span className="text-[10.5px] font-mono" style={{ color: c.textTertiary }}>
            {t(`serve :${info.port}`, `serve :${info.port}`)}
          </span>
        )}
        <button onClick={onClose} className="px-2.5 py-1 rounded-lg text-[11.5px] shrink-0" style={{ color: c.textTertiary }}>
          {t('关闭', 'Close')}
        </button>
      </div>

      <div className="flex-1 overflow-y-auto scrollbar-thin p-5 space-y-3">
        {err && (
          <div
            className="px-3 py-2 rounded-lg text-[11px]"
            title={err.detail}
            style={err.bad
              ? { color: c.toolErr, background: `${c.toolErr}10`, border: `1px solid ${c.toolErr}33` }
              : { color: '#b45309', background: '#f59e0b15', border: '1px solid #f59e0b44' }}>
            {t(err.zh, err.en)}
          </div>
        )}

        {/* ── 区块一：本机服务 ── */}
        <div className="rounded-xl px-4 py-3 space-y-3" style={{ border: `1px solid ${c.border}`, background: c.bgInput }}>
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold" style={{ color: c.textHead }}>{t('本机服务', 'Local service')}</span>
            <span className="flex-1" />
            {info && (
              <span className="flex items-center gap-1.5 text-[10.5px]" style={{ color: c.textTertiary }}>
                <StatusDot color="#22c55e" />
                {t(`serve 运行中 · 端口 ${info.port}`, `serve running · port ${info.port}`)}
              </span>
            )}
          </div>

          {loading && !info ? (
            <div className="text-[11.5px] py-4" style={{ color: c.textTertiary }}>{t('读取中…', 'Loading…')}</div>
          ) : !info ? (
            <div className="text-[11.5px] py-2" style={{ color: c.textTertiary }}>
              {t('暂未拿到设备信息（后端 devicesHub 未就绪或请求失败）', 'Device info unavailable (devicesHub backend missing or failing)')}
            </div>
          ) : (
            <div className="flex items-start gap-4 flex-wrap">
              {/* 左列：状态清单 */}
              <div className="flex-1 min-w-[220px] space-y-2">
                <div className="flex items-center gap-2 text-[11.5px]" style={{ color: c.textSecondary }}>
                  <span className="shrink-0" style={{ color: c.textTertiary, width: 88 }}>{t('运行环境', 'Runtime')}</span>
                  <span>{inElectron ? t('Electron 内嵌窗口', 'Embedded in Electron') : t('独立浏览器 / 外部访问', 'Standalone browser / external')}</span>
                </div>

                <div className="flex items-start gap-2 text-[11.5px]">
                  <span className="shrink-0" style={{ color: c.textTertiary, width: 88 }}>{t('局域网 IP', 'LAN IPs')}</span>
                  <div className="flex flex-wrap gap-1">
                    {lanIps.length === 0
                      ? <span style={{ color: c.textMuted }}>{t('未检测到局域网地址', 'No LAN address detected')}</span>
                      : lanIps.map((x) => (
                        <button
                          key={x}
                          onClick={() => setActiveIp(x)}
                          title={t('点击切换二维码使用的地址', 'Switch the IP used by the QR code')}
                          className="px-2 py-0.5 rounded-md font-mono text-[10.5px]"
                          style={x === ip
                            ? { background: c.accent, color: c.accentText }
                            : { background: c.surfaceHover, color: c.textSecondary }}>
                          {x}
                        </button>
                      ))}
                  </div>
                </div>

                {/* mDNS：状态开关只展示——广播由 serve 自动开启，这里不提供手动开关。
                    状态词/主机名不可收缩（否则「已开启」被压成两行、主机名中途断词），
                    由尾部说明文字承担收缩（truncate）。 */}
                <div className="flex items-center gap-2 text-[11.5px] min-w-0">
                  <span className="shrink-0" style={{ color: c.textTertiary, width: 88 }}>{t('mDNS 广播', 'mDNS')}</span>
                  <span
                    aria-readonly
                    className="relative inline-flex items-center h-4 w-8 rounded-full align-middle shrink-0"
                    style={{ background: info.mdns?.running ? '#22c55e' : c.border, opacity: 0.85 }}>
                    <span
                      className="absolute w-3 h-3 rounded-full bg-white transition-all"
                      style={{ left: info.mdns?.running ? 18 : 2, top: 2 }} />
                  </span>
                  <span className="shrink-0 whitespace-nowrap" style={{ color: c.textSecondary }}>
                    {info.mdns?.running ? t('已开启', 'On') : t('未开启', 'Off')}
                  </span>
                  {info.mdns?.name && <span className="font-mono text-[10.5px] shrink-0 whitespace-nowrap" style={{ color: c.textTertiary }} title={info.mdns.name}>{info.mdns.name}</span>}
                  <span className="text-[10px] min-w-0 truncate" style={{ color: c.textMuted }} title={t('广播由 serve 自动开启，此处仅展示', 'Broadcast is managed by serve automatically')}>{t('广播由 serve 自动开启，此处仅展示', 'Broadcast is managed by serve automatically')}</span>
                </div>
              </div>

              {/* 右列：局域网接入二维码 + 配对码 */}
              <div className="flex items-start gap-3 flex-wrap">
                {qrBox(lanQr)}
                <div className="space-y-1.5 min-w-[150px]">
                  <div className="text-[10.5px]" style={{ color: c.textTertiary }}>
                    {t('手机扫码（含配对码）', 'Scan on your phone (code included)')}
                  </div>
                  <div className="text-[26px] leading-none font-mono font-semibold tracking-[0.18em]" style={{ color: c.textHead }}>
                    {pairCode?.code || '······'}
                  </div>
                  <div className="flex items-center gap-1.5 text-[10.5px]" style={{ color: c.textTertiary }}>
                    {/* 归零瞬间不显示「00:00 后过期」——新码还在路上，直接说「刷新中」。
                        拿不到码（如未配对 401）显示行内错误，不再无提示地永久转圈。 */}
                    <span>{pairCode
                      ? (codeLeft > 0
                        ? t(`${codeLeftText} 后过期，自动刷新`, `expires in ${codeLeftText}, auto-renews`)
                        : t('已过期，正在刷新…', 'Expired — renewing…'))
                      : codeErr
                        ? <span style={{ color: c.toolErr }} title={codeErr.detail}>{t(codeErr.zh, codeErr.en)}</span>
                        : t('获取配对码…', 'Fetching code…')}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {pairCode && secBtn(t('复制配对码', 'Copy code'), () => copy(pairCode.code, 'code'))}
                    {secBtn(t('刷新', 'Renew'), () => refreshPairCode(), { title: t('立即换一个新配对码', 'Issue a fresh code now') })}
                  </div>
                  {info.pairCode && info.pairCode.active === false && activeFalseStreak >= 2 && pairCode && (
                    <div className="text-[10px]" style={{ color: '#f59e0b' }}>
                      {t('服务端报告配对码未激活，建议点「刷新」重取', 'Server reports the code inactive — renew recommended')}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ── 区块二：云隧道（Cloudflare） ── */}
        <div className="rounded-xl px-4 py-3 space-y-3" style={{ border: `1px solid ${c.border}`, background: c.bgInput }}>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[12px] font-semibold" style={{ color: c.textHead }}>{t('云隧道（Cloudflare）', 'Cloud tunnel (Cloudflare)')}</span>
            <span className="flex-1" />
            <span className="flex items-center gap-1.5 text-[10.5px]" style={{ color: c.textTertiary }}>
              <StatusDot
                color={starting ? '#f59e0b' : tError ? c.toolErr : tRunning && tUrl ? '#22c55e' : c.textMuted}
                pulse={starting} />
              {starting
                ? t('启动中…（首次拉起可能要十几秒）', 'Starting… (first boot can take a while)')
                : tError
                  ? t('异常', 'Error')
                  : tRunning && tUrl
                    ? t('已就绪', 'Ready')
                    : t('未启动', 'Stopped')}
            </span>
          </div>

          {/* 未安装：各平台安装命令（installed 为 null 表示后端尚未探测，先按已装给操作入口） */}
          {tInstalled === false || startFailNoBin ? (
            <div className="space-y-2">
              <div className="text-[11px] leading-relaxed" style={{ color: c.textTertiary }}>
                {t('未检测到 cloudflared。装好后局域网外（流量/外网）的手机也能接入。当前平台命令：', 'cloudflared not found. Install it to reach this machine from outside the LAN. Command for this platform:')}
              </div>
              <div className="rounded-lg px-3 py-2 font-mono text-[11px] leading-relaxed overflow-x-auto" style={{ background: c.surfaceCard, border: `1px solid ${c.borderLight}`, color: c.textSecondary }}>
                <div className="text-[10px] mb-1" style={{ color: c.textMuted }}>{installCmd.label}</div>
                {installCmd.lines.map((l) => <div key={l} className="whitespace-pre">{l}</div>)}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                {secBtn(t('复制命令', 'Copy command'), () => copy(installCmd.lines.join('\n'), 'cmd'))}
                {secBtn(t('已安装好？点此刷新', 'Installed? Refresh'), () => load(), { title: t('重新检测 cloudflared 是否可用', 'Re-check cloudflared availability') })}
              </div>
            </div>
          ) : (
            <>
              {/* 已装：启动/停止 */}
              <div className="flex items-center gap-2 flex-wrap">
                {secBtn(
                  starting ? t('启动中…', 'Starting…') : t('启动隧道', 'Start tunnel'),
                  () => tunnelAct('start'),
                  { disabled: starting || tunnelBusy !== '' || tRunning },
                )}
                {secBtn(
                  tunnelBusy === 'stop' ? t('停止中…', 'Stopping…') : t('停止隧道', 'Stop tunnel'),
                  () => tunnelAct('stop'),
                  { danger: true, disabled: tunnelBusy !== '' || (!tRunning && !starting) },
                )}
                <span className="text-[10px]" style={{ color: c.textMuted }}>
                  {tInstalled === true
                    ? t('cloudflared 已安装，隧道由 trycloudflare 临时通道承载', 'cloudflared installed; uses a temporary trycloudflare channel')
                    : t('隧道由 trycloudflare 临时通道承载；安装状态以后端探测为准', 'Uses a temporary trycloudflare channel; install state depends on backend probe')}
                </span>
              </div>

              {tunnelMsg && (
                <div
                  className="px-3 py-2 rounded-lg text-[11px]"
                  style={tunnelMsg.bad
                    ? { color: c.toolErr, background: `${c.toolErr}10`, border: `1px solid ${c.toolErr}33` }
                    : { color: c.textSecondary, background: c.surfaceCard, border: `1px solid ${c.borderLight}` }}>
                  {tunnelMsg.text}
                  {tunnelMsg.hint && <div className="mt-1 text-[10.5px]" style={{ color: c.textTertiary }}>{tunnelMsg.hint}</div>}
                </div>
              )}

              {tError && (
                <div className="px-3 py-2 rounded-lg text-[11px]" style={{ color: c.toolErr, background: `${c.toolErr}10`, border: `1px solid ${c.toolErr}33` }}>
                  {tError}
                </div>
              )}

              {/* ready：URL + 二维码 */}
              {tRunning && tUrl && (
                <div className="flex items-start gap-4 flex-wrap">
                  <div className="flex-1 min-w-[220px] space-y-2">
                    {copyRow(tUrl, 'tunnel')}
                    <div className="text-[10px] leading-relaxed" style={{ color: c.textMuted }}>
                      {t('外网手机扫右侧二维码即可接入（同样需要输入配对码）；临时域名每次启动会变。', 'Scan the QR to reach this machine from anywhere — the pair code is still required. The temporary domain changes on each start.')}
                    </div>
                  </div>
                  {qrBox(tunnelQr)}
                </div>
              )}

              {/* logTail：折叠展示，等宽字体，最近 30 行 */}
              {logLines.length > 0 && (
                <div className="rounded-lg" style={{ border: `1px solid ${c.borderLight}`, background: c.surfaceCard }}>
                  <button
                    onClick={() => setLogOpen((v) => !v)}
                    className="w-full px-3 py-2 flex items-center gap-1.5 text-[11px]"
                    style={{ color: c.textTertiary }}>
                    <svg className={`w-3 h-3 transition-transform ${logOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                    </svg>
                    {t(`隧道日志（最近 ${logLines.length} 行）`, `Tunnel log (last ${logLines.length} lines)`)}
                    <span className="flex-1" />
                    <span className="text-[10px]" style={{ color: c.textMuted }}>{logOpen ? t('收起', 'Collapse') : t('展开', 'Expand')}</span>
                  </button>
                  {logOpen && (
                    <div className="px-3 pb-2 max-h-44 overflow-y-auto scrollbar-thin">
                      {logLines.map((l, i) => (
                        <div key={i} className="font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all" style={{ color: c.textSecondary }}>{l}</div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* ── 区块三：已配对设备 ── */}
        <div className="rounded-xl px-4 py-3 space-y-2.5" style={{ border: `1px solid ${c.border}`, background: c.bgInput }}>
          <div className="flex items-center gap-2">
            <span className="text-[12px] font-semibold" style={{ color: c.textHead }}>{t('已配对设备', 'Paired devices')}</span>
            <span className="flex-1" />
            {history.length > 0 && (
              <span className="text-[10px]" style={{ color: c.textMuted }}>{t(`${history.length} 条接入记录`, `${history.length} records`)}</span>
            )}
          </div>

          {history.length === 0 ? (
            <div className="text-center py-5 px-6">
              <div className="text-[11.5px] leading-relaxed max-w-[380px] mx-auto" style={{ color: c.textTertiary }}>
                {t('还没有设备接入。手机打开上面的二维码 → 输入配对码 → 全功能 WebUI 即在手。', 'No devices yet. Open the QR above on your phone → enter the pair code → the full WebUI is in your hand.')}
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              {history.map((it, i) => {
                const ts = typeof it.time === 'number' ? it.time : Date.parse(String(it.time))
                const timeText = Number.isFinite(ts) && ts > 0 ? relativeShort(new Date(ts)) : String(it.time || '—')
                return (
                  <div key={`${it.ip}-${ts}-${i}`} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg flex-wrap" style={{ background: c.surfaceCard }}>
                    <span className="text-[10.5px] shrink-0" style={{ color: c.textTertiary }}>{timeText}</span>
                    <span className="text-[11.5px] font-medium" style={{ color: c.text }}>
                      {it.deviceName || uaSummary(it.ua)}
                    </span>
                    {it.deviceName && <span className="text-[10.5px]" style={{ color: c.textTertiary }}>{uaSummary(it.ua)}</span>}
                    <span className="flex-1" />
                    <span className="font-mono text-[10.5px] shrink-0" style={{ color: c.textTertiary }}>{String(it.ip || '').replace('::ffff:', '') || '—'}</span>
                  </div>
                )
              })}
            </div>
          )}

          <div className="text-[10px] pt-1" style={{ color: c.textMuted }}>
            {t('记录来自本机 serve 的接入日志；手机配对一次即可长期使用，配对码过期不影响已配对设备。', 'Records come from the local serve log. A paired phone keeps working even after the one-time code expires.')}
          </div>
        </div>

        {/* ── 区块四：电脑互联（电脑 ↔ 电脑对等） ── */}
        <div className="rounded-xl px-4 py-3 space-y-3" style={{ border: `1px solid ${c.border}`, background: c.bgInput }}>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[12px] font-semibold" style={{ color: c.textHead }}>{t('电脑互联', 'Peer computers')}</span>
            <span className="text-[10.5px]" style={{ color: c.textTertiary }}>
              {t('电脑 ↔ 电脑互为对等：互相发现、互相接入，打开即对方完整工作台', 'Peer with other desktops: discover each other, pair, and open their full workspace directly')}
            </span>
            <span className="flex-1" />
            {peers.length > 0 && (
              <span className="flex items-center gap-1.5 text-[10.5px]" style={{ color: c.textTertiary }}>
                <StatusDot color={onlineCount > 0 ? '#22c55e' : c.textMuted} />
                {t(`${onlineCount}/${peers.length} 在线`, `${onlineCount}/${peers.length} online`)}
              </span>
            )}
          </div>

          {/* 行内提示：proxy-pair / 手工添加 / 移除的结果（对齐 tunnelMsg 风格） */}
          {peerMsg && (
            <div
              className="px-3 py-2 rounded-lg text-[11px]"
              style={peerMsg.bad
                ? { color: c.toolErr, background: `${c.toolErr}10`, border: `1px solid ${c.toolErr}33` }
                : { color: c.textSecondary, background: c.surfaceCard, border: `1px solid ${c.borderLight}` }}>
              {peerMsg.text}
            </div>
          )}

          {/* 整体空态：没有互联电脑、同网也没发现别的巨天 */}
          {peers.length === 0 && shownDiscover.length === 0 ? (
            <div className="text-center py-5 px-6">
              <div className="text-[11.5px] leading-relaxed max-w-[400px] mx-auto" style={{ color: c.textTertiary }}>
                {t('与同网段/互联清单里的电脑互为对等：互相发现、互相接入，打开即对方完整工作台。', 'Peer with computers on this network or in your peer list: discover each other, pair, and open the full workspace directly.')}
              </div>
              <div className="text-[10.5px] mt-1.5 max-w-[400px] mx-auto" style={{ color: c.textMuted }}>
                {t('同网段其他电脑需安装并运行巨天 agent，面板开启后自动出现在这里。', 'Other computers need the Jutian agent installed and running; they appear here automatically once their panel is on.')}
              </div>
            </div>
          ) : (
            <>
              {/* 4.1 本网发现 */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold" style={{ color: c.textSecondary }}>{t('本网发现', 'Discovered on this network')}</span>
                  <span className="flex-1" />
                  {discover.length > 0 && (
                    <span className="text-[10px]" style={{ color: c.textMuted }}>
                      {t(`发现 ${shownDiscover.length} 台`, `${shownDiscover.length} found`)}
                    </span>
                  )}
                </div>
                {shownDiscover.length === 0 ? (
                  <div className="text-[10.5px] py-1" style={{ color: c.textMuted }}>
                    {t('同网段其他电脑需安装并运行巨天 agent，面板开启后自动出现在这里。', 'Other computers need the Jutian agent installed and running; they appear here automatically once their panel is on.')}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {shownDiscover.map((it) => {
                      const ver = it.ver ? (String(it.ver).startsWith('v') ? String(it.ver) : `v${it.ver}`) : ''
                      const seenTs = normTs(it.lastSeen)
                      const seenText = seenTs > 0 ? relativeShort(new Date(seenTs)) : ''
                      const expanded = !!pairTarget && sameTarget(pairTarget, it)
                      return (
                        <div key={`${it.host}:${it.port}`} className="rounded-lg px-2.5 py-2 space-y-1.5" style={{ background: c.surfaceCard }}>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[11.5px] font-medium" style={{ color: c.text }}>{it.name || t('未命名巨天', 'Unnamed Jutian')}</span>
                            <span className="font-mono text-[10.5px]" style={{ color: c.textTertiary }}>{it.host}:{it.port}</span>
                            {ver && (
                              <span className="px-1.5 rounded-md text-[9.5px] font-mono" style={{ background: c.surfaceHover, color: c.textTertiary }}>{ver}</span>
                            )}
                            <span className="flex-1" />
                            {seenText && <span className="text-[10px]" style={{ color: c.textMuted }}>{t(`见于 ${seenText}`, `seen ${seenText}`)}</span>}
                            {secBtn(expanded ? t('收起', 'Collapse') : t('接入此设备', 'Pair this device'), () => togglePairTarget(it))}
                          </div>
                          {expanded && (
                            <div className="rounded-lg px-2.5 py-2 space-y-2" style={{ background: c.bgInput, border: `1px solid ${c.borderLight}` }}>
                              <div className="text-[10.5px] leading-relaxed" style={{ color: c.textTertiary }}>
                                {t('在对方电脑的「多设备」面板生成配对码，30 秒内输入', 'Generate a pair code in the other computer\'s Devices panel, then enter it within 30 seconds')}
                              </div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <input
                                  value={pairInput}
                                  onChange={(e) => setPairInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                  onKeyDown={(e) => { if (e.key === 'Enter' && pairInput.length === 6 && !proxyBusy) { e.preventDefault(); proxyPair() } }}
                                  inputMode="numeric"
                                  autoComplete="one-time-code"
                                  autoFocus
                                  placeholder={t('对方 6 位配对码', 'Their 6-digit code')}
                                  className="w-[150px] px-2.5 py-1.5 rounded-lg text-center font-mono tracking-[0.3em] text-[14px] outline-none"
                                  style={{ background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.textHead }} />
                                {accentBtn(
                                  proxyBusy ? t('接入中…', 'Pairing…') : t('接入', 'Pair'),
                                  () => proxyPair(),
                                  { disabled: proxyBusy || pairInput.length !== 6, title: t('由本机 serve 向对方发起配对，本页不直连对方机器', 'The local serve pairs with the peer on our behalf; this page never connects to it directly') },
                                )}
                                {secBtn(t('取消', 'Cancel'), () => { setPairTarget(null); setPairInput('') })}
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {/* 4.2 互联设备清单 */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-semibold" style={{ color: c.textSecondary }}>{t('互联设备', 'Paired computers')}</span>
                  <span className="flex-1" />
                  {peers.length > 0 && (
                    <span className="text-[10px]" style={{ color: c.textMuted }}>{t(`${peers.length} 台`, `${peers.length} computers`)}</span>
                  )}
                </div>
                {peers.length === 0 ? (
                  <div className="text-[10.5px] py-1" style={{ color: c.textMuted }}>
                    {t('还没有互联电脑：用上面的「本网发现」输码接入，或下方手工添加。', 'No peer computers yet: pair via discovery above, or add one manually below.')}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {peers.map((p) => {
                      const dot = peerDot(p)
                      const addedTs = normTs(p.addedAt)
                      const addedText = addedTs > 0 ? relativeShort(new Date(addedTs)) : ''
                      return (
                        <div key={p.id || `${p.host}:${p.port}`} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg flex-wrap" style={{ background: c.surfaceCard }}>
                          <span title={dot.label}><StatusDot color={dot.color} /></span>
                          <span className="text-[11.5px] font-medium" style={{ color: c.text }}>{p.name || `${p.host}:${p.port}`}</span>
                          <span className="font-mono text-[10.5px]" style={{ color: c.textTertiary }}>{p.host}:{p.port}</span>
                          <span className="text-[10px]" style={{ color: dot.color === c.textMuted ? c.textTertiary : dot.color }}>{dot.label}</span>
                          <span className="flex-1" />
                          {addedText && <span className="text-[10px]" style={{ color: c.textMuted }}>{t(`添加于 ${addedText}`, `added ${addedText}`)}</span>}
                          {secBtn(
                            t('打开工作台', 'Open workspace'),
                            () => window.open(peerUrl(p.host, p.port), '_blank', 'noopener'),
                            { title: t('新窗口打开对方完整工作台；对方浏览器未配对时会先进对方配对页', 'Opens the peer\'s full workspace in a new window; unpaired browsers land on its pair gate first') },
                          )}
                          {secBtn(checkBusyId === p.id ? t('测活中…', 'Checking…') : t('测活', 'Check'), () => checkPeer(p), { disabled: checkBusyId !== '' })}
                          {removeArm === p.id
                            ? secBtn(
                              removeBusyId === p.id ? t('移除中…', 'Removing…') : t('确认移除', 'Confirm'),
                              () => removePeer(p),
                              { danger: true, disabled: removeBusyId !== '', title: t('再点一次确认移除', 'Click again to confirm removal') },
                            )
                            : secBtn(t('移除', 'Remove'), () => armRemove(p.id), { danger: true, title: t('移除后需重新配对才能再次接入', 'After removal, pair again to reconnect') })}
                        </div>
                      )
                    })}
                  </div>
                )}
                {peers.length > 0 && (
                  <div className="text-[10px] pt-0.5" style={{ color: c.textMuted }}>
                    {t('「打开工作台」直达对方完整界面；对方浏览器未配对时会先进对方配对页——在对方面板生成码输码即可。', '"Open workspace" goes straight to the peer\'s full UI; unpaired browsers land on its pair gate — just enter a code generated in the peer\'s panel.')}
                  </div>
                )}
                {/* 自动组网开关（v18.9.1）：双端开启后同网免输码互信 */}
                <div className="flex items-center gap-2 pt-1.5 border-t mt-1" style={{ borderColor: c.borderLight }}>
                  <div className="text-[11px] flex-1">
                    <span style={{ color: c.textSecondary }}>{t('自动组网（实验）', 'Auto-pairing (experimental)')}</span>
                    <div className="text-[10px]" style={{ color: c.textMuted }}>
                      {t('开启后，同一局域网内运行巨天的设备互相发现时免输码自动接入（双方都开启才生效）。默认关闭。', 'When on, Jutian instances on the same LAN pair automatically on discovery (both sides must enable). Off by default.')}
                    </div>
                  </div>
                  <button onClick={async () => {
                    const next = !autoPairOn
                    setAutoPairOn(next)
                    try { await post('/api/devices/autopair', { enabled: next }) } catch { setAutoPairOn(!next) }
                  }} className="w-9 h-5 rounded-full relative transition-colors shrink-0"
                    style={{ background: autoPairOn ? c.accent : c.surfaceInput, border: `1px solid ${c.borderLight}` }}
                    role="switch" aria-checked={autoPairOn}>
                    <span className="absolute top-0.5 w-4 h-4 rounded-full transition-all" style={{ left: autoPairOn ? 18 : 2, background: '#fff', boxShadow: '0 1px 3px rgba(0,0,0,.2)' }} />
                  </button>
                </div>
              </div>
            </>
          )}

          {/* 4.3 手工添加（高级，折叠） */}
          <div className="rounded-lg" style={{ border: `1px solid ${c.borderLight}`, background: c.surfaceCard }}>
            <button
              onClick={() => setManualOpen((v) => !v)}
              className="w-full px-3 py-2 flex items-center gap-1.5 text-[11px]"
              style={{ color: c.textTertiary }}>
              <svg className={`w-3 h-3 transition-transform ${manualOpen ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
              {t('手工添加（高级）', 'Manual add (advanced)')}
              <span className="flex-1" />
              <span className="text-[10px]" style={{ color: c.textMuted }}>{manualOpen ? t('收起', 'Collapse') : t('展开', 'Expand')}</span>
            </button>
            {manualOpen && (
              <div className="px-3 pb-3 space-y-2">
                <div className="text-[10.5px] leading-relaxed" style={{ color: c.textTertiary }}>
                  {t('适合已直接拿到对方配对 token 的场景；一般用上面的「本网发现」输码接入即可。', 'For when you already hold the peer\'s pair token; discovery above with a pair code is the usual path.')}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <input
                    value={manual.name}
                    onChange={(e) => setManual((m) => ({ ...m, name: e.target.value }))}
                    placeholder={t('备注名（可选）', 'Label (optional)')}
                    className="px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none"
                    style={{ width: 140, background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
                  <input
                    value={manual.host}
                    onChange={(e) => setManual((m) => ({ ...m, host: e.target.value }))}
                    placeholder={t('主机 IP / 域名', 'Host IP / domain')}
                    className="px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none font-mono"
                    style={{ width: 170, background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
                  <input
                    value={manual.port}
                    onChange={(e) => setManual((m) => ({ ...m, port: e.target.value.replace(/[^\d]/g, '').slice(0, 5) }))}
                    inputMode="numeric"
                    placeholder={t('端口', 'Port')}
                    className="px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none font-mono"
                    style={{ width: 90, background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
                  <input
                    type="password"
                    value={manual.token}
                    onChange={(e) => setManual((m) => ({ ...m, token: e.target.value }))}
                    placeholder={t('对方配对 token', 'Peer pair token')}
                    className="px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none font-mono"
                    style={{ width: 220, background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
                  {accentBtn(
                    manualBusy ? t('添加中…', 'Adding…') : t('添加', 'Add'),
                    () => addManual(),
                    { disabled: manualBusy || !manualOk, title: t('主机、端口、token 均必填', 'Host, port and token are all required') },
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 远程操控（v18.9.1）：远程桌面（noVNC）+ 远程终端 + 链接化交付 */}
      <div className="px-5 py-4 border-b" style={{ borderColor: c.borderLight }}>
        <div className="flex items-center gap-2 mb-2">
          <span className="text-[13px] font-medium" style={{ color: c.text }}>{t('远程操控', 'Remote Control')}</span>
          {vncStatus === 'open' && (
            <span className="text-[10.5px] px-2 py-0.5 rounded-full" style={{ background: 'rgba(52,199,89,.14)', color: '#34c759' }}>{t('VNC 已就绪', 'VNC ready')}</span>
          )}
          <span className="flex-1" />
        </div>

        {/* 可复制的接入链接（不跳转——用户自己拿去任何设备打开） */}
        <div className="space-y-1.5 mb-2">
          {info?.lanIps?.[0] && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[10.5px] shrink-0" style={{ color: c.textMuted }}>{t('局域网', 'LAN')}</span>
              <code className="text-[11px] px-2 py-0.5 rounded font-mono truncate" style={{ background: c.surfaceInput, color: c.text, maxWidth: 380 }}>
                {`http://${info.lanIps[0]}:${info.port}/#/remote-desk`}
              </code>
              <button onClick={() => { try { navigator.clipboard.writeText(`http://${info.lanIps[0]}:${info.port}/#/remote-desk`); setVncSetupMsg({ text: t('局域网链接已复制', 'LAN link copied'), bad: false }) } catch {} }}
                className="text-[10.5px] px-2 py-0.5 rounded" style={{ color: c.accent }}>{t('复制', 'Copy')}</button>
            </div>
          )}
          {tunnel?.url && (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[10.5px] shrink-0" style={{ color: c.textMuted }}>{t('云隧道', 'Tunnel')}</span>
              <code className="text-[11px] px-2 py-0.5 rounded font-mono truncate" style={{ background: c.surfaceInput, color: c.text, maxWidth: 380 }}>
                {`${tunnel.url}/#/remote-desk`}
              </code>
              <button onClick={() => { try { navigator.clipboard.writeText(`${tunnel!.url}/#/remote-desk`); setVncSetupMsg({ text: t('隧道链接已复制', 'Tunnel link copied'), bad: false }) } catch {} }}
                className="text-[10.5px] px-2 py-0.5 rounded" style={{ color: c.accent }}>{t('复制', 'Copy')}</button>
            </div>
          )}
        </div>

        {/* 操作行 */}
        <div className="flex items-center gap-2 flex-wrap">
          {accentBtn(t('本机打开', 'Open here'), () => {
            const w = window.open(location.origin + location.pathname + '#/remote-desk', '_blank')
            w?.focus()
          }, { title: t('在本机新标签页打开 noVNC', 'Open noVNC in a local tab') })}
          {accentBtn(t('远程终端', 'Terminal'), () => {
            const w = window.open(location.origin + location.pathname + '#/terminal', '_blank')
            w?.focus()
          }, { title: t('全屏 xterm 终端（网页端）', 'Fullscreen xterm terminal in browser') })}
          {accentBtn(vncSetupOpen ? t('收起配置', 'Hide setup') : t('一键配置 VNC', 'Auto-setup VNC'), () => setVncSetupOpen((v) => !v), { title: t('macOS：输入管理密码自动开启屏幕共享并设置 VNC 密码', 'macOS: enable Screen Sharing and set VNC password with the admin password') })}
        </div>

        {/* 一键配置（行内展开） */}
        {vncSetupOpen && (
          <div className="mt-2 rounded-lg p-2.5 space-y-2" style={{ border: `1px solid ${c.borderLight}`, background: c.surfaceCard }}>
            <div className="text-[10.5px] leading-relaxed" style={{ color: c.textTertiary }}>
              {t('输入本机管理员密码，自动完成：开启屏幕共享 → 设置 VNC 密码（与管理密码相同）→ 重启服务 → 探测就绪。密码只用于本机 sudo，不落盘不上传。', 'Enter the local admin password: enable Screen Sharing, set the VNC password (same as admin), restart the service and probe. The password is only used for local sudo — never stored or uploaded.')}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <input type="password" value={vncAdminPw} onChange={(e) => setVncAdminPw(e.target.value)}
                placeholder={t('本机管理密码', 'Admin password')}
                className="px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none"
                style={{ width: 180, background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
              {accentBtn(vncSetupBusy ? t('配置中…', 'Setting up…') : t('开始配置', 'Run setup'), async () => {
                if (!vncAdminPw || vncSetupBusy) return
                setVncSetupBusy(true); setVncSetupMsg(null)
                try {
                  const r = await post<{ success?: boolean; open?: boolean; error?: string; hint?: string; warning?: string }>('/api/devices/vnc/setup', { adminPassword: vncAdminPw }, { timeoutMs: 60000 })
                  if (r?.success) {
                    // v18.9.6：老版本 macOS 的软降级提示（屏幕共享已开但 VNC 密码需手动设）
                    setVncSetupMsg({ text: r.warning || t('配置完成，VNC 已就绪', 'Setup done — VNC ready'), bad: false })
                    setVncStatus('open'); setVncAdminPw('')
                  }
                  else setVncSetupMsg({ text: String(r?.error || '配置失败') + (r?.hint ? '：' + r.hint : ''), bad: true })
                } catch (e) { setVncSetupMsg({ text: String((e as Error)?.message || e), bad: true }) }
                setVncSetupBusy(false)
              }, { disabled: vncSetupBusy || !vncAdminPw })}
            </div>
          </div>
        )}
        {vncSetupMsg && (
          <div className="mt-1.5 text-[10.5px]" style={{ color: vncSetupMsg.bad ? '#e5484d' : '#34c759' }}>{vncSetupMsg.text}</div>
        )}

        <div className="text-[10.5px] mt-1.5 leading-relaxed" style={{ color: c.textMuted }}>
          {vncStatus === 'open' ? (
            t('VNC 就绪：把上面链接发给任何设备（手机/电脑），打开后输入 VNC 密码即可操控这台电脑；远程终端无需密码（已配对设备直连）。', 'VNC ready: share the links above — open on any device and enter the VNC password to control this machine. The remote terminal needs no extra password (paired devices connect directly).')
          ) : vncStatus === 'closed' ? (
            t('未检测到 VNC（5900 端口）。macOS 点「一键配置 VNC」全自动开启；Windows：winget install TigerVNC.TigerVNC；远程终端不受影响可先用。', 'No VNC on port 5900. macOS: use "Auto-setup VNC" above; Windows: winget install TigerVNC.TigerVNC. The remote terminal works regardless.')
          ) : (
            t('正在探测主机 VNC 服务（5900 端口）…', 'Probing host VNC service (port 5900)…')
          )}
        </div>
      </div>

      {/* 文件互传（v18.9.1）：设备 ⇄ 主机收件箱 */}
      <div className="px-5 py-4 border-b" style={{ borderColor: c.borderLight }}>
        <div className="flex items-center gap-2 mb-2">
          <span className="text-[13px] font-medium" style={{ color: c.text }}>{t('文件互传', 'File Transfer')}</span>
          <span className="flex-1" />
          {accentBtn(uploadBusy ? t('发送中…', 'Sending…') : t('发送文件', 'Send file'), () => fileInputRef.current?.click(), { disabled: uploadBusy, title: t('选文件后发到本机收件箱，任何已配对设备可下载', 'Pick a file to put it in the inbox for any paired device') })}
          <input ref={fileInputRef} type="file" multiple className="hidden"
            onChange={(e) => {
              const files = [...(e.target.files || [])]
              if (!files.length) return
              setUploadBusy(true); setFileMsg(null)
              ;(async () => {
                try {
                  for (const f of files) {
                    // 服务端单文件上限 120MB（serve.ts）。readAsDataURL 会把文件展开成
                    // ~4/3 体积的字符串，手机浏览器上超大文件可能直接 OOM 崩页——
                    // 在读之前先拦截，给出明确提示而非静默崩溃。
                    if (f.size > 120 * 1024 * 1024) {
                      throw new Error(t(`「${f.name}」超过 120MB 上限，已跳过`, `"${f.name}" exceeds the 120MB limit and was skipped`))
                    }
                    const b64 = await new Promise<string>((resolve, reject) => {
                      const r = new FileReader()
                      r.onload = () => resolve(String(r.result || '').split(',')[1] || '')
                      r.onerror = () => reject(new Error('读取失败'))
                      r.readAsDataURL(f)
                    })
                    const r = await post<{ success?: boolean; error?: string }>('/api/devices/files', { name: f.name, b64 }, { timeoutMs: 120000 })
                    if (!r?.success) throw new Error(r?.error || f.name + ' 上传失败')
                  }
                  setFileMsg({ text: t('已发送 ' + files.length + ' 个文件', 'Sent ' + files.length + ' file(s)'), bad: false })
                } catch (err) { setFileMsg({ text: String((err as Error)?.message || err), bad: true }) }
                setUploadBusy(false)
                if (fileInputRef.current) fileInputRef.current.value = ''
              })()
            }} />
        </div>
        {sharedFiles.length > 0 ? (
          <div className="space-y-1">
            {sharedFiles.slice(0, 12).map((f) => {
              const tok = storedUiToken()
              const dl = `/api/devices/files/${encodeURIComponent(f.id)}/download` + (tok ? `?t=${encodeURIComponent(tok)}` : '')
              return (
                <div key={f.id} className="flex items-center gap-2 text-[11.5px]">
                  <span className="truncate flex-1" style={{ color: c.textSecondary }} title={f.name}>{f.name}</span>
                  <span className="text-[10px] font-mono shrink-0" style={{ color: c.textMuted }}>{f.size > 1048576 ? (f.size / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(f.size / 1024)) + 'KB'}</span>
                  <a href={dl} download={f.name} className="text-[10.5px] px-2 py-0.5 rounded shrink-0" style={{ color: c.accent }}>{t('下载', 'Download')}</a>
                  <button onClick={async () => { try { await del('/api/devices/files/' + encodeURIComponent(f.id)); setSharedFiles((v) => v.filter((x) => x.id !== f.id)) } catch {} }}
                    className="text-[10.5px] px-1.5 py-0.5 rounded shrink-0" style={{ color: c.textMuted }}>{t('删', 'Del')}</button>
                </div>
              )
            })}
            {sharedFiles.length > 12 && (
              <div className="text-[10px]" style={{ color: c.textMuted }}>{t('仅显示最近 12 条，共 ' + sharedFiles.length + ' 个文件', 'Showing latest 12 of ' + sharedFiles.length)}</div>
            )}
          </div>
        ) : (
          <div className="text-[10.5px]" style={{ color: c.textMuted }}>
            {t('还没有文件。手机/另一台电脑「发送文件」后，这里会出现下载链接；主机发的文件同样出现在已配对设备的列表里。', 'No files yet. Files sent from phones or other computers appear here with download links, and vice versa.')}
          </div>
        )}
        {fileMsg && <div className="mt-1.5 text-[10.5px]" style={{ color: fileMsg.bad ? '#e5484d' : '#34c759' }}>{fileMsg.text}</div>}
      </div>

      {/* 底注 */}
      <div className="px-5 py-2 border-t text-[10px] shrink-0" style={{ borderColor: c.borderLight, color: c.textMuted }}>
        {t(
          '配对码只在本机生成、约两分钟自动轮换（过期自动刷新）；手机端拿到的 token 存在本机浏览器里，不会上传到任何服务器。',
          'Pair codes are generated locally and rotate every ~2 minutes (auto-renewed). The phone keeps its token in its own browser storage — nothing is uploaded.',
        )}
        {t(
          '互联电脑（电脑 ↔ 电脑）的 token 只保存在本机 serve，接口不回传、页面不展示。',
          'Peer-computer tokens live only in the local serve — never returned by the API or shown in this page.',
        )}
      </div>
    </div>
  )
}
