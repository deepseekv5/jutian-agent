/**
 * 手机端配对页（多设备互联 v19.x）
 *
 * 入口：桌面端「多设备互联」面板生成的二维码，payload 为
 *   http(s)://<host>:<port>/#/pair?host=<host>&port=<port>&code=<code>
 * 手机扫码后浏览器直接落到本页（App.tsx 顶层挂载：hash 为 #/pair… 或
 * 无 token 且 URL 带 pair 参数时，用 PairGate 替换整个主界面）。
 *
 * 流程：展示 host/port → 自动填入扫码带来的 6 位配对码（可手输）→
 *   POST http(s)://<host>:<port>/api/devices/pair  body { code }  →  { token, name }
 * 成功后把 token 写入 localStorage（键名与桌面端 serve.ts 的 UI_COOKIE 同名：jt_ui）。
 * 手机浏览器场景 Electron 的 webRequest 注入不可用，api.ts 的 fetchCompat/baseHeaders
 * 检测到该键有值就自动补 X-App-Token 头——两条通道兼容共存。
 * 随后清掉 hash 跳首页，完整 WebUI（全部面板/对话）直接在手机上跑起来。
 *
 * 失败：码过期 / 码错误 / 被锁等服务端原因原样展示，可改码重试。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { fetchCompat, UI_TOKEN_STORAGE_KEY } from '../api'

interface PairParams { host: string; port: string; code: string; next: string }

/** 从 search 与 hash 两段查询串里取 pair 参数（扫码 payload 的参数放在 hash 里） */
function readPairParams(): PairParams {
  const parse = (s: string): Record<string, string> => {
    const q = new URLSearchParams(s || '')
    const out: Record<string, string> = {}
    for (const [k, v] of q.entries()) out[k] = v
    return out
  }
  const hash = parse((location.hash || '').split('?')[1])
  const search = parse(location.search || '')
  // v18.9.3：无显式 next 参数但当前 hash 是全屏页时自动推断——手机直接打开
  // #/remote-desk/#/terminal 被 PairGate 接管后，配对成功要跳回原目标页。
  const rawHash = (location.hash || '').split('?')[0]
  const impliedNext = /^#\/(remote-desk|terminal)$/.test(rawHash) ? rawHash : ''
  const explicit = search.next || hash.next || ''
  return {
    host: search.host || hash.host || '',
    port: search.port || hash.port || '',
    code: search.code || hash.code || '',
    // 只接受站内 hash 路由（#/...），防开放重定向
    next: explicit.startsWith('#/') ? explicit : impliedNext,
  }
}

function hasStoredToken(): boolean {
  try { return !!localStorage.getItem(UI_TOKEN_STORAGE_KEY) } catch { return false }
}

/**
 * 是否处于配对路由：
 *   · hash 为 #/pair…（扫码直达，无论是否已配对都展示，方便换绑/重配）
 *   · 或本地无 token 且 URL 带 pair 参数（扫码但 hash 被浏览器吞掉的兜底）
 *   · v18.9.2：远程浏览器无 token 打开任意页面（remote-desk/根路径）也进配对——
 *     否则整屏 401 空界面；桌面 Electron（webRequest 注入）不受影响。
 */
export function isPairRoute(): boolean {
  if ((location.hash || '').startsWith('#/pair')) return true
  if (hasStoredToken()) return false
  if (/Electron\/\d+/.test(typeof navigator !== 'undefined' ? navigator.userAgent : '')) return false
  const p = readPairParams()
  if (p.host || p.port || p.code || p.next) return true
  // 无 token 的远程浏览器：进入配对（v18.9.2 全自动兜底）
  return true
}

/** App.tsx 挂载点用的最小 hook：配对态 + hashchange 监听 */
export function usePairMode(): boolean {
  const [active, setActive] = useState(isPairRoute)
  useEffect(() => {
    const onHashChange = () => setActive(isPairRoute())
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])
  return active
}

/** 服务端错误 → 人话（码过期 / 码错误 / 被锁等） */
function pairErrorText(raw: string, status: number, t: (zh: string, en?: string) => string): string {
  const s = String(raw || '')
  if (/过期|expired/i.test(s)) return t('配对码已过期：请在桌面端「多设备互联」刷新后重新扫码', 'Pair code expired: renew it on the desktop panel and scan again')
  if (/锁|lock/i.test(s)) return t('配对已被锁定：稍等片刻再试', 'Pairing is locked: wait a moment and retry')
  if (/无效|错误|invalid|not found/i.test(s) || status === 401 || status === 403 || status === 404) {
    return t('配对码不正确：请核对桌面端大号数字后重新输入', 'Incorrect pair code: check the big digits on the desktop and re-enter')
  }
  return s || t('配对失败，请重试', 'Pairing failed, please retry')
}

