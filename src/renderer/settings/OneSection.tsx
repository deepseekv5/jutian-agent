import { useCallback, useEffect, useRef, useState } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { fetchCompat } from '../api'

/**
 * jtagent one — 零服务器账号同步（v19.3.1 视觉重做）
 *
 * 账号 = GitHub 账号；存储 = 用户自己的私有 Gist；数据用同步密码端到端加密。
 * 视觉：玻璃渐变 Hero + 账号资料卡 + 同步码票券 + 统计数字 + 分段创建/加入。
 */

interface OneStatus {
  loggedIn: boolean
  account: { login: string; name: string; avatarUrl: string } | null
  hasAccount: boolean
  syncId: string
  gistId: string
  deviceName: string
  autoSync: boolean
  scope: Record<string, boolean>
  lastSyncAt: number
  lastError: string
  lastSummary: { at: number; domains?: Record<string, { local: number; remote: number; merged: number; localWins: number; remoteWins: number; conflicts: number; deleted: number }>; conflicts?: number } | null
  syncing: boolean
  clientId: string
  ghCliAvailable: boolean
}

const SCOPE_META: { key: string; zh: string; en: string; icon: string }[] = [
  { key: 'settings', zh: '设置与密钥', en: 'Settings & keys', icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z' },
  { key: 'sessions', zh: '会话', en: 'Sessions', icon: 'M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z' },
  { key: 'memories', zh: '长期记忆', en: 'Memories', icon: 'M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z' },
  { key: 'kb', zh: '知识库', en: 'Knowledge', icon: 'M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4' },
  { key: 'skills', zh: '技能', en: 'Skills', icon: 'M11 4a2 2 0 114 0v1a1 1 0 001 1h3a1 1 0 011 1v3a1 1 0 01-1 1h-1a2 2 0 100 4h1a1 1 0 011 1v3a1 1 0 01-1 1h-3a1 1 0 01-1-1v-1a2 2 0 10-4 0v1a1 1 0 01-1 1H7a1 1 0 01-1-1v-3a1 1 0 00-1-1H4a2 2 0 110-4h1a1 1 0 001-1V7a1 1 0 011-1h3a1 1 0 001-1V4z' },
  { key: 'tasks', zh: '定时任务', en: 'Scheduled', icon: 'M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z' },
  { key: 'todos', zh: '待办', en: 'Todos', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4' },
  { key: 'personas', zh: 'AI 角色', en: 'Personas', icon: 'M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z' },
  { key: 'mcp', zh: 'MCP 服务', en: 'MCP servers', icon: 'M13 10V3L4 14h7v7l9-11h-7z' },
  { key: 'extensions', zh: '扩展', en: 'Extensions', icon: 'M4 5a2 2 0 012-2h4l2 2h6a2 2 0 012 2v3H4V5zm0 5h16v9a2 2 0 01-2 2H6a2 2 0 01-2-2v-9z' },
  { key: 'localkv', zh: '界面偏好', en: 'UI prefs', icon: 'M4 6h16M4 12h16M4 18h16' },
]

function fmtTime(ts: number): string {
  if (!ts) return '—'
  try {
    const d = new Date(ts)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  } catch { return '—' }
}

/* ─── 品牌徽标：圆环 + 四芒星（与 BrandMark 同源） ─── */
function OneEmblem({ size = 40 }: { size?: number }) {
  return (
    <span className="inline-flex items-center justify-center rounded-2xl shrink-0"
      style={{
        width: size, height: size,
        background: 'linear-gradient(145deg, rgba(255,255,255,.95), rgba(255,255,255,.55))',
        border: '1px solid rgba(255,255,255,.8)',
        boxShadow: '0 6px 16px -8px rgba(28,42,70,.35), inset 0 1px 0 rgba(255,255,255,.9)',
      }}>
      <svg width={size * 0.56} height={size * 0.56} viewBox="0 0 24 24" fill="none">
        <path d="M4 16.6 Q12 10.1 20 16.6" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" />
        <path d="M7.6 19.5 Q12 16.5 16.4 19.5" stroke="currentColor" opacity={0.38} strokeWidth={1.5} strokeLinecap="round" />
        <path d="M12 2.7c.42 2.3 1.08 2.96 3.38 3.38-2.3.42-2.96 1.08-3.38 3.38-.42-2.3-1.08-2.96-3.38-3.38 2.3-.42 2.96-1.08 3.38-3.38z" fill="var(--brand, #10a37f)" />
      </svg>
    </span>
  )
}

function Avatar({ url, login, size = 44 }: { url?: string; login?: string; size?: number }) {
  const [err, setErr] = useState(false)
  const initial = (login || '?')[0].toUpperCase()
  const style: React.CSSProperties = { width: size, height: size, border: '2px solid rgba(255,255,255,.9)', boxShadow: '0 6px 16px -8px rgba(28,42,70,.5)', flexShrink: 0 }
  if (!url || err) {
    return (
      <span className="rounded-full grid place-items-center font-semibold" style={{ ...style, background: 'rgba(244,244,244,.92)', color: '#5d5d5d', fontSize: size * 0.4 }}>
        {initial}
      </span>
    )
  }
  return <img src={url} alt="" onError={() => setErr(true)} className="rounded-full object-cover" style={style} />
}

function GitHubMark({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.28-.01-1.02-.02-2-3.2.7-3.88-1.54-3.88-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.23-1.28-5.23-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.1 11.1 0 015.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.25 5.66.41.35.78 1.05.78 2.12 0 1.53-.01 2.76-.01 3.14 0 .31.21.67.8.56A10.52 10.52 0 0023.5 12C23.5 5.65 18.35.5 12 .5z" />
    </svg>
  )
}

export default function OneSection() {
  const { c } = useTheme()
  const { lang } = useLanguage()
  const t = (zh: string, en: string) => (lang === 'en' ? en : zh)

  const [st, setSt] = useState<OneStatus | null>(null)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [pat, setPat] = useState('')
  const [clientId, setClientId] = useState('')
  const [showAlt, setShowAlt] = useState(false)
  const [device, setDevice] = useState<{ user_code: string; verification_uri: string; device_code: string; interval: number } | null>(null)
  const [mode, setMode] = useState<'create' | 'join'>('create')
  const [password, setPassword] = useState('')
  const [password2, setPassword2] = useState('')
  const [joinCode, setJoinCode] = useState('')
  const [joinPw, setJoinPw] = useState('')
  const [copied, setCopied] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const load = useCallback(async () => {
    try {
      const r = await fetchCompat('/api/jtagent-one/status')
      const j = await r.json()
      if (j && typeof j === 'object' && 'loggedIn' in j) {
        setSt(j)
        if (j.clientId && !clientId) setClientId(j.clientId)
      }
    } catch { /* ignore */ }
  }, [clientId])

  useEffect(() => {
    void load()
    const iv = setInterval(() => { void load() }, 3000)
    return () => { clearInterval(iv); if (pollRef.current) clearInterval(pollRef.current) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const post = useCallback(async (path: string, body?: unknown) => {
    const r = await fetchCompat(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    })
    let j: any = null
    try { j = await r.json() } catch { /* ignore */ }
    return j || { ok: false, error: 'HTTP ' + r.status }
  }, [])

  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setMsg(null)
    try { await fn() } catch (e: any) { setMsg({ ok: false, text: String(e?.message || e) }) }
    setBusy('')
    void load()
  }, [load])

  /* ── 登录 ── */
  const loginGhCli = () => run('ghcli', async () => {
    const j = await post('/api/jtagent-one/login/gh-cli')
    if (j.ok) { setMsg({ ok: true, text: t(`已登录 GitHub：@${j.account?.login}`, `Signed in as @${j.account?.login}`) }); if (j.status) setSt(j.status) }
    else setMsg({ ok: false, text: j.error || t('登录失败', 'Login failed') })
  })

  const loginPat = () => run('pat', async () => {
    if (!pat.trim()) throw new Error(t('请粘贴 GitHub 个人访问令牌（需要 gist 权限）', 'Paste a GitHub token with gist scope'))
    const j = await post('/api/jtagent-one/login/pat', { token: pat.trim() })
    if (j.ok) { setPat(''); setMsg({ ok: true, text: t(`已登录 GitHub：@${j.account?.login}`, `Signed in as @${j.account?.login}`) }); if (j.status) setSt(j.status) }
    else setMsg({ ok: false, text: j.error || t('登录失败', 'Login failed') })
  })

  const startDevice = () => run('device', async () => {
    if (!clientId.trim()) throw new Error(t('请先填写 GitHub OAuth App 的 Client ID', 'Enter the GitHub OAuth App Client ID first'))
    const j = await post('/api/jtagent-one/login/device/start', { clientId: clientId.trim() })
    if (!j.ok) throw new Error(j.error || t('启动设备登录失败', 'Failed to start device login'))
    setDevice({ user_code: j.user_code, verification_uri: j.verification_uri, device_code: j.device_code, interval: j.interval || 5 })
    if (pollRef.current) clearInterval(pollRef.current)
    pollRef.current = setInterval(async () => {
      try {
        const p = await post('/api/jtagent-one/login/device/poll', { clientId: clientId.trim(), deviceCode: j.device_code })
        if (p.ok) {
          if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
          setDevice(null)
          setMsg({ ok: true, text: t(`已登录 GitHub：@${p.account?.login}`, `Signed in as @${p.account?.login}`) })
          if (p.status) setSt(p.status)
        } else if (p.error && p.error !== 'authorization_pending' && p.error !== 'slow_down') {
          if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
          setDevice(null)
          setMsg({ ok: false, text: p.description || p.error || t('设备登录失败', 'Device login failed') })
        }
      } catch { /* 继续轮询 */ }
    }, Math.max(5, Number(j.interval) || 5) * 1000)
  })

  /* ── 账号 ── */
  const createAccount = () => run('create', async () => {
    if (password.length < 6) throw new Error(t('同步密码至少 6 位', 'Password must be at least 6 characters'))
    if (password !== password2) throw new Error(t('两次输入的密码不一致', 'Passwords do not match'))
    const j = await post('/api/jtagent-one/account/create', { password })
    if (!j.ok) throw new Error(j.error || t('创建失败', 'Create failed'))
    setPassword(''); setPassword2('')
    if (j.status) setSt(j.status)
    setMsg({ ok: true, text: t(`同步账号已创建，同步码：${j.syncId}`, `Sync account created. Code: ${j.syncId}`) })
  })

  const joinAccount = () => run('join', async () => {
    if (!joinCode.trim()) throw new Error(t('请填写同步码', 'Enter the sync code'))
    if (!joinPw) throw new Error(t('请填写同步密码', 'Enter the sync password'))
    const j = await post('/api/jtagent-one/account/join', { syncId: joinCode.trim(), password: joinPw })
    if (!j.ok) throw new Error(j.error || t('加入失败', 'Join failed'))
    setJoinCode(''); setJoinPw('')
    if (j.status) setSt(j.status)
    setMsg({ ok: true, text: t('已加入同步账号，数据已同步', 'Joined and synced') })
  })

  const syncNow = () => run('sync', async () => {
    const j = await post('/api/jtagent-one/sync')
    if (j.ok) {
      const d = j.summary?.domains || {}
      const merged = Object.values(d).reduce((n: number, x: any) => n + (x.merged || 0), 0)
      setMsg({ ok: true, text: t(`同步完成：${Object.keys(d).length} 个数据域，共 ${merged} 条`, `Synced ${Object.keys(d).length} domains, ${merged} items`) })
    } else {
      throw new Error(j.error || t('同步失败', 'Sync failed'))
    }
    if (j.status) setSt(j.status)
  })

  const logout = () => run('logout', async () => {
    const j = await post('/api/jtagent-one/logout')
    if (j.status) setSt(j.status)
    setMsg({ ok: true, text: t('已退出 jtagent one（本机数据保留）', 'Signed out (local data kept)') })
  })

  const toggleAutoSync = () => run('autosync', async () => {
    const j = await post('/api/jtagent-one/settings', { autoSync: !st?.autoSync })
    if (j.status) setSt(j.status)
  })

  const toggleScope = (key: string) => run('scope', async () => {
    const next = { ...(st?.scope || {}), [key]: !(st?.scope?.[key] !== false) }
    const j = await post('/api/jtagent-one/settings', { scope: next })
    if (j.status) setSt(j.status)
  })

  const copyCode = async () => {
    try { await navigator.clipboard.writeText(st?.syncId || ''); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* ignore */ }
  }

  const loggedIn = !!st?.loggedIn
  const hasAccount = !!st?.hasAccount
  const syncingNow = busy === 'sync' || !!st?.syncing
  const summaryDomains = st?.lastSummary?.domains || {}
  const totalItems = Object.values(summaryDomains).reduce((n, x) => n + (x.merged || 0), 0)
  const domainCount = Object.keys(summaryDomains).length || 0

  const inputCls = 'w-full px-3 h-9 rounded-xl text-[12.5px] outline-none transition-shadow'
  const inputStyle: React.CSSProperties = { background: 'rgba(255,255,255,.72)', border: `1px solid ${c.border}`, color: c.text, boxShadow: 'inset 0 1px 2px rgba(28,42,70,.05)' }
  const primaryBtn = 'h-9 px-4 rounded-xl text-[12.5px] font-semibold inline-flex items-center justify-center gap-2 transition-all disabled:opacity-50 active:scale-[.98]'
  const ghostBtn = 'h-8 px-3 rounded-xl text-[11.5px] font-medium transition-colors disabled:opacity-50'

  const Hero = (
    <div className="relative overflow-hidden rounded-2xl mb-4"
      style={{
        padding: '20px 20px 18px',
        border: `1px solid ${c.border}`,
        background: [
          'radial-gradient(120% 130% at 0% 0%, rgba(96,164,238,.20), transparent 55%)',
          'radial-gradient(110% 120% at 100% 0%, rgba(150,124,224,.18), transparent 55%)',
          'radial-gradient(120% 130% at 50% 110%, rgba(90,200,164,.15), transparent 62%)',
          'linear-gradient(160deg, rgba(255,255,255,.86), rgba(255,255,255,.62))',
        ].join(','),
        boxShadow: '0 16px 40px -28px rgba(28,42,70,.45), inset 0 1px 0 rgba(255,255,255,.9)',
      }}>
      <div className="flex items-start gap-3.5">
        <OneEmblem size={44} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <div className="text-[19px] font-semibold tracking-tight leading-none" style={{ color: c.textHead }}>jtagent one</div>
            {loggedIn && hasAccount && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium"
                style={{ background: 'rgba(16,163,127,.12)', color: c.toolOk, border: '1px solid rgba(16,163,127,.25)' }}>
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: c.toolOk }} />
                {syncingNow ? t('同步中', 'Syncing') : t('已连接', 'Connected')}
              </span>
            )}
          </div>
          <div className="text-[11.5px] mt-1.5 leading-relaxed" style={{ color: c.textSecondary }}>
            {t('一个账号，同步所有。数据端到端加密后存进你自己的私有 Gist——不需要任何服务器。',
              'One account, sync everything. End-to-end encrypted into your own private Gist — no server involved.')}
          </div>
        </div>
      </div>
    </div>
  )

  return (
    <div className="animate-fade-in">
      {Hero}

      {msg && (
        <div className="rounded-xl px-3.5 py-2.5 mb-4 text-[11.5px] leading-relaxed flex items-start gap-2"
          style={{ background: msg.ok ? 'rgba(16,163,127,.10)' : 'rgba(239,68,68,.10)', color: msg.ok ? c.toolOk : c.toolErr, border: `1px solid ${msg.ok ? 'rgba(16,163,127,.22)' : 'rgba(239,68,68,.22)'}` }}>
          <svg className="w-3.5 h-3.5 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
            {msg.ok
              ? <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              : <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />}
          </svg>
          <span className="break-all">{msg.text}</span>
        </div>
      )}

      {!st && <div className="text-[12px] py-6 text-center" style={{ color: c.textMuted }}>{t('读取状态中…', 'Loading…')}</div>}

      {/* ① 未登录 */}
      {st && !loggedIn && (
        <div className="rounded-2xl p-5" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
          <div className="text-[13px] font-semibold mb-1" style={{ color: c.textHead }}>{t('登录 GitHub 账号', 'Sign in with GitHub')}</div>
          <div className="text-[11.5px] mb-4 leading-relaxed" style={{ color: c.textTertiary }}>
            {t('登录只用于读写你自己的 Gist 存储，不经过任何第三方服务器。', 'Login is only used to access your own Gist storage — nothing goes through a third-party server.')}
          </div>

          {st.ghCliAvailable && (
            <button type="button" onClick={loginGhCli} disabled={!!busy}
              className={`${primaryBtn} w-full mb-2.5`}
              style={{ background: c.accent, color: c.accentText, boxShadow: '0 10px 24px -14px rgba(0,0,0,.55)' }}>
              {busy === 'ghcli'
                ? <span className="w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin" />
                : <GitHubMark size={16} />}
              {t('使用 GitHub 账号登录', 'Continue with GitHub')}
              {st.ghCliAvailable && <span className="text-[10px] font-normal opacity-70 ml-1">· {t('本机 gh CLI', 'local gh CLI')}</span>}
            </button>
          )}

          {!st.ghCliAvailable && (
            <button type="button" onClick={() => setShowAlt(true)} disabled={!!busy}
              className={`${primaryBtn} w-full mb-2.5`}
              style={{ background: c.accent, color: c.accentText, boxShadow: '0 10px 24px -14px rgba(0,0,0,.55)' }}>
              <GitHubMark size={16} />
              {t('使用 GitHub 账号登录', 'Continue with GitHub')}
            </button>
          )}

          <button type="button" onClick={() => setShowAlt(v => !v)}
            className="w-full text-[11px] py-1 transition-colors"
            style={{ color: c.textTertiary }}>
            {showAlt ? t('收起其他登录方式', 'Hide other sign-in options') : t('其他登录方式：设备码 / 访问令牌', 'Other sign-in options: device code / token')}
          </button>

          {showAlt && (
            <div className="mt-3 pt-3 space-y-3" style={{ borderTop: `1px solid ${c.borderLight}` }}>
              <div>
                <div className="text-[11px] font-medium mb-1.5" style={{ color: c.textSecondary }}>{t('设备码登录（GitHub Device Flow）', 'Device code (GitHub Device Flow)')}</div>
                <div className="flex gap-2">
                  <input value={clientId} onChange={e => setClientId(e.target.value)}
                    placeholder={t('GitHub OAuth App Client ID', 'GitHub OAuth App Client ID')}
                    className={inputCls} style={inputStyle} />
                  <button type="button" onClick={startDevice} disabled={!!busy || !clientId.trim()}
                    className="h-9 px-3.5 rounded-xl text-[12px] font-medium shrink-0 disabled:opacity-50"
                    style={{ background: c.bgInput, color: c.textSecondary, border: `1px solid ${c.border}` }}>
                    {busy === 'device' ? '…' : t('获取设备码', 'Get code')}
                  </button>
                </div>
                <div className="text-[10.5px] mt-1.5 leading-relaxed" style={{ color: c.textMuted }}>
                  {t('到 github.com/settings/developers 新建 OAuth App 并勾选 Enable Device Flow，把 Client ID 填这里（只需一次）。',
                    'Create an OAuth App at github.com/settings/developers, enable Device Flow, paste the Client ID here (one time).')}
                </div>
              </div>
              {device && (
                <div className="rounded-xl p-3.5 text-center" style={{ background: 'rgba(96,164,238,.08)', border: '1px solid rgba(96,164,238,.25)' }}>
                  <div className="text-[10.5px] mb-1.5" style={{ color: c.textSecondary }}>{t('在浏览器打开下面地址，输入一次性代码', 'Open the URL and enter this code')}</div>
                  <div className="text-[24px] font-bold tracking-[0.18em] font-mono mb-1.5" style={{ color: c.textHead }}>{device.user_code}</div>
                  <a href={device.verification_uri} target="_blank" rel="noreferrer" className="text-[11.5px] underline" style={{ color: '#2f6fed' }}>{device.verification_uri}</a>
                  <div className="text-[10.5px] mt-2" style={{ color: c.textMuted }}>{t('等待授权中…授权后自动完成登录', 'Waiting for authorization…')}</div>
                </div>
              )}
              <div>
                <div className="text-[11px] font-medium mb-1.5" style={{ color: c.textSecondary }}>{t('粘贴 GitHub 个人访问令牌（需 gist 权限）', 'Paste a GitHub token (gist scope)')}</div>
                <div className="flex gap-2">
                  <input type="password" value={pat} onChange={e => setPat(e.target.value)}
                    placeholder="ghp_… / github_pat_…"
                    className={inputCls} style={inputStyle} />
                  <button type="button" onClick={loginPat} disabled={!!busy || !pat.trim()}
                    className="h-9 px-3.5 rounded-xl text-[12px] font-medium shrink-0 disabled:opacity-50"
                    style={{ background: c.bgInput, color: c.textSecondary, border: `1px solid ${c.border}` }}>
                    {busy === 'pat' ? '…' : t('登录', 'Sign in')}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ② 已登录，未建同步账号 */}
      {loggedIn && !hasAccount && (
        <>
          <div className="rounded-2xl p-4 mb-3 flex items-center gap-3" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
            <Avatar url={st?.account?.avatarUrl} login={st?.account?.login} size={40} />
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold truncate" style={{ color: c.textHead }}>@{st?.account?.login}</div>
              <div className="text-[10.5px] mt-0.5" style={{ color: c.textTertiary }}>{t('已登录 GitHub · 下一步：创建或加入同步账号', 'Signed in to GitHub · Next: create or join a sync account')}</div>
            </div>
            <button type="button" onClick={logout} disabled={!!busy} className={ghostBtn} style={{ color: c.textTertiary }}>{t('退出登录', 'Sign out')}</button>
          </div>

          <div className="rounded-2xl p-5" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
            {/* 分段控制 */}
            <div className="relative flex p-1 rounded-xl mb-4" style={{ background: c.bgInput, border: `1px solid ${c.borderLight}` }}>
              {([['create', t('创建同步账号', 'Create account')], ['join', t('加入已有账号', 'Join account')]] as const).map(([id, label]) => (
                <button key={id} type="button" onClick={() => setMode(id)}
                  className="relative z-10 flex-1 h-8 rounded-lg text-[12px] font-medium transition-all"
                  style={{
                    background: mode === id ? 'rgba(255,255,255,.95)' : 'transparent',
                    color: mode === id ? c.textHead : c.textTertiary,
                    boxShadow: mode === id ? '0 2px 8px -2px rgba(28,42,70,.18)' : 'none',
                  }}>{label}</button>
              ))}
            </div>

            {mode === 'create' ? (
              <>
                <div className="text-[11.5px] mb-3 leading-relaxed" style={{ color: c.textTertiary }}>
                  {t('设置一个同步密码：数据会用它加密后存入你的私有 Gist；其他设备输入「同步码 + 密码」即可加入。',
                    'Set a sync password. Data is encrypted with it into your private Gist; other devices join with the sync code + password.')}
                </div>
                <div className="space-y-2.5">
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)}
                    placeholder={t('同步密码（至少 6 位）', 'Sync password (6+ chars)')}
                    className={inputCls} style={inputStyle} />
                  <input type="password" value={password2} onChange={e => setPassword2(e.target.value)}
                    placeholder={t('再输一次同步密码', 'Repeat sync password')}
                    className={inputCls} style={inputStyle} />
                  <button type="button" onClick={createAccount} disabled={!!busy || password.length < 6 || password !== password2}
                    className={`${primaryBtn} w-full`}
                    style={{ background: c.accent, color: c.accentText }}>
                    {busy === 'create' ? <span className="w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin" /> : null}
                    {t('创建并开始同步', 'Create & start syncing')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="text-[11.5px] mb-3 leading-relaxed" style={{ color: c.textTertiary }}>
                  {t('在另一台设备上「创建同步账号」后拿到的同步码，连同同步密码一起填在这里。',
                    'Enter the sync code from the device that created the account, together with its sync password.')}
                </div>
                <div className="space-y-2.5">
                  <input value={joinCode} onChange={e => setJoinCode(e.target.value)}
                    placeholder="JT1-XXXX-XXXX-XXXX-XXXX"
                    className={`${inputCls} font-mono tracking-wider`} style={inputStyle} />
                  <input type="password" value={joinPw} onChange={e => setJoinPw(e.target.value)}
                    placeholder={t('同步密码', 'Sync password')}
                    className={inputCls} style={inputStyle} />
                  <button type="button" onClick={joinAccount} disabled={!!busy || !joinCode.trim() || !joinPw}
                    className={`${primaryBtn} w-full`}
                    style={{ background: c.accent, color: c.accentText }}>
                    {busy === 'join' ? <span className="w-3.5 h-3.5 rounded-full border-2 border-current border-t-transparent animate-spin" /> : null}
                    {t('加入并同步', 'Join & sync')}
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {/* ③ 已登录 + 有同步账号 */}
      {loggedIn && hasAccount && (
        <>
          {/* 账号资料卡 */}
          <div className="rounded-2xl p-4 mb-3" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}`, boxShadow: '0 10px 30px -24px rgba(28,42,70,.4)' }}>
            <div className="flex items-center gap-3">
              <Avatar url={st?.account?.avatarUrl} login={st?.account?.login} size={44} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="text-[14px] font-semibold truncate" style={{ color: c.textHead }}>@{st?.account?.login}</span>
                  <GitHubMark size={13} />
                </div>
                <div className="text-[10.5px] mt-0.5 truncate" style={{ color: c.textTertiary }}>
                  {st?.deviceName || '—'} · {t('上次同步', 'Last sync')} {fmtTime(st?.lastSyncAt || 0)}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button type="button" onClick={syncNow} disabled={!!busy || syncingNow}
                  className="h-8 px-3 rounded-xl text-[11.5px] font-semibold inline-flex items-center gap-1.5 disabled:opacity-60 active:scale-[.98] transition-all shrink-0"
                  style={{ background: c.accent, color: c.accentText }}>
                  <svg className={`w-3.5 h-3.5 ${syncingNow ? 'animate-spin' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  {syncingNow ? t('同步中', 'Syncing') : t('立即同步', 'Sync now')}
                </button>
                <button type="button" onClick={logout} disabled={!!busy}
                  className="h-8 px-2.5 rounded-xl text-[11px] font-medium transition-colors disabled:opacity-50"
                  style={{ color: c.textTertiary }}
                  onMouseEnter={e => { e.currentTarget.style.background = c.bgHover; e.currentTarget.style.color = c.toolErr }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = c.textTertiary }}>
                  {t('退出', 'Sign out')}
                </button>
              </div>
            </div>

            {st?.lastError && (
              <div className="mt-2.5 text-[10.5px] rounded-lg px-2.5 py-1.5" style={{ background: 'rgba(239,68,68,.08)', color: c.toolErr }}>
                {t('上次同步失败', 'Last sync failed')}: {st.lastError}
              </div>
            )}
          </div>

          {/* 同步码票券 */}
          <div className="relative overflow-hidden rounded-2xl p-4 mb-3"
            style={{ background: 'linear-gradient(135deg, rgba(96,164,238,.10), rgba(150,124,224,.10) 55%, rgba(90,200,164,.10))', border: `1px dashed ${c.border}` }}>
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="text-[11px] font-semibold tracking-wide uppercase" style={{ color: c.textTertiary }}>{t('同步码', 'Sync code')}</div>
              <div className="text-[10.5px]" style={{ color: c.textMuted }}>{t('在另一台设备输入它 + 同步密码即可加入', 'Enter it + your sync password on another device')}</div>
            </div>
            <div className="flex items-center gap-2">
              <code className="flex-1 min-w-0 text-[15px] font-mono font-semibold tracking-[0.08em] select-all truncate" style={{ color: c.textHead }}>{st?.syncId}</code>
              <button type="button" onClick={copyCode}
                className="h-8 px-3 rounded-xl text-[11.5px] font-medium shrink-0 inline-flex items-center gap-1.5 transition-all active:scale-[.97]"
                style={{ background: copied ? 'rgba(16,163,127,.12)' : 'rgba(255,255,255,.8)', color: copied ? c.toolOk : c.textSecondary, border: `1px solid ${copied ? 'rgba(16,163,127,.3)' : c.border}` }}>
                {copied
                  ? <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>
                  : <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>}
                {copied ? t('已复制', 'Copied') : t('复制', 'Copy')}
              </button>
            </div>
          </div>

          {/* 统计数字 */}
          <div className="grid grid-cols-3 gap-2 mb-3">
            {[
              { n: domainCount || '—', l: t('数据域', 'Domains') },
              { n: totalItems || '—', l: t('已同步条目', 'Items synced') },
              { n: fmtTime(st?.lastSyncAt || 0), l: t('上次同步', 'Last sync') },
            ].map((x, i) => (
              <div key={i} className="rounded-2xl px-3 py-3 text-center" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
                <div className="text-[16px] font-semibold tracking-tight leading-none" style={{ color: c.textHead }}>{x.n}</div>
                <div className="text-[10px] mt-1.5" style={{ color: c.textTertiary }}>{x.l}</div>
              </div>
            ))}
          </div>

          {/* 自动同步 + 范围 */}
          <div className="rounded-2xl p-4" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
            <div className="flex items-center justify-between mb-3.5">
              <div>
                <div className="text-[12.5px] font-semibold" style={{ color: c.textHead }}>{t('自动同步', 'Auto sync')}</div>
                <div className="text-[10.5px] mt-0.5" style={{ color: c.textTertiary }}>{t('改动后 4 秒上传 · 每 60 秒拉取', 'Upload 4s after changes · pull every 60s')}</div>
              </div>
              <button type="button" onClick={toggleAutoSync} disabled={!!busy} role="switch" aria-checked={st?.autoSync !== false}
                className="relative w-11 h-6 rounded-full transition-colors shrink-0 disabled:opacity-50"
                style={{ background: st?.autoSync !== false ? c.accent : c.border }}>
                <span className="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all" style={{ left: st?.autoSync !== false ? 22 : 2, boxShadow: '0 1px 4px rgba(0,0,0,.25)' }} />
              </button>
            </div>

            <div className="text-[11px] font-semibold mb-2" style={{ color: c.textTertiary }}>{t('同步范围', 'Sync scope')}</div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
              {SCOPE_META.map(s => {
                const on = st?.scope?.[s.key] !== false
                return (
                  <button key={s.key} type="button" onClick={() => toggleScope(s.key)} disabled={!!busy}
                    className="flex items-center gap-2 px-2.5 py-2 rounded-xl text-[11px] text-left transition-all disabled:opacity-60"
                    style={{
                      background: on ? 'rgba(16,163,127,.08)' : 'rgba(255,255,255,.5)',
                      color: on ? c.textHead : c.textMuted,
                      border: `1px solid ${on ? 'rgba(16,163,127,.25)' : c.borderLight}`,
                    }}>
                    <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7} style={{ color: on ? c.toolOk : c.textMuted }}>
                      <path strokeLinecap="round" strokeLinejoin="round" d={s.icon} />
                    </svg>
                    <span className="truncate flex-1">{lang === 'en' ? s.en : s.zh}</span>
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: on ? c.toolOk : 'transparent', border: on ? 'none' : `1px solid ${c.border}` }} />
                  </button>
                )
              })}
            </div>
          </div>

          {st?.lastSummary?.domains && (
            <div className="mt-3 text-[10.5px] leading-relaxed" style={{ color: c.textMuted }}>
              {t('上次结果', 'Last result')}:{' '}
              {Object.entries(st.lastSummary.domains).filter(([, v]) => v.merged > 0).map(([k, v]) => `${k} ${v.merged}`).join(' · ') || '—'}
              {st.lastSummary.conflicts ? ` · ${t('冲突', 'conflicts')} ${st.lastSummary.conflicts}` : ''}
            </div>
          )}
        </>
      )}
    </div>
  )
}
