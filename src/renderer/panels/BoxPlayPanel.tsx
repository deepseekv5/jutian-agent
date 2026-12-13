import { useCallback, useEffect, useMemo, useState } from 'react'
import PageShell from '../app/PageShell'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { fetchCompat } from '../api'
import type { Settings } from '../types'

/**
 * BoxPlay 工作流面板（v19.2.0）
 *
 * 把一个完整的 BoxPlay 创作闭环搬进应用：
 *   接入项目 → 构建检查 → 本地预览 → 上传私有版 → 发布
 * 每个环节都直连 boxplay MCP（mcp__boxplay__*），AI 与面板走同一批工具。
 * 面板同时展示 CLI/账号/技能/MCP 的预装状态，缺什么一键补。
 */

interface CliState { found: boolean; path: string; version: string; authenticated: boolean; site: string; deviceId: string }
interface ProjectState { dir: string; exists: boolean; hasBoxplayJson: boolean; hasPackageJson: boolean; name: string; workId: string; buildScript: string; hasDist: boolean; entry: string }
interface StatusState {
  ok?: boolean
  cli?: CliState
  project?: ProjectState
  skills?: { installed: string[]; missing: string[]; source: boolean }
  mcp?: { enabled: boolean; running: boolean; toolCount: number | null; lastError: string } | null
  errors?: string[]
  error?: string
}

const STEPS: { key: string; zh: string; en: string; tool: string; hintZh: string; hintEn: string }[] = [
  { key: 'inspect', zh: '接入检测', en: 'Inspect', tool: 'inspect_project', hintZh: '识别构建命令、产物目录与推荐配置', hintEn: 'Detect build command, output dir and config' },
  { key: 'check', zh: '构建检查', en: 'Check build', tool: 'check_build', hintZh: '校验产物、清单与平台能力声明', hintEn: 'Validate output, manifest and capabilities' },
  { key: 'preview', zh: '本地预览', en: 'Preview', tool: 'start_preview', hintZh: '起本地预览服务器，可直接玩', hintEn: 'Start a local preview server' },
  { key: 'upload', zh: '上传私有版', en: 'Upload', tool: 'prepare_upload', hintZh: '生成私有版本与审核链接', hintEn: 'Prepare a private build with approval link' },
  { key: 'cover', zh: '生成封面', en: 'Cover', tool: 'generate_cover', hintZh: '为商店页生成压缩封面图', hintEn: 'Generate a compressed storefront cover' },
]

