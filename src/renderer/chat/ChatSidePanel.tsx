import { useState, useRef, useEffect, useCallback, useMemo, memo, lazy, Suspense} from 'react'
// v18.9.15：三件套改走 mdLoader 懒加载（ChatSidePanel 在首屏静态链上，
// 原静态 import 会把 vendor-markdown 342KB 拖进首屏 modulepreload）
import { useMdMods } from './mdLoader'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import TerminalPanel from '../code/TerminalPanel'
const FileViewer = lazy(() => import('../code/FileViewer'))
import GitPanel from './GitPanel'
import SubAgentTracker from '../app/SubAgentTracker'
import type { Message, Settings } from '../types'
import { estimateTokens, fmtTokens } from '../utils/tokens'
import { effectiveApiKey } from '../store/storage'
import { dateTimeCN } from '../utils/datetime'
import { fetchCompat } from '../api'
import { ssePayloads } from '../../shared/sse'
import { downloadFile } from '../utils/nativeSave'

type SideTab = 'assistant' | 'review' | 'files' | 'terminal' | 'browser' | 'subagent' | 'git' | 'stats'

type Props = {
  workDir: string
  mainMessages: Message[]
  settings: Settings
  /** 受控 tab：状态在 ChatTab，边栏 Rail 的 文/端/浏/子 快捷点直接切换到对应页 */
  tab: SideTab
  onTabChange: (t: SideTab) => void
  /** v19.0：AI 通过 browser_open 指定的 URL，变化时浏览器面板自动导航 */
  browserUrl?: string
}
export type { SideTab }


/** 导出当前会话为 Markdown（纯前端，浏览器下载） */
function exportSessionMarkdown(messages: Message[]) {
  if (!messages.length) return
  const firstUser = messages.find(m => m.role === 'user')
  const title = (firstUser?.content || '对话').trim().split('\n')[0].slice(0, 40) || '对话'
  const lines: string[] = [`# ${title}`, '', `- 导出时间：${dateTimeCN()}`, `- 消息数：${messages.length}`, '', '---', '']
  for (const m of messages) {
    const who = m.role === 'user' ? '🧑 我' : m.role === 'assistant' ? '🤖 巨天' : m.role
    const ts = (m as any).created_at ? dateTimeCN((m as any).created_at) : ''
    lines.push(`## ${who}${ts ? `  ·  ${ts}` : ''}`, '')
    lines.push(m.content || '（无文本内容）')
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      lines.push('', '**工具调用：**')
      for (const tc of m.tool_calls) lines.push(`- ⚙️ \`${tc.name}\``)
    }
    lines.push('', '---', '')
  }
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' })
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  void downloadFile(`巨天agent-${title.replace(/[\\/:*?"<>|\s]+/g, '-')}-${stamp}.md`, blob)
}

