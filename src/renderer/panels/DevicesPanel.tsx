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
 * 三个区块（上下排列，卡片风格对齐 MissionsPanel）：
 *   1. 本机服务：serve 端口 / 是否 Electron 内嵌 / 局域网 IP / mDNS 状态（只展示，广播由 serve 自动开）/
 *      局域网接入二维码（先取配对码再生成，过期自动刷新倒计时）+ 配对码大号展示
 *   2. 云隧道（Cloudflare）：cloudflared 安装检测（未装给各平台安装命令 + 「已安装好？点此刷新」）→
 *      启动/停止 → starting→ready → ready 后 trycloudflare URL + 该 URL 二维码 + logTail 折叠（最近 30 行）
 *   3. 已配对设备：history 列表（时间 / UA 摘要 / IP）+ 空态引导
 *
 * 轮询：info / tunnel/status / history 每 5s，document.hidden 时暂停（对齐 MissionsPanel 写法）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { requestJson, post } from '../api'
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

/** expiresAt 三种口径都接：ISO 字符串（serve.ts 实际返回）、毫秒、秒 */
function normExpiry(v: unknown): number {
  if (typeof v === 'string' && v !== '' && !/^\d+$/.test(v)) {
    const p = Date.parse(v)
    if (Number.isFinite(p)) return p
  }
  const n = Number(v) || 0
  return n > 0 && n < 1e12 ? n * 1000 : n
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
  const [err, setErr] = useState('')
  const [loading, setLoading] = useState(true)

  const inElectron = useMemo(() => /Electron\/\d+/.test(typeof navigator !== 'undefined' ? navigator.userAgent : ''), [])
  const installCmd = useMemo(() => cloudflaredInstallCmd(), [])

  // 只为在轮询回调里读最新 pairCode，避免把刷新函数拖进依赖环
  const pairCodeRef = useRef(pairCode)
  pairCodeRef.current = pairCode

  /* ─── 数据加载 ─── */

  const refreshPairCode = useCallback(async () => {
    try {
      const d = await post<PairCodeResp>('/api/devices/pair-code', {}, { timeoutMs: 10000 })
      if (d?.code) {
        setPairCode({
          code: String(d.code),
          expiresAt: normExpiry(d.expiresAt) || Date.now() + 5 * 60 * 1000,
        })
      }
    } catch (e) {
      setErr(String((e as Error)?.message || e))
    }
  }, [])

  const load = useCallback(async () => {
    const [infoR, tunnelR, histR] = await Promise.allSettled([
      requestJson<DevicesInfo>('/api/devices/info', { timeoutMs: 8000 }),
      requestJson<TunnelStatus>('/api/devices/tunnel/status', { timeoutMs: 8000 }),
      requestJson<HistoryResp>('/api/devices/history', { timeoutMs: 8000 }),
    ])
    if (infoR.status === 'fulfilled') {
      setInfo(infoR.value)
      setErr('')
    } else if (infoR.reason) {
      setErr(String((infoR.reason as Error)?.message || infoR.reason))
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
          <div className="px-3 py-2 rounded-lg text-[11px]" style={{ color: c.toolErr, background: `${c.toolErr}10`, border: `1px solid ${c.toolErr}33` }}>
            {err}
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

                {/* mDNS：状态开关只展示——广播由 serve 自动开启，这里不提供手动开关 */}
                <div className="flex items-center gap-2 text-[11.5px]">
                  <span className="shrink-0" style={{ color: c.textTertiary, width: 88 }}>{t('mDNS 广播', 'mDNS')}</span>
                  <span
                    aria-readonly
                    className="relative inline-flex items-center h-4 w-8 rounded-full align-middle"
                    style={{ background: info.mdns?.running ? '#22c55e' : c.border, opacity: 0.85 }}>
                    <span
                      className="absolute w-3 h-3 rounded-full bg-white transition-all"
                      style={{ left: info.mdns?.running ? 18 : 2, top: 2 }} />
                  </span>
                  <span style={{ color: c.textSecondary }}>
                    {info.mdns?.running ? t('已开启', 'On') : t('未开启', 'Off')}
                  </span>
                  {info.mdns?.name && <span className="font-mono text-[10.5px]" style={{ color: c.textTertiary }}>{info.mdns.name}</span>}
                  <span className="text-[10px]" style={{ color: c.textMuted }}>{t('广播由 serve 自动开启，此处仅展示', 'Broadcast is managed by serve automatically')}</span>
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
                    <span>{pairCode ? t(`${codeLeftText} 后过期，自动刷新`, `expires in ${codeLeftText}, auto-renews`) : t('获取配对码…', 'Fetching code…')}</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {pairCode && secBtn(t('复制配对码', 'Copy code'), () => copy(pairCode.code, 'code'))}
                    {secBtn(t('刷新', 'Renew'), () => refreshPairCode(), { title: t('立即换一个新配对码', 'Issue a fresh code now') })}
                  </div>
                  {info.pairCode && info.pairCode.active === false && pairCode && (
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
      </div>

      {/* 底注 */}
      <div className="px-5 py-2 border-t text-[10px] shrink-0" style={{ borderColor: c.borderLight, color: c.textMuted }}>
        {t(
          '配对码只在本机生成、约两分钟自动轮换（过期自动刷新）；手机端拿到的 token 存在本机浏览器里，不会上传到任何服务器。',
          'Pair codes are generated locally and rotate every ~2 minutes (auto-renewed). The phone keeps its token in its own browser storage — nothing is uploaded.',
        )}
      </div>
    </div>
  )
}
