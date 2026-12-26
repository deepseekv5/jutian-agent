import { useCallback, useEffect, useRef, useState } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { fetchCompat } from '../api'

/**
 * jtagent one — 零服务器账号同步（v19.3.0）
 *
 * 账号 = GitHub 账号；存储 = 用户自己的私有 Gist；数据用同步密码端到端加密。
 * 这里只管界面：登录（gh CLI / 设备码 / PAT）、创建/加入同步账号、状态、范围、立即同步、退出。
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

const SCOPE_LABELS: [string, string, string][] = [
  ['settings', '设置与密钥', 'Settings & keys'],
  ['sessions', '会话', 'Sessions'],
  ['memories', '长期记忆', 'Memories'],
  ['kb', '知识库', 'Knowledge base'],
  ['skills', '技能', 'Skills'],
  ['tasks', '定时任务', 'Scheduled tasks'],
  ['todos', '待办', 'Todos'],
  ['personas', 'AI 角色', 'Personas'],
  ['mcp', 'MCP 服务', 'MCP servers'],
  ['extensions', '扩展', 'Extensions'],
  ['localkv', '界面偏好（localStorage）', 'UI prefs (localStorage)'],
]

function fmtTime(ts: number): string {
  if (!ts) return '—'
  try {
    const d = new Date(ts)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  } catch { return '—' }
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
  const [device, setDevice] = useState<{ user_code: string; verification_uri: string; device_code: string; interval: number } | null>(null)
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

  const card = (children: React.ReactNode, style?: React.CSSProperties) => (
    <div className="rounded-xl p-3 mb-3" style={{ background: c.bgInput, border: `1px solid ${c.borderLight}`, ...style }}>{children}</div>
  )
  const btn = (label: string, onClick: () => void, opts?: { primary?: boolean; disabled?: boolean; small?: boolean }) => (
    <button type="button" onClick={onClick} disabled={!!opts?.disabled}
      className={`${opts?.small ? 'h-7 px-2.5 text-[11px]' : 'h-8 px-3 text-[12px]'} rounded-lg font-medium disabled:opacity-50 shrink-0`}
      style={opts?.primary
        ? { background: c.accent, color: '#fff' }
        : { background: c.bgCard, color: c.textSecondary, border: `1px solid ${c.border}` }}>
      {label}
    </button>
  )
  const input = (value: string, onChange: (v: string) => void, placeholder: string, type = 'text') => (
    <input type={type} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder}
      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-[12px] outline-none"
      style={{ background: c.bgCard, border: `1px solid ${c.border}`, color: c.text }} />
  )

  const loggedIn = !!st?.loggedIn
  const hasAccount = !!st?.hasAccount

  return (
    <div>
      <div className="mb-3">
        <div className="text-[13px] font-semibold" style={{ color: c.textHead }}>jtagent one</div>
        <div className="text-[11px] mt-0.5 leading-relaxed" style={{ color: c.textTertiary }}>
          {t('一个账号同步所有：用 GitHub 账号登录，数据经同步密码端到端加密后存到你自己的私有 Gist——不需要任何服务器。',
            'One account syncs everything: sign in with GitHub; data is end-to-end encrypted and stored in your own private Gist — no server needed.')}
        </div>
      </div>

      {msg && (
        <div className="rounded-lg px-3 py-2 mb-3 text-[11.5px] leading-relaxed"
          style={{ background: msg.ok ? 'rgba(16,163,127,.10)' : 'rgba(239,68,68,.10)', color: msg.ok ? c.accent : '#d1495b', border: `1px solid ${msg.ok ? 'rgba(16,163,127,.25)' : 'rgba(239,68,68,.25)'}` }}>
          {msg.text}
        </div>
      )}

      {!st && <div className="text-[11.5px]" style={{ color: c.textMuted }}>{t('读取状态中…', 'Loading…')}</div>}

      {/* ① 未登录：GitHub 登录 */}
      {st && !loggedIn && (
        <>
          {card(<>
            <div className="text-[12.5px] font-medium mb-1" style={{ color: c.textHead }}>{t('第 1 步：登录 GitHub 账号', 'Step 1: Sign in with GitHub')}</div>
            <div className="text-[11px] mb-2.5 leading-relaxed" style={{ color: c.textTertiary }}>
              {t('登录只用于访问你自己的 Gist 存储，不经过任何第三方服务器。', 'Login is only used to access your own Gist storage; nothing goes through a third-party server.')}
            </div>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {st.ghCliAvailable && btn(t('使用本机 gh CLI 一键登录', 'Use local gh CLI'), loginGhCli, { primary: true, disabled: busy === 'ghcli' })}
            </div>
            <div className="flex items-center gap-1.5 mb-1.5">
              {input(clientId, setClientId, t('GitHub OAuth App Client ID（设备码登录用）', 'GitHub OAuth App Client ID (device flow)'))}
              {btn(busy === 'device' ? '…' : t('设备码登录', 'Device login'), startDevice, { disabled: !!busy || !clientId.trim() })}
            </div>
            <div className="text-[10.5px] mb-2.5 leading-relaxed" style={{ color: c.textMuted }}>
              {t('没有 Client ID？到 github.com/settings/developers → New OAuth App，勾选 Enable Device Flow，把 Client ID 填这里（只需一次）。',
                'No Client ID? Create an OAuth App at github.com/settings/developers, enable Device Flow, and paste the Client ID here (one time).')}
            </div>
            {device && (
              <div className="rounded-lg p-2.5 mb-2" style={{ background: c.bgCard, border: `1px solid ${c.border}` }}>
                <div className="text-[11px] mb-1" style={{ color: c.textSecondary }}>{t('在浏览器打开下面的地址，输入一次性代码：', 'Open the URL and enter this one-time code:')}</div>
                <div className="flex items-center gap-2 mb-1.5">
                  <code className="text-[16px] font-bold tracking-widest" style={{ color: c.accent }}>{device.user_code}</code>
                  <a href={device.verification_uri} target="_blank" rel="noreferrer" className="text-[11px] underline" style={{ color: c.accent }}>{device.verification_uri}</a>
                </div>
                <div className="text-[10.5px]" style={{ color: c.textMuted }}>{t('等待授权中…授权后会自动完成登录', 'Waiting for authorization…')}</div>
              </div>
            )}
            <div className="flex items-center gap-1.5 mt-2">
              {input(pat, setPat, t('或粘贴 GitHub 个人访问令牌（需 gist 权限）', 'Or paste a GitHub token (gist scope)'), 'password')}
              {btn(busy === 'pat' ? '…' : t('PAT 登录', 'Use PAT'), loginPat, { disabled: !!busy || !pat.trim() })}
            </div>
          </>, { background: c.bgCard })}</>
      )}

      {/* ② 已登录、未建同步账号 */}
      {loggedIn && !hasAccount && (
        <>
          {card(<div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium" style={{ color: c.textHead }}>@{st?.account?.login}</div>
              <div className="text-[10.5px] mt-0.5" style={{ color: c.textTertiary }}>{t('已登录 GitHub', 'Signed in to GitHub')}</div>
            </div>
            {btn(t('退出登录', 'Sign out'), logout, { small: true, disabled: !!busy })}
          </div>)}

          {card(<>
            <div className="text-[12.5px] font-medium mb-1" style={{ color: c.textHead }}>{t('第 2 步：创建同步账号', 'Step 2: Create a sync account')}</div>
            <div className="text-[11px] mb-2" style={{ color: c.textTertiary }}>{t('设置一个同步密码，数据会用它加密后存入你的私有 Gist；其他设备输入「同步码 + 密码」即可加入。', 'Set a sync password. Data is encrypted with it and stored in your private Gist; other devices join with the sync code + password.')}</div>
            <div className="flex flex-wrap gap-1.5 mb-1.5">
              {input(password, setPassword, t('同步密码（至少 6 位）', 'Sync password (6+ chars)'), 'password')}
              {input(password2, setPassword2, t('再输一次', 'Repeat password'), 'password')}
              {btn(busy === 'create' ? '…' : t('创建同步账号', 'Create'), createAccount, { primary: true, disabled: !!busy || password.length < 6 })}
            </div>
          </>)}

          {card(<>
            <div className="text-[12.5px] font-medium mb-1" style={{ color: c.textHead }}>{t('已有同步账号？加入它', 'Already have one? Join it')}</div>
            <div className="flex flex-wrap gap-1.5">
              {input(joinCode, setJoinCode, 'JT1-XXXX-XXXX-XXXX-XXXX')}
              {input(joinPw, setJoinPw, t('同步密码', 'Sync password'), 'password')}
              {btn(busy === 'join' ? '…' : t('加入账号', 'Join'), joinAccount, { disabled: !!busy || !joinCode.trim() || !joinPw })}
            </div>
          </>)}
        </>
      )}

      {/* ③ 已登录 + 有同步账号 */}
      {loggedIn && hasAccount && (
        <>
          {card(<>
            <div className="flex items-center justify-between gap-2 mb-2">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium" style={{ color: c.textHead }}>@{st?.account?.login} · {t('已同步账号', 'Sync account')}</div>
                <div className="text-[10.5px] mt-0.5" style={{ color: c.textTertiary }}>{t('设备', 'Device')}: {st?.deviceName || '—'}</div>
              </div>
              <div className="flex gap-1.5 shrink-0">
                {btn(busy === 'sync' || st?.syncing ? t('同步中…', 'Syncing…') : t('立即同步', 'Sync now'), syncNow, { primary: true, disabled: !!busy || !!st?.syncing })}
                {btn(t('退出账号', 'Sign out'), logout, { small: true, disabled: !!busy })}
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[10.5px]" style={{ color: c.textTertiary }}>{t('同步码（其他设备登录用）', 'Sync code (for other devices)')}</span>
              <code className="text-[11.5px] font-mono px-1.5 py-0.5 rounded" style={{ background: c.bgCard, color: c.textSecondary }}>{st?.syncId}</code>
              {btn(copied ? t('已复制', 'Copied') : t('复制', 'Copy'), copyCode, { small: true })}
            </div>
            <div className="text-[10.5px] mt-1.5" style={{ color: c.textMuted }}>
              {t('上次同步', 'Last sync')}: {fmtTime(st?.lastSyncAt || 0)}
              {st?.lastError ? ` · ${t('上次失败', 'Last error')}: ${st.lastError}` : ''}
            </div>
          </>)}

          {card(<>
            <div className="flex items-center justify-between mb-2">
              <div>
                <div className="text-[12px] font-medium" style={{ color: c.textHead }}>{t('自动同步', 'Auto sync')}</div>
                <div className="text-[10.5px] mt-0.5" style={{ color: c.textTertiary }}>{t('本地改动后 4 秒防抖上传 + 每 60 秒拉取', 'Debounced 4s after local changes + pull every 60s')}</div>
              </div>
              <button type="button" onClick={toggleAutoSync} disabled={!!busy} role="switch" aria-checked={st?.autoSync !== false}
                className="relative w-10 h-6 rounded-full transition-colors shrink-0 disabled:opacity-50"
                style={{ background: st?.autoSync !== false ? c.accent : c.border }}>
                <span className="absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all" style={{ left: st?.autoSync !== false ? 18 : 2 }} />
              </button>
            </div>
            <div className="text-[11px] font-medium mb-1.5" style={{ color: c.textTertiary }}>{t('同步范围', 'Sync scope')}</div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
              {SCOPE_LABELS.map(([key, zh, en]) => {
                const on = st?.scope?.[key] !== false
                return (
                  <button key={key} type="button" onClick={() => toggleScope(key)} disabled={!!busy}
                    className="flex items-center gap-1.5 px-2 py-1.5 rounded-lg text-[11px] text-left disabled:opacity-60"
                    style={{ background: on ? `${c.accent}14` : c.bgCard, color: on ? c.accent : c.textTertiary, border: `1px solid ${on ? `${c.accent}40` : c.borderLight}` }}>
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: on ? c.accent : c.textMuted }} />
                    {lang === 'en' ? en : zh}
                  </button>
                )
              })}
            </div>
          </>)}

          {st?.lastSummary?.domains && (
            <div className="text-[10.5px] leading-relaxed" style={{ color: c.textMuted }}>
              {t('上次结果', 'Last result')}:{' '}
              {Object.entries(st.lastSummary.domains).map(([k, v]) => `${k} ${v.merged}`).join(' · ')}
              {st.lastSummary.conflicts ? ` · ${t('冲突', 'conflicts')} ${st.lastSummary.conflicts}` : ''}
            </div>
          )}
        </>
      )}
    </div>
  )
}