export default function PairGate() {
  const { c } = useTheme()
  const { t } = useLanguage()

  // 扫码带来的参数只取一次；code 允许用户手改（后端校验恰好 6 位数字）
  const [params] = useState(readPairParams)
  const [code, setCode] = useState(params.code.replace(/\D/g, '').slice(0, 6))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [okName, setOkName] = useState('')
  const okTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (okTimer.current) clearTimeout(okTimer.current) }, [])

  // 目标服务：优先扫码参数，缺省回退到当前页面来源（正常情况下就是同一台 serve）
  const origin = useMemo(() => {
    const host = params.host || (typeof location !== 'undefined' ? location.hostname : '')
    const port = params.port || (typeof location !== 'undefined' ? location.port : '')
    const proto = typeof location !== 'undefined' ? location.protocol : 'http:'
    return `${proto}//${host}${port ? `:${port}` : ''}`
  }, [params.host, params.port])

  /** 成功：写 token → 有 next 跳回目标页，否则清 hash 跳首页（replaceState 不触发 hashchange，手动补发） */
  const finishPair = useCallback((name: string) => {
    setOkName(name)
    if (okTimer.current) clearTimeout(okTimer.current)
    okTimer.current = setTimeout(() => {
      try {
        if (params.next) history.replaceState(null, '', location.pathname + location.search + params.next)
        else history.replaceState(null, '', location.pathname + location.search)
      } catch { /* ignore */ }
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    }, 700)
  }, [params.next])

  const connect = useCallback(async () => {
    const codeTrim = code.trim()
    if (codeTrim.length !== 6 || busy) return
    setBusy(true)
    setErr('')
    try {
      const r = await fetchCompat(`${origin}/api/devices/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: codeTrim }),
      }, { timeoutMs: 15000 })
      let d: { token?: string; name?: string; error?: string } | null = null
      try { d = await r.json() } catch { /* 非 JSON 响应按失败处理 */ }
      if (r.ok && d?.token) {
        try { localStorage.setItem(UI_TOKEN_STORAGE_KEY, String(d.token)) } catch { /* 隐私模式等：无法存储则只能本次会话内使用 */ }
        finishPair(String(d.name || ''))
        return
      }
      setErr(pairErrorText(d?.error || '', r.status, t))
    } catch (e) {
      const msg = String((e as Error)?.message || e)
      setErr(
        /超时|timeout/i.test(msg)
          ? t('连接超时：确认手机与电脑在同一网络、地址端口无误', 'Timed out: check the network and the host/port')
          : t(`连不上 ${origin}：请检查网络或地址是否正确`, `Cannot reach ${origin}: check the network or address`),
      )
    } finally {
      setBusy(false)
    }
  }, [busy, code, origin, t, finishPair])

  const canSubmit = code.trim().length === 6 && !busy && !okName

  return (
    <div className="h-screen w-screen overflow-y-auto" style={{ background: 'var(--jt-paper, #f7f6f4)' }}>
      <div className="min-h-full flex items-center justify-center px-5 py-10">
        <div className="w-full max-w-[360px] rounded-2xl px-6 py-7 space-y-5" style={{ background: c.surfaceCard, border: `1px solid ${c.border}` }}>
          {/* 标题 */}
          <div className="text-center space-y-1.5">
            <div className="text-[17px] font-bold" style={{ color: c.textHead }}>{t('连接到这台电脑', 'Connect to this computer')}</div>
            <div className="text-[11px] leading-relaxed" style={{ color: c.textTertiary }}>
              {t('输入桌面端「多设备互联」面板里的配对码，即可在手机上使用完整 WebUI。', 'Enter the pair code from the desktop Devices panel to get the full WebUI on your phone.')}
            </div>
          </div>

          {/* 目标主机 */}
          <div className="flex items-center justify-between px-3 py-2 rounded-lg font-mono text-[11.5px]" style={{ background: c.bgInput, color: c.textSecondary }}>
            <span className="truncate">{origin || '…'}</span>
            <span className="shrink-0 ml-2 text-[10px]" style={{ color: c.textTertiary }}>{t('目标', 'target')}</span>
          </div>

          {/* 配对码输入 */}
          <div className="space-y-2">
            <label className="text-[11px]" style={{ color: c.textTertiary }}>{t('配对码', 'Pair code')}</label>
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              onKeyDown={(e) => { if (e.key === 'Enter' && canSubmit) { e.preventDefault(); connect() } }}
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              placeholder={t('6 位数字 · 扫码自动填入', '6 digits · auto-filled from QR')}
              className="w-full px-3 py-3 rounded-xl text-center text-[22px] font-mono tracking-[0.35em] outline-none"
              style={{ background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.textHead }} />
          </div>

          {/* 错误 + 重试 */}
          {err && (
            <div className="px-3 py-2 rounded-lg text-[11px] leading-relaxed" style={{ color: c.toolErr, background: `${c.toolErr}10`, border: `1px solid ${c.toolErr}33` }}>
              {err}
            </div>
          )}

          {/* 连接 */}
          <button
            onClick={connect}
            disabled={!canSubmit}
            className="w-full py-2.5 rounded-xl text-[13px] font-medium transition-opacity disabled:opacity-40"
            style={{ background: c.accent, color: c.accentText }}>
            {busy ? t('连接中…', 'Connecting…') : t('连接', 'Connect')}
          </button>

          {/* 成功 */}
          {okName && (
            <div className="text-center text-[11.5px]" style={{ color: '#22c55e' }}>
              {t(`已连接${okName ? ' · ' + okName : ''}，正在进入 WebUI…`, `Paired${okName ? ' with ' + okName : ''}, opening WebUI…`)}
            </div>
          )}

          <div className="text-center text-[10px] leading-relaxed" style={{ color: c.textMuted }}>
            {t('配对码短期有效且只在这台电脑上生成；连接后手机拿到本机 token，与桌面窗口同一套界面与权限。', 'Codes are short-lived and generated only on this machine. After pairing, the phone holds a local token and gets the same UI and permissions as the desktop window.')}
          </div>
        </div>
      </div>
    </div>
  )
}