/** 对话侧边面板：辅助对话 / 审查 / 文件 / 终端 / 浏览器 / 子Agent */
function ChatSidePanel({ workDir, mainMessages, settings, tab, onTabChange, browserUrl }: Props) {
  const { c } = useTheme()
  const { lang } = useLanguage()
  // 性能（v18.7.1）：流式期间 useChat 每 ~50ms flush 一次 setMessages，此前每 flush
  // 都让本组件（661 行）全量重渲染。memo 比较「长度相同的 messages」视为相等——
  // 逐字增长不再触发重渲染。「点击时读最新」的两处消费（导出 / 审查）改走 ref，
  // 保证导出与审查拿到的是点击瞬间的完整内容而非挂载快照。
  const mainMessagesRef = useRef(mainMessages)
  mainMessagesRef.current = mainMessages
  // v16.4.1：8 个 tab 挤 340px 出现常驻横向滚动条（与内容区滚动条叠加成双条）——
  // 高频 5 个留主列，其余收进「更多」下拉
  const [moreOpen, setMoreOpen] = useState(false)
  useEffect(() => {
    if (!moreOpen) return
    const close = () => setMoreOpen(false)
    window.addEventListener('click', close)
    return () => window.removeEventListener('click', close)
  }, [moreOpen])
  const MAIN_TABS: [SideTab, string, string][] = [
    ['assistant', '辅助', 'Assist'],
    ['files', '文件', 'Files'],
    ['terminal', '终端', 'Shell'],
    ['subagent', '子Agent', 'Agents'],
    ['git', 'Git', 'Git'],
  ]
  const MORE_TABS: [SideTab, string, string][] = [
    ['review', '审查', 'Review'],
    ['browser', '浏览器', 'Browser'],
    ['stats', '统计', 'Stats'],
  ]
  const inMore = MORE_TABS.some(([id]) => id === tab)

  return (
    <div className="h-full flex flex-col min-h-0 border-l glass" style={{ borderColor: c.borderLight }}>
      {/* 面板标签：主列 + 更多 */}
      <div className="h-9 flex items-center gap-0.5 px-2 border-b shrink-0 whitespace-nowrap" style={{ borderColor: c.borderLight }}>
        <button
          onClick={() => exportSessionMarkdown(mainMessagesRef.current)}
          title="导出当前对话为 Markdown"
          className="mr-1 w-6 h-6 rounded-md grid place-items-center transition-colors"
          style={{ color: c.textTertiary }}
          onMouseEnter={e => { e.currentTarget.style.background = c.surfaceHover; e.currentTarget.style.color = c.textHead }}
          onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = c.textTertiary }}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round"><path d="M12 3v12m-5-5l5 5 5-5M4 21h16"/></svg>
        </button>
        {MAIN_TABS.map(([id, label, labelEn]) => (
          <button key={id} onClick={() => onTabChange(id)}
            className="px-2 py-1 rounded-lg text-[11px] font-medium transition-colors"
            style={{ background: tab === id ? `${c.accent}12` : 'transparent', color: tab === id ? c.accent : c.textTertiary }}>
            {lang === 'en' ? labelEn : label}
          </button>
        ))}
        <div className="relative ml-auto">
          <button onClick={e => { e.stopPropagation(); setMoreOpen(v => !v) }}
            className="px-2 py-1 rounded-lg text-[11px] font-medium transition-colors flex items-center gap-0.5"
            style={{ background: inMore ? `${c.accent}12` : 'transparent', color: inMore ? c.accent : c.textTertiary }}>
            {inMore ? MORE_TABS.find(([id]) => id === tab)![lang === 'en' ? 2 : 1] : (lang === 'en' ? 'More' : '更多')}
            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.4} style={{ transform: moreOpen ? 'rotate(180deg)' : 'none', transition: 'transform .15s' }}><path d="M6 9l6 6 6-6" /></svg>
          </button>
          {moreOpen && (
            <div className="absolute right-0 top-full mt-1 rounded-xl py-1 z-30 min-w-[110px]"
              style={{ background: c.bgCard, border: `1px solid ${c.borderLight}`, boxShadow: '0 8px 24px rgba(0,0,0,.14)' }}>
              {MORE_TABS.map(([id, label, labelEn]) => (
                <button key={id} onClick={() => { onTabChange(id); setMoreOpen(false) }}
                  className="w-full text-left px-3 py-1.5 text-[11.5px] transition-colors"
                  style={{ color: tab === id ? c.accent : c.textSecondary }}>
                  {lang === 'en' ? labelEn : label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 flex flex-col">
        {tab === 'assistant' && <AssistantChat settings={settings} workDir={workDir} />}
        {tab === 'review' && <ReviewChat messagesRef={mainMessagesRef} settings={settings} />}
        {tab === 'files' && <FilesPane workDir={workDir} />}
        {tab === 'terminal' && <TerminalPanel cwd={workDir || undefined as any} />}
        {tab === 'browser' && <BrowserPane externalUrl={browserUrl} />}
        {tab === 'subagent' && (
          <div className="flex-1 overflow-y-auto scrollbar-thin p-2">
            <SubAgentTracker />
            <div className="text-[11px] text-center pt-8 px-3 leading-relaxed" style={{ color: c.textMuted }}>
              主对话派出子代理（dispatch_subagents / 集群）时，<br />各成员的执行进度与回报会实时显示在这里
            </div>
          </div>
        )}
        {tab === 'git' && <GitPanel workDir={workDir} />}
        {tab === 'stats' && <StatsPane messages={mainMessages} />}
      </div>
    </div>
  )
}

// ─── 会话统计：消息构成 / 字数 / Token 估算 / 工具调用概况 ───
function StatsPane({ messages }: { messages: Message[] }) {
  const { c } = useTheme()
  const stats = useMemo(() => {
    const user = messages.filter(m => m.role === 'user')
    const assistant = messages.filter(m => m.role === 'assistant')
    const totalChars = messages.reduce((s, m) => s + (m.content || '').length, 0)
    const totalTokens = messages.reduce((s, m) => s + estimateTokens(m.content || '') + estimateTokens(m.thinking || ''), 0)
    const toolCalls = messages.reduce((s, m) => s + (m.tool_calls?.length || 0), 0)
    const toolNames = new Map<string, number>()
    for (const m of messages) for (const tc of (m.tool_calls || [])) toolNames.set(tc.name, (toolNames.get(tc.name) || 0) + 1)
    const firstTs = messages[0]?.created_at
    const lastTs = messages[messages.length - 1]?.created_at
    const durMin = firstTs && lastTs ? Math.max(1, Math.round((new Date(lastTs).getTime() - new Date(firstTs).getTime()) / 60000)) : 0
    return { user, assistant, totalChars, totalTokens, toolCalls, toolNames: [...toolNames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8), durMin }
  }, [messages])

  const Row = ({ label, value }: { label: string; value: string }) => (
    <div className="flex items-center justify-between px-3 py-2 rounded-lg glass">
      <span className="text-[12px]" style={{ color: c.textTertiary }}>{label}</span>
      <span className="text-[12px] font-mono" style={{ color: c.text }}>{value}</span>
    </div>
  )

  // AI 会话摘要（v14.9）：一键把当前会话压缩成要点卡
  const { lang: _lang, t: _t } = useLanguage()
  const [aiSummary, setAiSummary] = useState('')
  const [summarizing, setSummarizing] = useState(false)
  const genSummary = async () => {
    if (summarizing) return
    setSummarizing(true)
    try {
      let st: any = {}
      try { st = JSON.parse(localStorage.getItem('lyclaw_settings') || '{}') } catch {}
      // 会话摘要喂给模型：截断每条 300 字、总 6000 字，保住两头
      const digest = messages.slice(0, 3).concat(messages.slice(-40)).map(m =>
        `${m.role === 'user' ? '用户' : 'AI'}：${String(m.content || '').slice(0, 300)}`).join('\n').slice(0, 6000)
      const r = await fetchCompat('/api/llm-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Target-Base': st.apiBaseUrl || '', 'X-Api-Key': effectiveApiKey(st.apiKey) },
        body: JSON.stringify({
          model: st.model,
          messages: [
            { role: 'system', content: '总结这段对话：3-6 条要点（做了什么/结论/待办）。只输出要点列表，不要寒暄。' },
            { role: 'user', content: digest },
          ],
          max_tokens: 2048, stream: false,
        }),
      })
      const d = await r.json()
      const out = String(d?.choices?.[0]?.message?.content || '').trim()
      if (!out) throw new Error(String(d?.error?.message || d?.error || '模型未返回内容'))
      setAiSummary(out)
    } catch (e) {
      window.dispatchEvent(new CustomEvent('chat-error-toast', { detail: '摘要失败：' + String((e as Error)?.message || e) }))
    } finally { setSummarizing(false) }
  }

  if (messages.length === 0) {
    return <div className="flex-1 flex items-center justify-center text-[12px]" style={{ color: c.textMuted }}>对话开始后可查看统计</div>
  }
  return (
    <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
      {/* AI 摘要卡 */}
      <div className="rounded-xl glass p-2.5">
        <div className="flex items-center gap-2 mb-1">
          <span className="text-[11.5px] font-medium" style={{ color: c.text }}>AI 会话摘要</span>
          <span className="flex-1" />
          {aiSummary && (
            <button onClick={() => { navigator.clipboard?.writeText(aiSummary).catch(() => {}) }}
              className="text-[10.5px] px-2 py-0.5 rounded-md" style={{ color: c.textTertiary }}>复制</button>
          )}
          <button onClick={genSummary} disabled={summarizing || messages.length < 2}
            className="px-2.5 py-1 rounded-md text-[11px] font-medium disabled:opacity-40"
            style={{ background: 'rgba(16,163,127,.12)', color: 'var(--brand, #10a37f)' }}>
            {summarizing ? '总结中…' : aiSummary ? '重新生成' : '生成'}
          </button>
        </div>
        {aiSummary && (
          <div className="text-[12px] leading-relaxed whitespace-pre-wrap" style={{ color: c.textSecondary }}>{aiSummary}</div>
        )}
      </div>
      <Row label="消息总数" value={`${messages.length} 条`} />
      <Row label="用户 / 助手" value={`${stats.user.length} / ${stats.assistant.length}`} />
      <Row label="总字数" value={stats.totalChars.toLocaleString()} />
      <Row label="Token 估算" value={fmtTokens(stats.totalTokens)} />
      <Row label="工具调用" value={`${stats.toolCalls} 次`} />
      <Row label="对话时长" value={stats.durMin ? `约 ${stats.durMin} 分钟` : '—'} />
      {stats.toolNames.length > 0 && (
        <>
          <div className="text-[11px] font-medium pt-1.5 px-1" style={{ color: c.textTertiary }}>常用工具</div>
          {stats.toolNames.map(([name, n]) => (
            <div key={name} className="flex items-center justify-between px-3 py-1.5 rounded-lg glass">
              <span className="text-[11.5px] font-mono truncate" style={{ color: c.textSecondary }}>{name}</span>
              <span className="text-[11px] font-mono" style={{ color: c.textMuted }}>×{n}</span>
            </div>
          ))}
        </>
      )}
    </div>
  )
}

// ─── 文件：工作区轻量文件树（懒加载 + 点击预览），对应 ClerkBox 右侧「文件」页签 ───
interface DirEntry { name: string; path: string; type: 'directory' | 'file' }

function FilesPane({ workDir }: { workDir: string }) {
  const { c } = useTheme()
  const [entries, setEntries] = useState<DirEntry[] | null>(null)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [children, setChildren] = useState<Record<string, DirEntry[] | null>>({})
  const [preview, setPreview] = useState<{ path: string; name: string; content: string } | null>(null)

  const root = workDir || ''
  useEffect(() => {
    setEntries(null); setError(''); setExpanded({}); setChildren({}); setPreview(null)
    if (!root) { setError('未设置工作目录（在顶栏选择目录后浏览文件）'); return }
    fetchCompat('/api/code/read-dir?path=' + encodeURIComponent(root))
      .then(r => r.json())
      .then((d: any) => {
        if (Array.isArray(d)) setEntries(d)
        else setError(d?.error || '读取目录失败')
      })
      .catch(() => setError('读取目录失败'))
  }, [root])

  const toggleDir = useCallback(async (path: string) => {
    if (expanded[path]) { setExpanded(p => ({ ...p, [path]: false })); return }
    setExpanded(p => ({ ...p, [path]: true }))
    if (children[path] === undefined) {
      setChildren(ch => ({ ...ch, [path]: null }))
      try {
        const res = await fetchCompat('/api/code/read-dir?path=' + encodeURIComponent(path))
        const data = await res.json()
        setChildren(ch => ({ ...ch, [path]: Array.isArray(data) ? data : [] }))
      } catch { setChildren(ch => ({ ...ch, [path]: [] })) }
    }
  }, [expanded, children])

  const openFile = useCallback(async (path: string, name: string) => {
    try {
      const res = await fetchCompat('/api/code/read-file?path=' + encodeURIComponent(path))
      const data = await res.json()
      if (data?.success) setPreview({ path, name, content: String(data.content || '').slice(0, 200000) })
      else setPreview({ path, name, content: `（无法预览：${data?.error || '读取失败'}）` })
    } catch { setPreview({ path, name, content: '（读取失败）' }) }
  }, [])

  const renderLevel = (list: DirEntry[], depth: number): React.ReactNode => list.map(e => (
    <div key={e.path}>
      <button onClick={() => (e.type === 'directory' ? toggleDir(e.path) : openFile(e.path, e.name))}
        className="w-full flex items-center gap-1.5 py-1 pr-2 rounded-md text-left transition-colors hover:opacity-80"
        style={{ paddingLeft: 6 + depth * 14, background: preview?.path === e.path ? `${c.accent}14` : 'transparent' }}>
        {e.type === 'directory' ? (
          <>
            <svg className={`w-3 h-3 shrink-0 transition-transform ${expanded[e.path] ? 'rotate-90' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2} style={{ color: c.textMuted }}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
            <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} style={{ color: '#f59e0b' }}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
            </svg>
          </>
        ) : (
          <>
            <span className="w-3 shrink-0" />
            <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} style={{ color: c.textMuted }}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" /><polyline points="14 2 14 8 20 8" />
            </svg>
          </>
        )}
        <span className="text-[11.5px] truncate" style={{ color: e.type === 'directory' ? c.textSecondary : c.text }}>{e.name}</span>
      </button>
      {e.type === 'directory' && expanded[e.path] && (
        children[e.path] === null || children[e.path] === undefined
          ? <div className="text-[10.5px] py-1" style={{ paddingLeft: 6 + (depth + 1) * 14, color: c.textMuted }}>加载中…</div>
          : children[e.path]!.length === 0
            ? <div className="text-[10.5px] py-1" style={{ paddingLeft: 6 + (depth + 1) * 14, color: c.textMuted }}>（空）</div>
            : renderLevel(children[e.path]!, depth + 1)
      )}
    </div>
  ))

  if (error) return <div className="flex-1 flex items-center justify-center px-6 text-center text-[11.5px]" style={{ color: c.textMuted }}>{error}</div>
  if (!entries) return <div className="flex-1 flex items-center justify-center text-[11px]" style={{ color: c.textMuted }}>加载中…</div>
  // 双栏：树左 + 预览右（学 ClerkBox 右侧 文件树 / 代码预览 布局）
  return (
    <div className="flex-1 flex min-h-0">
      <div className="w-[46%] min-w-[130px] max-w-[220px] overflow-y-auto scrollbar-thin py-1 px-1 border-r shrink-0" style={{ borderColor: c.borderLight }}>
        {entries.length === 0 ? <div className="text-center text-[11px] py-6" style={{ color: c.textMuted }}>（空目录）</div> : renderLevel(entries, 0)}
      </div>
      <div className="flex-1 min-w-0 flex flex-col">
        {preview ? (
          <>
            <div className="h-8 flex items-center gap-1.5 px-2 border-b shrink-0" style={{ borderColor: c.borderLight }}>
              <svg className="w-3 h-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} style={{ color: c.textTertiary }}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" /><polyline points="14 2 14 8 20 8" />
              </svg>
              <span className="text-[11px] font-medium truncate flex-1" style={{ color: c.textHead }} title={preview.path}>{preview.name}</span>
              <button onClick={() => navigator.clipboard?.writeText(preview.content)} className="text-[10px] px-1 py-0.5 rounded shrink-0" style={{ color: c.textTertiary }} title="复制内容">复制</button>
              <button onClick={() => setPreview(null)} className="w-5 h-5 rounded flex items-center justify-center shrink-0" style={{ color: c.textMuted }} title="关闭预览">
                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
              </button>
            </div>
            <Suspense fallback={<div className="flex-1 grid place-items-center text-[11px]" style={{ color: c.textMuted }}>加载预览…</div>}>
              <FileViewer name={preview.name} content={preview.content} />
            </Suspense>
          </>
        ) : (
          <div className="flex-1 flex items-center justify-center px-4 text-center text-[11px] leading-relaxed" style={{ color: c.textMuted }}>
            点击左侧文件<br />在此预览内容
          </div>
        )}
      </div>
    </div>
  )
}

// ─── 辅助对话：轻量独立小助手（不走主对话，不写库）───
// v18.9.15：markdown 渲染 memo 化（照 MessageBubble 的 MdInner 先例）——流式期间
// 每 50ms 刷新一次消息数组，未 memo 时侧栏全部历史消息的 ReactMarkdown 都会
// 重跑 remark/rehype 解析；children 是字符串，内容不变即跳过（只解析流式那条）。
const SideMd = memo(function SideMd({ children }: { children: string }) {
  // v18.9.15：三件套懒加载未就绪时先出纯文本（本地 ~15ms 后自动补渲染）
  const mods = useMdMods()
  if (!mods) return <span style={{ whiteSpace: 'pre-wrap' }}>{children}</span>
  const RM = mods.ReactMarkdown
  return <RM remarkPlugins={[mods.remarkGfm]}>{children}</RM>
})
function AssistantChat({ settings, workDir }: { settings: Settings; workDir: string }) {
  const { c } = useTheme()
  const [msgs, setMsgs] = useState<{ role: 'user' | 'assistant'; content: string }[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  // v16.4.0：辅助对话升级——流式输出 + 可随时停止 + 空态示例
  const abortRef = useRef<AbortController | null>(null)
  const stop = () => { abortRef.current?.abort(); abortRef.current = null; setBusy(false) }

  // v18.9.15：smooth 在每次流式刷新时重启动画（v14.11.5 ChatView 同款坑，
  // 表现为滚动抖动）——改 'auto' 即时定位
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'auto' }) }, [msgs])

  const send = useCallback(async () => {
    const text = input.trim()
    if (!text || busy) return
    setInput('')
    setBusy(true)
    const next = [...msgs, { role: 'user' as const, content: text }]
    setMsgs(next)
    const ac = new AbortController()
    abortRef.current = ac
    const reply = { role: 'assistant' as const, content: '' }
    setMsgs([...next, reply])
    // v18.9.15：50ms 批量刷新（useChat scheduleFlush 同款）——此前每个 token
    // 一次 setMsgs 全量重渲染；catch 先取消挂起的刷新，防止覆盖错误/停止提示。
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const cancelFlush = () => { if (flushTimer) { clearTimeout(flushTimer); flushTimer = null } }
    try {
      const res = await fetchCompat('/api/llm-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Target-Base': settings.apiBaseUrl, 'X-Api-Key': effectiveApiKey(settings.apiKey) },
        signal: ac.signal,
        body: JSON.stringify({
          model: settings.model,
          messages: [
            { role: 'system', content: `你是主对话旁的轻量辅助助手，帮助用户思考、翻译、润色、起名、查疑等小任务。回答简短直接。当前工作区：${workDir || '未设置'}。不要主动建议执行文件操作。` },
            ...next.slice(-10),
          ],
          max_tokens: 4096,
          stream: true,
        }),
      })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)
      for await (const payload of ssePayloads(res.body)) {
        if (payload === '[DONE]') break
        let ev: any
        try { ev = JSON.parse(payload) } catch { continue }
        const delta = ev?.choices?.[0]?.delta
        const piece = String(delta?.content || delta?.reasoning_content || '')
        if (piece) {
          reply.content += piece
          if (!flushTimer) {
            flushTimer = setTimeout(() => {
              flushTimer = null
              setMsgs(prev => [...prev.slice(0, -1), { ...reply }])
            }, 50)
          }
        }
      }
      cancelFlush()
      if (reply.content.trim()) setMsgs(prev => [...prev.slice(0, -1), { ...reply }])
      else setMsgs(prev => [...prev.slice(0, -1), { role: 'assistant', content: '（无回复）' }])
    } catch (e: any) {
      cancelFlush()
      const stopped = e?.name === 'AbortError' || abortRef.current?.signal.aborted || String(e?.message || '').includes('取消')
      if (stopped) {
        if (!reply.content.trim()) setMsgs(prev => prev.slice(0, -1))
        else setMsgs(prev => [...prev.slice(0, -1), { ...reply }])
      } else {
        setMsgs(prev => [...prev.slice(0, -1), { role: 'assistant', content: `错误: ${e.message}` }])
      }
    }
    abortRef.current = null
    setBusy(false)
  }, [input, busy, msgs, settings, workDir])

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-2.5 scrollbar-thin">
        {msgs.length === 0 && (
          <div className="pt-5 text-center">
            <div className="text-[11px] leading-relaxed" style={{ color: c.textMuted }}>
              独立小助手，处理轻量问题<br />不影响主对话上下文
            </div>
            <div className="flex flex-col gap-1.5 mt-3 px-1">
              {['帮我把这句话翻译成英文：项目今天上线', '润色：这个方案不太行，换个思路', '给一个效率工具起个名字'].map(q => (
                <button key={q} onClick={() => { setInput(q) }}
                  className="text-left text-[11px] px-2.5 py-1.5 rounded-lg transition-colors hover:opacity-75"
                  style={{ background: c.bgInput, border: `1px solid ${c.borderLight}`, color: c.textSecondary }}>
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[88%] text-[12px] leading-relaxed px-2.5 py-1.5 rounded-xl break-words group/rel ${m.role === 'user' ? 'whitespace-pre-wrap' : 'side-md'}`}
              style={m.role === 'user'
                ? { background: c.bgInput, color: c.text }
                : { background: 'transparent', border: `1px solid ${c.borderLight}`, color: c.textSecondary }}>
              {m.role === 'assistant' ? (
                <SideMd>{m.content}</SideMd>
              ) : m.content}
              {/* v16.4.0：hover 复制 */}
              {m.role === 'assistant' && m.content && !busy && (
                <button onClick={() => { navigator.clipboard.writeText(m.content).catch(() => {}) }}
                  className="mt-1 text-[10px] opacity-0 group-hover/rel:opacity-60 hover:!opacity-100 transition-opacity"
                  style={{ color: c.textTertiary }}>复制</button>
              )}
            </div>
          </div>
        ))}
        {busy && (
          <div className="flex items-center gap-2 text-[11px]" style={{ color: c.textMuted }}>
            <span className="inline-block w-3 h-3 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: c.accent, borderTopColor: 'transparent' }} />
            思考中…
            <button onClick={stop} className="ml-auto px-2 py-0.5 rounded-full transition-colors hover:opacity-80" style={{ border: `1px solid ${c.border}` }}>停止</button>
          </div>
        )}
        <div ref={bottomRef} />
      </div>
      <div className="p-2 border-t shrink-0" style={{ borderColor: c.borderLight }}>
        <div className="flex gap-1.5">
          <input value={input} onChange={e => setInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && !(e.nativeEvent as any).isComposing) send() }}
            placeholder="问点什么…"
            className="flex-1 px-2.5 py-1.5 rounded-lg text-[12px] outline-none"
            style={{ background: c.bgInput, border: `1px solid ${c.border}`, color: c.text }} />
          {busy ? (
            <button onClick={stop} className="px-3 rounded-lg text-[11px] font-medium text-white" style={{ background: c.accent }}>停止</button>
          ) : (
            <button onClick={send} disabled={!input.trim()}
              className="px-3 rounded-lg text-[11px] font-medium text-white disabled:opacity-40" style={{ background: c.accent }}>
              发送
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── 审查：让 AI 审查当前主对话（内容/风险/改进建议）───
// v18.7.1：mainMessages 改传 ref——审查只在点击瞬间需要最新内容，
// 传引用可让父组件在流式期间（条数不变）安全跳过重渲染。
function ReviewChat({ messagesRef, settings }: { messagesRef: React.MutableRefObject<Message[]>; settings: Settings }) {
  const { c } = useTheme()
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const [scope, setScope] = useState<'conversation' | 'last'>('conversation')
  // v16.4.0：审查可取消 + 流式输出（长报告不再整体干等）
  const abortRef = useRef<AbortController | null>(null)
  const stopReview = () => { abortRef.current?.abort(); abortRef.current = null; setBusy(false) }

  const runReview = useCallback(async () => {
    if (busy) return
    const mainMessages = messagesRef.current
    const msgs = scope === 'last' ? mainMessages.slice(-6) : mainMessages.slice(-30)
    if (msgs.length === 0) { setResult('当前对话还没有内容。'); return }
    setBusy(true)
    setResult('')
    const ac = new AbortController()
    abortRef.current = ac
    try {
      const transcript = msgs.map(m => `${m.role === 'user' ? '用户' : '助手'}: ${(m.content || '').slice(0, 800)}`).join('\n\n')
      const makeBody = () => JSON.stringify({
        model: settings.model,
        messages: [
          { role: 'system', content: '你是一位严谨的审查员。审查给出的对话内容，输出结构化报告（中文，markdown）：\n## 总体评价\n## 事实与逻辑问题（如有，逐条列出并给出修正建议）\n## 风险点（操作风险、安全风险、遗漏项）\n## 改进建议\n只输出报告本身。若对话无明显问题，也请给出可提升的点。' },
          { role: 'user', content: transcript.slice(0, 12000) },
        ],
        max_tokens: 4096,
        stream: true,
      })
      const headers = { 'Content-Type': 'application/json', 'X-Target-Base': settings.apiBaseUrl, 'X-Api-Key': effectiveApiKey(settings.apiKey) }
      const streamOnce = async () => {
        const res = await fetchCompat('/api/llm-proxy', { method: 'POST', headers, body: makeBody(), signal: ac.signal })
        if (!res.ok || !res.body) {
          const errText = await res.text().catch(() => '')
          throw new Error(`HTTP ${res.status} ${errText.slice(0, 120)}`)
        }
        for await (const payload of ssePayloads(res.body)) {
          if (payload === '[DONE]') break
          let ev: any
          try { ev = JSON.parse(payload) } catch { continue }
          const delta = ev?.choices?.[0]?.delta
          const piece = String(delta?.content || delta?.reasoning_content || '')
          if (piece) setResult(prev => prev + piece)
        }
      }
      try {
        await streamOnce()
      } catch (e: any) {
        if (e?.name === 'AbortError' || abortRef.current?.signal.aborted || String(e?.message || '').includes('取消')) throw e
        // 免费档偶发断连：自动重试一次
        await new Promise(r => setTimeout(r, 1500))
        await streamOnce()
      }
    } catch (e: any) {
      const stopped = e?.name === 'AbortError' || abortRef.current?.signal.aborted || String(e?.message || '').includes('取消')
      setResult(stopped ? '（已停止）' : `审查失败: ${e.message}`)
    }
    abortRef.current = null
    setBusy(false)
  }, [messagesRef, scope, busy, settings])

  // 简易 markdown 渲染（标题/列表/粗体）
  const renderMd = (text: string) => text.split('\n').map((line, i) => {
    const bold = (s: string) => s.split(/\*\*(.+?)\*\*/g).map((seg, j) => j % 2 === 1 ? <b key={j} style={{ color: c.text }}>{seg}</b> : seg)
    if (line.startsWith('## ')) return <div key={i} className="text-[12.5px] font-semibold mt-3 mb-1" style={{ color: c.textHead }}>{bold(line.slice(3))}</div>
    if (line.startsWith('# ')) return <div key={i} className="text-[13px] font-bold mt-3 mb-1" style={{ color: c.textHead }}>{bold(line.slice(2))}</div>
    if (/^[-*] /.test(line)) return <div key={i} className="text-[12px] leading-relaxed flex gap-1.5" style={{ color: c.textSecondary }}><span style={{ color: c.accent }}>·</span><span>{bold(line.slice(2))}</span></div>
    if (!line.trim()) return <div key={i} className="h-1.5" />
    return <div key={i} className="text-[12px] leading-relaxed" style={{ color: c.textSecondary }}>{bold(line)}</div>
  })

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="px-3 py-2 border-b space-y-2 shrink-0" style={{ borderColor: c.borderLight }}>
        <div className="flex gap-1.5">
          {([['conversation', '整个对话'], ['last', '最近几条']] as const).map(([id, label]) => (
            <button key={id} onClick={() => setScope(id)}
              className="px-2 py-1 rounded-lg text-[10.5px] font-medium"
              style={{ background: scope === id ? `${c.accent}12` : c.bgInput, color: scope === id ? c.accent : c.textTertiary }}>
              {label}
            </button>
          ))}
          {/* v16.4.0：审查中可点停止 */}
          <button onClick={busy ? stopReview : runReview}
            className="ml-auto px-3 py-1 rounded-lg text-[10.5px] font-medium text-white" style={{ background: c.accent }}>
            {busy ? '停止' : '开始审查'}
          </button>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto px-3 py-3 scrollbar-thin">
        {!result && !busy && (
          <div className="pt-4 text-center">
            <div className="text-[11.5px] leading-relaxed" style={{ color: c.textMuted }}>
              让 AI 以第三方视角审查当前对话<br />事实 · 逻辑 · 风险 · 改进建议
            </div>
            <button onClick={runReview} className="mt-3 px-3.5 py-1.5 rounded-lg text-[11.5px] font-medium text-white" style={{ background: c.accent }}>
              {scope === 'last' ? '审查最近几条' : '审查整个对话'}
            </button>
          </div>
        )}
        {busy && (
          <div className="pt-4 flex items-center justify-center gap-2 text-[11px]" style={{ color: c.textMuted }}>
            <span className="inline-block w-3 h-3 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: c.accent, borderTopColor: 'transparent' }} />
            正在审查…
          </div>
        )}
        {result && renderMd(result)}
      </div>
    </div>
  )
}

// ─── 浏览器：内置 webview（v19.0：AI 可实时操控，光标对用户可见）───
function BrowserPane({ externalUrl }: { externalUrl?: string }) {
  const { c } = useTheme()
  const [current, setCurrent] = useState('')
  const [input, setInput] = useState('')
  const webviewRef = useRef<any>(null)
  // AI 光标：{x,y} 为 guest 视口 CSS 像素（相对 webview 左上角）
  const [cursor, setCursor] = useState<{ x: number; y: number; action: string } | null>(null)
  const [aiBusy, setAiBusy] = useState(false)
  const rippleRef = useRef(0)

  const go = (u: string) => {
    let full = u.trim()
    if (!full) return
    if (!/^https?:\/\//i.test(full)) {
      // 不是 URL 就当搜索
      full = /^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(full) ? `https://${full}` : `https://www.bing.com/search?q=${encodeURIComponent(full)}`
    }
    setCurrent(full)
    setInput(full)
    // v19.0.2：仅改 <webview src> 属性在某些时机只更新了地址框、guest 没真正导航
    // （用户实测「AI 打开网页只输入到框里，没执行前往」）。显式调 webview.loadURL
    // 等价于用户按「前往」，确保 guest 一定发起导航；首次挂载时 webview 还没有 ref，
    // 由下方 current effect 在挂载后补一次。
    const wv = webviewRef.current
    if (wv && typeof wv.loadURL === 'function') { try { wv.loadURL(full) } catch { /* 首次挂载走 current effect */ } }
  }

  // AI 通过 browser_open 导航：外部 URL 变化时自动打开
  const lastExternal = useRef('')
  useEffect(() => {
    if (externalUrl && externalUrl !== lastExternal.current) {
      lastExternal.current = externalUrl
      go(externalUrl)
    }
  }, [externalUrl])

  // v19.0.2：首次挂载时 go() 早于 webview ref 就绪，src 属性虽带 URL 但 guest
  // 可能没发起导航。挂载后显式 loadURL 一次，保证「前往」一定执行。
  const navigatedRef = useRef('')
  useEffect(() => {
    if (!current || !webviewRef.current) return
    if (navigatedRef.current === current) return
    navigatedRef.current = current
    const wv = webviewRef.current
    if (typeof wv.loadURL === 'function') { try { wv.loadURL(current) } catch {} }
  }, [current])

  // webview 挂载后把 guest webContentsId 注册给主进程（serve.cjs 据此发键鼠事件）
  useEffect(() => {
    const api = window.electronAPI as any
    if (!api?.registerBrowserGuest) return
    const wv = webviewRef.current
    if (!wv) return
    const attach = () => {
      try {
        const id = wv.getWebContentsId?.()
        if (id) api.registerBrowserGuest(id)
      } catch { /* 老版本 Electron 不支持则跳过，AI 操控会给出明确提示 */ }
    }
    wv.addEventListener('did-attach', attach)
    // 已挂载的 webview 可能错过 did-attach，补一次
    attach()
    return () => {
      wv.removeEventListener('did-attach', attach)
      try { const id = wv.getWebContentsId?.(); if (id) api.unregisterBrowserGuest?.(id) } catch {}
    }
  }, [current ? 1 : 0])

  // v19.0.1：webview guest 视口不随容器 CSS 尺寸自动变化（窗口缩放/侧栏宽高变化
  // 时网页内容与外框错位）。用 ResizeObserver 把容器尺寸推给 guest.setSize，
  // 同时让 AI 光标的坐标基准（guest CSS 像素）始终与可见 webview 一致。
  const hostRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!current || !hostRef.current) return
    const api = window.electronAPI as any
    if (!api?.resizeBrowserGuest) return
    const host = hostRef.current
    let raf = 0
    const push = () => {
      const r = host.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) api.resizeBrowserGuest(r.width, r.height)
    }
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(push)
    })
    ro.observe(host)
    push()
    return () => { ro.disconnect(); cancelAnimationFrame(raf) }
  }, [current])

  // 主进程推送的 AI 光标坐标 / 操控状态
  useEffect(() => {
    const api = window.electronAPI as any
    if (!api?.onAiCursor || !api?.onBrowserControl) return
    const offCursor = api.onAiCursor((p: any) => {
      if (p?.action === 'hide') { setCursor(null); return }
      if (typeof p?.x === 'number' && typeof p?.y === 'number') setCursor({ x: p.x, y: p.y, action: p.action || 'move' })
      if (p?.action === 'down') rippleRef.current = Date.now()
    })
    const offControl = api.onBrowserControl((s: any) => setAiBusy(!!s?.busy))
    return () => { offCursor?.(); offControl?.() }
  }, [])

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex gap-1.5 p-2 border-b shrink-0" style={{ borderColor: c.borderLight }}>
        <input value={input} onChange={e => setInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !(e.nativeEvent as any).isComposing) go(input) }}
          placeholder="输入网址或搜索词…"
          className="flex-1 px-2.5 py-1.5 rounded-lg text-[12px] outline-none"
          style={{ background: c.bgInput, border: `1px solid ${c.border}`, color: c.text }} />
        <button onClick={() => go(input)} className="px-3 rounded-lg text-[11px] font-medium text-white" style={{ background: c.accent }}>前往</button>
        <button onClick={() => webviewRef.current?.reload()} className="px-2 rounded-lg text-[11px]" style={{ background: c.bgInput, color: c.textTertiary }}>刷新</button>
      </div>
      {aiBusy && (
        <div className="px-2.5 py-1 text-[10.5px] shrink-0 flex items-center gap-1.5"
          style={{ background: `${c.accent}12`, color: c.accent, borderBottom: `1px solid ${c.borderLight}` }}>
          <span className="inline-block w-1.5 h-1.5 rounded-full animate-pulse" style={{ background: c.accent }} />
          AI 正在操作此网页 · 你随时可以自己点击接管
        </div>
      )}
      <div ref={hostRef} className="flex-1 min-h-0 relative" style={{ background: c.bgInput }}>
        {current ? (
          <>
            <webview
              partition="web-browse"
              ref={webviewRef}
              src={current}
              style={{ width: '100%', height: '100%' }}
              allowpopups={'true' as any}
            />
            {/* AI 实时光标：pointer-events:none 不挡用户操作；坐标相对 guest 视口 */}
            {cursor && (
              <div className="pointer-events-none absolute z-20" style={{ left: cursor.x, top: cursor.y, transition: 'left .14s ease-out, top .14s ease-out' }}>
                <svg width="18" height="24" viewBox="0 0 18 24" fill="none" style={{ filter: 'drop-shadow(0 1px 2px rgba(0,0,0,.35))' }}>
                  <path d="M2 2l14 9-6.5 1.2L6 20 2 2z" fill="#fff" stroke="#1f6feb" strokeWidth="1.5" strokeLinejoin="round" />
                </svg>
                <span className="absolute -top-3 left-3 px-1.5 py-0.5 rounded text-[9px] font-bold text-white whitespace-nowrap" style={{ background: '#1f6feb' }}>AI</span>
                {cursor.action === 'down' && <span key={rippleRef.current} className="absolute -left-2 -top-2 w-6 h-6 rounded-full animate-ping" style={{ border: '2px solid #1f6feb' }} />}
              </div>
            )}
          </>
        ) : (
          // v16.4.1：空态加常用网址快捷入口，不再是孤零零一行字
          <div className="h-full flex flex-col items-center justify-center gap-3">
            <div className="text-[11.5px]" style={{ color: c.textMuted }}>输入网址开始浏览，或从这里出发</div>
            <div className="flex flex-wrap justify-center gap-1.5 px-4">
              {[['GitHub', 'github.com'], ['Bing', 'bing.com'], ['MDN', 'developer.mozilla.org'], ['知乎', 'zhihu.com']].map(([name, host]) => (
                <button key={host} onClick={() => go(host)}
                  className="px-2.5 py-1 rounded-full text-[11px] transition-colors hover:opacity-80"
                  style={{ background: c.bgCard, border: `1px solid ${c.borderLight}`, color: c.textSecondary }}>
                  {name}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// 性能（v18.7.1）：messages 长度相同视为相等（与 MessageInput 同款模式）。
// 「点击时读最新」的消费（导出/审查）已改走 ref，不受跳过影响；
// stats 页签的统计值在流式期间（条数不变时）暂停跳动，切页签/条数变化/流结束即刷新。
function chatSidePanelPropsEqual(a: Props, b: Props): boolean {
  if ((a.mainMessages?.length ?? 0) !== (b.mainMessages?.length ?? 0)) return false
  const ka = a as unknown as Record<string, unknown>
  const kb = b as unknown as Record<string, unknown>
  for (const k of Object.keys(ka)) {
    if (k === 'mainMessages') continue
    if (!Object.is(ka[k], kb[k])) return false
  }
  for (const k of Object.keys(kb)) {
    if (k === 'mainMessages') continue
    if (!(k in ka)) return false
  }
  return true
}

export default memo(ChatSidePanel, chatSidePanelPropsEqual)