export default function BoxPlayPanel({ onClose, settings }: { onClose: () => void; settings: Settings }) {
  const { c } = useTheme()
  const { lang } = useLanguage()
  const t = useCallback((zh: string, en: string) => (lang === 'en' ? en : zh), [lang])
  const [st, setSt] = useState<StatusState | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [log, setLog] = useState<{ at: string; ok: boolean; text: string }[]>([])
  const [tools, setTools] = useState<{ name: string; description: string }[]>([])
  const [previewId, setPreviewId] = useState('')
  const workDir = settings.workDir || ''

  const pushLog = useCallback((ok: boolean, text: string) => {
    const at = new Date().toTimeString().slice(0, 8)
    setLog(prev => [{ at, ok, text: text.slice(0, 1200) }, ...prev].slice(0, 30))
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const r = await fetchCompat('/api/boxplay/status' + (workDir ? `?dir=${encodeURIComponent(workDir)}` : ''))
      const j = await r.json()
      setSt(j)
    } catch (e: any) { setSt({ ok: false, error: e?.message || String(e) }) }
    setLoading(false)
  }, [workDir])

  const loadTools = useCallback(async (force = false) => {
    try {
      const r = await fetchCompat('/api/mcp/tools' + (force ? '?refresh=1' : ''))
      const j = await r.json()
      const list = (j.tools || []).filter((x: any) => String(x.name).startsWith('mcp__boxplay__'))
      setTools(list.map((x: any) => ({ name: String(x.name).replace('mcp__boxplay__', ''), description: String(x.description || '') })))
    } catch { /* MCP 未就绪时留空 */ }
  }, [])

  useEffect(() => { void refresh(); void loadTools() }, [refresh, loadTools])

  const callMcp = useCallback(async (tool: string, args: Record<string, unknown>) => {
    setBusy(tool)
    try {
      const r = await fetchCompat('/api/tools/execute', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `mcp__boxplay__${tool}`, args }),
      })
      const j = await r.json()
      const ok = !!j.success
      const text = String(j.output || j.error || (ok ? t('完成', 'Done') : t('失败', 'Failed')))
      pushLog(ok, `${tool}\n${text}`)
      // start_preview / prepare_upload 会返回 id，记下来供停止/查状态
      if (ok && (tool === 'start_preview' || tool === 'prepare_upload')) {
        const m = text.match(/"id"\s*:\s*"([^"]+)"/) || text.match(/\bid\s*[:=]\s*([A-Za-z0-9_-]+)/)
        if (m) setPreviewId(m[1])
      }
      if (ok) { void refresh(); void loadTools(true) }
      return ok
    } catch (e: any) {
      pushLog(false, `${tool}\n${e?.message || e}`)
      return false
    } finally { setBusy('') }
  }, [pushLog, refresh, loadTools, t])

  const provision = useCallback(async () => {
    setBusy('provision')
    try {
      const r = await fetchCompat('/api/boxplay/provision', { method: 'POST' })
      const j = await r.json()
      pushLog(!!j.ok, t('预装 BoxPlay 集成\n', 'Provision BoxPlay\n') + JSON.stringify(j, null, 2))
      await refresh(); await loadTools(true)
    } catch (e: any) { pushLog(false, String(e?.message || e)) }
    setBusy('')
  }, [pushLog, refresh, loadTools, t])

  const cli = st?.cli
  const proj = st?.project
  const skills = st?.skills
  const mcpInfo = st?.mcp
  const ready = !!cli?.found && !!mcpInfo?.enabled
  const chip = (ok: boolean, label: string) => (
    <span key={label} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px]"
      style={{ background: ok ? 'rgba(16,163,127,.12)' : c.bgInput, color: ok ? c.accent : c.textTertiary, border: `1px solid ${ok ? 'rgba(16,163,127,.25)' : c.borderLight}` }}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: ok ? '#10a37f' : '#a1a1a6' }} />
      {label}
    </span>
  )

  const actions = useMemo(() => [
    { key: 'check', label: t('检查构建', 'Check build'), run: () => callMcp('check_build', { path: workDir || undefined }) },
    { key: 'preview', label: t('启动预览', 'Start preview'), run: () => callMcp('start_preview', { path: workDir || undefined }) },
    { key: 'stop', label: t('停止预览', 'Stop preview'), run: () => callMcp('stop_preview', { id: previewId || '' }) },
    { key: 'upload', label: t('上传私有版', 'Upload private'), run: () => callMcp('prepare_upload', { path: workDir || undefined }) },
    { key: 'cover', label: t('生成封面', 'Generate cover'), run: () => callMcp('generate_cover', { path: workDir || undefined }) },
    { key: 'voxa', label: t('Voxa 资产搜索', 'Search Voxa'), run: () => callMcp('search_voxa_assets', { search: '', limit: 8 }) },
  ], [t, callMcp, workDir, previewId])

  return (
    <PageShell onClose={onClose} title="BoxPlay"
      description={t('浏览器游戏工作流：接入项目 · 构建检查 · 本地预览 · 上传发布', 'Browser game workflow: inspect · check · preview · upload')}
      icon="M4 5h16v14H4z M4 9h16 M9 9v10"
      actions={
        <>
          <button onClick={provision} disabled={!!busy}
            className="h-7 px-2.5 rounded-lg text-[11px] font-medium disabled:opacity-50"
            style={{ background: c.accent, color: '#fff' }}>
            {busy === 'provision' ? t('预装中…', 'Provisioning…') : t('预装 / 修复', 'Provision')}
          </button>
          <button onClick={() => { void refresh(); void loadTools(true) }} disabled={loading}
            className="h-7 px-2.5 rounded-lg text-[11px] disabled:opacity-50"
            style={{ background: c.bgInput, color: c.textSecondary, border: `1px solid ${c.border}` }}>
            {loading ? t('检测中…', 'Checking…') : t('重新检测', 'Refresh')}
          </button>
        </>
      }>
      <div className="h-full overflow-y-auto scrollbar-thin p-4 space-y-3">
        {/* 状态条 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {chip(!!cli?.found, cli?.found ? `CLI ${cli.version || ''}` : t('未检测到 CLI', 'CLI missing'))}
          {chip(!!cli?.authenticated, cli?.authenticated ? t('已登录', 'Signed in') : t('未登录', 'Signed out'))}
          {chip(!!mcpInfo?.enabled, mcpInfo?.enabled ? t('MCP 已接入', 'MCP linked') : t('MCP 未接入', 'MCP not linked'))}
          {chip(!!skills?.installed?.length, t(`技能 ${skills?.installed?.length || 0}/4`, `Skills ${skills?.installed?.length || 0}/4`))}
          {cli?.site && <span className="text-[10.5px]" style={{ color: c.textMuted }}>{cli.site}</span>}
          {!!mcpInfo?.toolCount && <span className="text-[10.5px]" style={{ color: c.textMuted }}>{mcpInfo.toolCount} {t('个工具', 'tools')}</span>}
        </div>
        {!ready && (
          <div className="rounded-xl p-3 text-[11.5px] leading-relaxed"
            style={{ background: 'rgba(245,158,11,.10)', color: c.textSecondary, border: '1px solid rgba(245,158,11,.28)' }}>
            {t('BoxPlay 还未完全就绪：点右上「预装 / 修复」自动补 CLI 注册、MCP 服务与四个官方技能。若本机没有 CLI，先运行 npm i -g boxplay-cli 再点一次。',
              'BoxPlay is not fully ready: click "Provision" to register the CLI, MCP server and the four official skills. If the CLI is missing, run npm i -g boxplay-cli first.')}
          </div>
        )}

        {/* 项目卡 */}
        <section className="rounded-xl p-3" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[12.5px] font-semibold" style={{ color: c.textHead }}>{t('当前项目', 'Current project')}</div>
              <div className="text-[10.5px] mt-0.5 truncate font-mono" style={{ color: c.textMuted }} title={proj?.dir || workDir || '-'}>{proj?.dir || workDir || t('（未设置工作目录）', '(no working dir)')}</div>
            </div>
            <div className="flex gap-1.5 shrink-0">
              {proj?.hasBoxplayJson ? chip(true, 'boxplay.json') : chip(false, 'boxplay.json')}
              {proj?.hasPackageJson ? chip(true, 'package.json') : chip(false, 'package.json')}
              {proj?.hasDist ? chip(true, t('产物', 'dist')) : chip(false, t('无产物', 'no dist'))}
            </div>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[10.5px]" style={{ color: c.textTertiary }}>
            <span>{t('名称', 'Name')}: {proj?.name || '-'}</span>
            <span>workId: {proj?.workId || '-'}</span>
            <span>{t('构建', 'Build')}: {proj?.buildScript || '-'}</span>
          </div>
        </section>

        {/* 工作流五步 */}
        <section>
          <div className="text-[11.5px] font-semibold mb-1.5" style={{ color: c.textSecondary }}>{t('工作流', 'Workflow')}</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
            {STEPS.map((s, i) => (
              <button key={s.key} disabled={!!busy}
                onClick={() => { void callMcp(s.tool, s.key === 'preview' || s.key === 'upload' || s.key === 'check' || s.key === 'inspect' || s.key === 'cover' ? { path: workDir || undefined } : {}) }}
                className="text-left rounded-xl p-2.5 transition-colors disabled:opacity-60"
                style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
                <div className="flex items-center gap-1.5">
                  <span className="w-4 h-4 rounded-full grid place-items-center text-[9px] font-bold" style={{ background: `${c.accent}18`, color: c.accent }}>{i + 1}</span>
                  <span className="text-[11.5px] font-medium" style={{ color: c.textHead }}>{lang === 'en' ? s.en : s.zh}</span>
                  {busy === s.tool && <span className="w-1.5 h-1.5 rounded-full animate-pulse ml-auto" style={{ background: c.accent }} />}
                </div>
                <div className="text-[10px] mt-1 leading-snug" style={{ color: c.textMuted }}>{lang === 'en' ? s.hintEn : s.hintZh}</div>
                <div className="text-[9.5px] mt-1 font-mono truncate" style={{ color: c.textTertiary }}>{s.tool}</div>
              </button>
            ))}
          </div>
        </section>

        {/* 快捷操作 */}
        <section>
          <div className="text-[11.5px] font-semibold mb-1.5" style={{ color: c.textSecondary }}>{t('快捷操作（走 boxplay MCP）', 'Quick actions (via boxplay MCP)')}</div>
          <div className="flex flex-wrap gap-1.5">
            {actions.map(a => (
              <button key={a.key} disabled={!!busy} onClick={() => { void a.run() }}
                className="h-7 px-2.5 rounded-lg text-[11px] disabled:opacity-50"
                style={{ background: c.bgInput, color: c.textSecondary, border: `1px solid ${c.borderLight}` }}>
                {busy === a.key ? '…' : a.label}
              </button>
            ))}
            {previewId && <span className="text-[10px] self-center font-mono" style={{ color: c.textMuted }}>preview: {previewId}</span>}
          </div>
        </section>

        {/* AI 预装能力 */}
        <section className="rounded-xl p-3" style={{ background: c.bgCard, border: `1px solid ${c.borderLight}` }}>
          <div className="flex items-center justify-between">
            <div className="text-[11.5px] font-semibold" style={{ color: c.textSecondary }}>
              {t('AI 预装能力', 'AI provisioned tools')} <span className="font-normal" style={{ color: c.textMuted }}>{tools.length ? `${tools.length}` : ''}</span>
            </div>
            <button onClick={() => void loadTools(true)} className="text-[10.5px]" style={{ color: c.accent }}>{t('刷新', 'Refresh')}</button>
          </div>
          {tools.length === 0 ? (
            <div className="text-[10.5px] mt-1.5 leading-relaxed" style={{ color: c.textMuted }}>
              {t('尚未取到 MCP 工具。点「预装 / 修复」注册 boxplay 服务后，这里会列出全部工具；对话里 AI 即可直接调用。',
                'No MCP tools yet. Provision the boxplay server, then every tool appears here and the AI can call them in chat.')}
            </div>
          ) : (
            <div className="mt-1.5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1">
              {tools.map(x => (
                <div key={x.name} className="rounded-lg px-2 py-1.5" style={{ background: c.bgInput }}>
                  <div className="text-[10.5px] font-mono truncate" style={{ color: c.textSecondary }} title={x.name}>{x.name}</div>
                  <div className="text-[9.5px] truncate" style={{ color: c.textMuted }} title={x.description}>{x.description}</div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 日志 */}
        {log.length > 0 && (
          <section>
            <div className="flex items-center justify-between mb-1.5">
              <div className="text-[11.5px] font-semibold" style={{ color: c.textSecondary }}>{t('执行日志', 'Activity log')}</div>
              <button onClick={() => setLog([])} className="text-[10.5px]" style={{ color: c.textTertiary }}>{t('清空', 'Clear')}</button>
            </div>
            <div className="rounded-xl p-2 max-h-[240px] overflow-y-auto scrollbar-thin space-y-1" style={{ background: c.bgInput, border: `1px solid ${c.borderLight}` }}>
              {log.map((l, i) => (
                <pre key={i} className="text-[10px] whitespace-pre-wrap break-all leading-relaxed"
                  style={{ color: l.ok ? c.textSecondary : '#d1495b' }}>[{l.at}] {l.text}</pre>
              ))}
            </div>
          </section>
        )}

        {/* 错误汇总 */}
        {!!st?.errors?.length && (
          <div className="text-[10.5px] leading-relaxed" style={{ color: c.textMuted }}>
            {st.errors.map((e, i) => <div key={i}>· {e}</div>)}
          </div>
        )}
      </div>
    </PageShell>
  )
}
