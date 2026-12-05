import { useRef, useEffect, useState, useMemo, useCallback, memo } from 'react'
import { useChat } from '../hooks/useChat'
import { useTheme } from '../hooks/useTheme'
import ChatView from './ChatView'
import MessageInput from './MessageInput'
import ChatSidePanel, { type SideTab } from './ChatSidePanel'
import WelcomeHero from './WelcomeHero'
import GitPanel from './GitPanel'
import GoalCard from './GoalCard'
import PlanCard from './PlanCard'
import type { Settings } from '../types'
import { dateTimeCN, hhmmss } from '../utils/datetime'
import { buildExport, EXPORT_META, type ExportFormat } from '../utils/exportChat'
import { fetchCompat } from '../api'
import { toggleFavorite } from '../store/favorites'

const WD_KEY = 'lyclaw_session_workdirs'
const CP_KEY = 'lyclaw_last_checkpoint'
/** 收起态 Rail 的快捷点（对齐参考布局：文件 / 终端 / 浏览器 / 子Agent） */
const PANEL_TABS: SideTab[] = ['files', 'terminal', 'browser', 'subagent']
/** panelTab 的合法取值（localStorage 回读时校验，防止旧值/脏值渲染成空白面板） */
const ALL_SIDE_TABS: SideTab[] = [...PANEL_TABS, 'assistant', 'review', 'git', 'stats']

function loadSessionWorkDirs(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(WD_KEY) || '{}') } catch { return {} }
}

interface Checkpoint { hash: string; label: string; ts: number }

function loadLastCheckpoint(sessionId: string): Checkpoint | null {
  try { return JSON.parse(localStorage.getItem(CP_KEY) || '{}')[sessionId] || null } catch { return null }
}

function ChatTab({ sessionId, settings, onTitleGenerated, onAiTitle, onOpenBrowser, onOpenResearch, onStreamingChange, onModelChange, onProjectChange, active: _active, incomingScreenshot, onScreenshotConsumed, browserNavUrl }: {
  sessionId: string
  settings: Settings
  onTitleGenerated: (sessionId: string, firstMsg: string) => void
  onAiTitle?: (sessionId: string, title: string) => void
  onOpenBrowser: (url: string) => void
  /** 打开深度调研专属工作台 */
  onOpenResearch?: (seed?: string) => void
  onStreamingChange?: (sessionId: string, streaming: boolean) => void
  onModelChange?: (model: string) => void
  /** 有效工作目录变化 → 会话项目分组标签同步 */
  onProjectChange?: (sessionId: string, project: string) => void
  active: boolean
  incomingScreenshot?: string | null
  onScreenshotConsumed?: () => void
  /** v19.0：AI browser_open 指定的 URL（App 常驻订阅后下发） */
  browserNavUrl?: string
}) {
  const { c } = useTheme()
  const [ownWorkDir, setOwnWorkDir] = useState<string>(() => loadSessionWorkDirs()[sessionId] || '')
  // 右栏（文件/终端/浏览器/子Agent）：宽屏默认展开成三栏——参考布局的常态；
  // 用户手动开合后以选择为准，跨会话保持
  const [showPanel, setShowPanel] = useState(() => {
    try {
      const saved = localStorage.getItem('lyclaw_side_panel')
      if (saved !== null) return saved === '1'
    } catch { /* ignore */ }
    return typeof window !== 'undefined' ? window.innerWidth >= 1200 : false
  })
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail || {}
      if (!d.msgId) return
      toggleFavorite({ sessionId, msgId: d.msgId, role: d.role === 'user' ? 'user' : 'assistant', excerpt: String(d.excerpt || '').slice(0, 140) })
    }
    window.addEventListener('toggle-favorite', h)
    return () => window.removeEventListener('toggle-favorite', h)
  }, [sessionId])
  useEffect(() => { try { localStorage.setItem('lyclaw_side_panel', showPanel ? '1' : '0') } catch { /* ignore */ } }, [showPanel])
  const [panelTab, setPanelTab] = useState<SideTab>(() => {
    try {
      const raw = localStorage.getItem('lyclaw_side_panel_tab') as SideTab | null
      if (raw && ALL_SIDE_TABS.includes(raw)) return raw
    } catch { /* ignore */ }
    return 'files'
  })
  const changePanelTab = useCallback((t: SideTab) => {
    setPanelTab(t)
    setShowPanel(true)
    try { localStorage.setItem('lyclaw_side_panel_tab', t) } catch { /* ignore */ }
  }, [])

  // v19.0：AI 通过 browser_open 导航 —— App 常驻订阅 browser-navigate 后把 URL
  // 作为 browserNavUrl 下发（保证非 chat 页面也能触发），这里切到浏览器面板。
  const [browserUrl, setBrowserUrl] = useState('')
  const lastNavRef = useRef('')
  useEffect(() => {
    if (browserNavUrl && browserNavUrl !== lastNavRef.current) {
      lastNavRef.current = browserNavUrl
      setBrowserUrl(browserNavUrl)
      changePanelTab('browser')
    }
  }, [browserNavUrl, changePanelTab])

  const chatSettings = useMemo<Settings>(
    () => ({ ...settings, workDir: ownWorkDir || settings.workDir || '' }),
    [settings, ownWorkDir]
  )

  // 办公/编程双模式：跟随侧栏切换器与 composer（两者写 localStorage 后广播事件），
  // 空态引导按模式给对应行话，让"两种工作方式"在第一条消息前就有体感
  const [chatMode, setChatMode] = useState<'general' | 'coding'>(() => {
    try { return (localStorage.getItem('lyclaw_chat_mode') === 'coding' ? 'coding' : 'general') } catch { return 'general' }
  })
  useEffect(() => {
    const h = () => { try { setChatMode(localStorage.getItem('lyclaw_chat_mode') === 'coding' ? 'coding' : 'general') } catch {} }
    window.addEventListener('chat-mode-changed', h)
    return () => window.removeEventListener('chat-mode-changed', h)
  }, [])

  // 工作目录（本会话优先，否则全局）变化时同步项目分组标签 —— 见下方 effectiveWorkDir 的 effect

  const setSessionWorkDir = useCallback((dir: string) => {
    setOwnWorkDir(dir)
    try {
      const map = loadSessionWorkDirs()
      if (dir) map[sessionId] = dir
      else delete map[sessionId]
      localStorage.setItem(WD_KEY, JSON.stringify(map))
    } catch { /* ignore */ }
  }, [sessionId])

  const browseWorkDir = useCallback(async () => {
    const api = (window as any).electronAPI
    if (!api?.openFolderDialog) return
    const dirs = await api.openFolderDialog()
    if (dirs?.length) setSessionWorkDir(dirs[0])
  }, [setSessionWorkDir])

  const { messages, streamingId, error, send, abort, rollbackTo, editMessage, regenerateMessage, goal, stopGoal, plan, clearPlan, planMode, setPlanMode: enterPlanMode, approvePlan, exitPlanMode, pendingPlanResume, planApproved } = useChat(sessionId, chatSettings, (firstMsg: string) => onTitleGenerated(sessionId, firstMsg), onAiTitle)
  const sendRef = useRef(send)
  sendRef.current = send
  // 性能（v18.7.0）：MessageInput 已 memo 化，onTogglePlanMode 必须是稳定引用，
  // 否则流式每 flush 新建的闭包会击穿 memo。planMode 走 ref 读最新值
  // （enterPlanMode/exitPlanMode 在 useChat 内是 [] 依赖的稳定回调）。
  const planModeRef = useRef(planMode)
  planModeRef.current = planMode
  const handleTogglePlanMode = useCallback(() => {
    if (planModeRef.current) exitPlanMode(); else enterPlanMode()
  }, [enterPlanMode, exitPlanMode])
  // 同理给消息操作用 ref 包一层：下面传给 ChatView 的回调因此是全稳定引用，
  // MessageBubble 的 memo 才能在流式期间真正挡住重渲染
  const regenerateRef = useRef(regenerateMessage)
  regenerateRef.current = regenerateMessage
  const rollbackRef = useRef(rollbackTo)
  rollbackRef.current = rollbackTo
  const editMessageRef = useRef(editMessage)
  editMessageRef.current = editMessage
  const lastSendRef = useRef<{ content: string; skillIds?: string[] }>({ content: '' })

  const handleRegenerate = useCallback(() => {
    const { content, skillIds } = lastSendRef.current
    if (content) sendRef.current(content, skillIds)
  }, [])
  const handleRegenerateAt = useCallback((idx: number) => regenerateRef.current(idx), [])
  const handleRollback = useCallback((idx: number) => rollbackRef.current(idx), [])
  const handleEditMessage = useCallback((idx: number, text: string) => editMessageRef.current(idx, text), [])
  // 计划批准后自动续跑：用户点了"批准执行"就该立刻开跑，而不是等他再敲一句话
  useEffect(() => {
    if (!pendingPlanResume || streamingId) return
    const t = setTimeout(() => sendRef.current('开始执行上面的计划', undefined, undefined, {}), 60)
    return () => clearTimeout(t)
  }, [pendingPlanResume, streamingId])
  const handleQuickSend = useCallback((text: string) => { setTimeout(() => sendRef.current(text), 100) }, [])

  // ─── Git 检查点：每次对话发送前自动快照工作目录，对话后可一键撤销本轮文件更改 ───
  const [lastCheckpoint, setLastCheckpoint] = useState<Checkpoint | null>(() => loadLastCheckpoint(sessionId))
  const [gitBusy, setGitBusy] = useState(false)
  const [gitTip, setGitTip] = useState('')
  const [showGit, setShowGit] = useState(false)
  const [gitRefresh, setGitRefresh] = useState(0)
  useEffect(() => { setLastCheckpoint(loadLastCheckpoint(sessionId)) }, [sessionId])

  const saveCheckpointLocal = useCallback((cp: Checkpoint | null) => {
    try {
      const map = JSON.parse(localStorage.getItem(CP_KEY) || '{}')
      if (cp) map[sessionId] = cp; else delete map[sessionId]
      localStorage.setItem(CP_KEY, JSON.stringify(map))
    } catch { /* ignore */ }
  }, [sessionId])

  const createCheckpointForTurn = useCallback((content: string) => {
    const dir = (ownWorkDir || settings.workDir || '').trim()
    if (!dir) return
    const label = `对话 · ${(content || '').replace(/\s+/g, ' ').slice(0, 30) || hhmmss()}`
    fetchCompat('/api/git/checkpoint', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir, label }) })
      .then(r => r.json())
      .then(r => {
        if (r.success && r.hash) {
          const cp = { hash: r.hash, label, ts: Date.now() }
          setLastCheckpoint(cp); saveCheckpointLocal(cp)
        }
      })
      .catch(() => {})
  }, [ownWorkDir, settings.workDir, saveCheckpointLocal])

  // v16.4.1：原生 confirm → 按钮二次点击确认（armed 态按钮变红显示「确认撤销？」）
  const [undoArmed, setUndoArmed] = useState(false)
  const UNDO_HINT = '恢复到本轮开始前的检查点；当前未提交的改动会先自动保底提交（可找回）'
  const undoLastTurn = useCallback(async () => {
    if (!lastCheckpoint || gitBusy) return
    const dir = (ownWorkDir || settings.workDir || '').trim()
    if (!dir) return
    if (!undoArmed) { setUndoArmed(true); setTimeout(() => setUndoArmed(false), 2500); return }
    setUndoArmed(false)
    setGitBusy(true)
    try {
      const r = await fetchCompat('/api/git/undo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir, hash: lastCheckpoint.hash }) }).then(r => r.json())
      if (r.success) {
        setLastCheckpoint(null); saveCheckpointLocal(null); setGitRefresh(v => v + 1)
        setGitTip('已撤销本轮更改'); setTimeout(() => setGitTip(''), 2600)
      } else { setGitTip('撤销失败：' + (r.error || '未知错误')); setTimeout(() => setGitTip(''), 3200) }
    } catch { setGitTip('撤销失败：服务不可用'); setTimeout(() => setGitTip(''), 3200) }
    finally { setGitBusy(false) }
  }, [lastCheckpoint, gitBusy, ownWorkDir, settings.workDir, saveCheckpointLocal, undoArmed])

  // 消息队列：流式回复中发送不丢失，排队等待上一条完成自动发出
  const [showExportMenu, setShowExportMenu] = useState(false)
  // 连续朗读（v14.19.1）：从头到尾顺序播放全部 assistant 回复，Esc/再点停止
  const [ttsPlay, setTtsPlay] = useState<{ running: boolean; idx: number; total: number } | null>(null)
  const ttsStopRef = useRef(false)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const playAllTts = useCallback(async () => {
    if (ttsPlay?.running) { ttsStopRef.current = true; audioRef.current?.pause(); setTtsPlay(null); return }
    const items = messages.filter(m => m.role === 'assistant' && String(m.content || '').trim())
    if (!items.length) return
    let voice = 'zh-CN-XiaoxiaoNeural'; let speed = '1.0'
    try { const raw = localStorage.getItem('lyclaw_settings'); if (raw) { const ls = JSON.parse(raw); voice = ls.voiceId || voice; speed = ls.ttsSpeed || speed } } catch {}
    ttsStopRef.current = false
    setTtsPlay({ running: true, idx: 0, total: items.length })
    for (let i = 0; i < items.length; i++) {
      if (ttsStopRef.current) break
      setTtsPlay({ running: true, idx: i, total: items.length })
      const spoken = String(items[i].content).replace(/```[\s\S]*?```/g, '（代码已省略）').replace(/[*_#>|]/g, '').slice(0, 1500)
      try {
        const r = await fetchCompat('/api/edge-tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: spoken, voice, speed: Number(speed) || 1.0 }) })
        if (!r.ok) continue
        const b = await r.blob()
        if (ttsStopRef.current) break
        await new Promise<void>((resolve) => {
          const a = new Audio(URL.createObjectURL(b))
          audioRef.current = a
          a.onended = () => resolve()
          a.onerror = () => resolve()
          a.play().catch(() => resolve())
        })
      } catch { /* 跳过失败段继续 */ }
    }
    setTtsPlay(null)
  }, [messages, ttsPlay?.running])
  const [kbSavedTip, setKbSavedTip] = useState(false)
  const [showOutline, setShowOutline] = useState(false)
  const doExport = useCallback((fmt: ExportFormat | 'kb') => {
    if (messages.length === 0) return
    if (fmt === 'kb') {
      // 整个会话存为一篇知识库笔记
      const date = new Date().toISOString().slice(0, 10)
      const md = messages.map(m => m.role === 'user' ? `## ❯ 用户\n\n${m.content}\n` : `## ● 巨天\n\n${m.content}\n`).join('\n')
      fetchCompat('/api/kb/entry', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `对话摘录 ${date}`, content: md, tags: ['对话导出'], source: 'ai', notebook: '对话' }),
      }).then(() => { setKbSavedTip(true); setTimeout(() => setKbSavedTip(false), 2200) }).catch(() => {})
      return
    }
    const { text, name } = buildExport(fmt, messages, {
      sessionId,
      stamp: dateTimeCN(),
      date: new Date().toISOString().slice(0, 10),
    })
    const blob = new Blob([text], { type: EXPORT_META[fmt].mime })
    const a2 = document.createElement('a')
    a2.href = URL.createObjectURL(blob)
    a2.download = name
    a2.click()
    URL.revokeObjectURL(a2.href)
  }, [messages, sessionId])
  const [queue, setQueue] = useState<{ id: string; content: string; skillIds?: string[]; attachedFiles?: any[]; sendOpts?: any }[]>([])
  // 目标卡关闭记录：同一目标同一状态不重复弹出
  const [goalDismissed, setGoalDismissed] = useState<string | null>(null)
  const queueRef = useRef<{ id: string; content: string; skillIds?: string[]; attachedFiles?: any[]; sendOpts?: any }[]>([])
  const sendingRef = useRef(false)
  const enqueue = useCallback((content: string, skillIds?: string[], attachedFiles?: any[], sendOpts?: any) => {
    const item = { id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, content, skillIds, attachedFiles, sendOpts }
    queueRef.current = [...queueRef.current, item]
    setQueue(queueRef.current)
  }, [])
  const removeQueued = useCallback((qid: string) => {
    queueRef.current = queueRef.current.filter(x => x.id !== qid)
    setQueue(queueRef.current)
  }, [])

  const dequeueSend = useCallback(() => {
    if (sendingRef.current) return
    const [next, ...rest] = queueRef.current
    if (!next) return
    queueRef.current = rest
    setQueue(rest)
    sendingRef.current = true
    lastSendRef.current = { content: next.content, skillIds: next.skillIds }
    createCheckpointForTurn(next.content)
    sendRef.current(next.content, next.skillIds, next.attachedFiles, next.sendOpts)
    // send 同步返回后 streamingId 会变；等待流结束由下方 effect 继续发下一条
    setTimeout(() => { sendingRef.current = false }, 300)
  }, [createCheckpointForTurn])

  // 流结束后自动发出队列中的下一条（目标模式自动续跑期间不排队列，避免与续跑轮次抢发）
  useEffect(() => {
    if (streamingId === null && queueRef.current.length > 0 && goal?.status !== 'running') {
      const t = setTimeout(() => dequeueSend(), 250)
      return () => clearTimeout(t)
    }
  }, [streamingId, queue.length, dequeueSend, goal?.status])

  const handleSendQueued = useCallback((content: string, skillIds?: string[], attachedFiles?: any[], sendOpts?: any) => {
    if (streamingId !== null) enqueue(content, skillIds, attachedFiles, sendOpts)
    else {
      lastSendRef.current = { content, skillIds }
      createCheckpointForTurn(content)
      send(content, skillIds, attachedFiles, sendOpts)
    }
  }, [streamingId, enqueue, send, createCheckpointForTurn])

  useEffect(() => {
    onStreamingChange?.(sessionId, streamingId !== null)
  }, [streamingId, sessionId, onStreamingChange])

  const effectiveWorkDir = chatSettings.workDir

  // 有效工作目录变化 → 同步会话的项目分组标签
  useEffect(() => {
    onProjectChange?.(sessionId, effectiveWorkDir)
  }, [sessionId, effectiveWorkDir, onProjectChange])

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Work dir bar —— 默认极简，仅在悬停时展开操作项（ChatGPT/Codex 的克制感） */}
      <div className="group h-8 flex items-center gap-2 px-4 border-b shrink-0 text-[11px] relative glass" style={{ borderColor: c.borderLight }}>
        <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} style={{ color: c.textTertiary }}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
        </svg>
        <span className="font-mono truncate max-w-[45%]" style={{ color: c.textTertiary }} title={effectiveWorkDir}>
          {effectiveWorkDir || '系统默认工作区'}
        </span>
        {ownWorkDir && (
          <span className="px-1.5 py-0.5 rounded text-[9.5px] shrink-0"
            style={{ background: `${c.accent}15`, color: c.accent }}>
            本对话独立
          </span>
        )}
        <span className="flex-1" />
        {gitTip && (
          <span className="text-[10.5px] px-2 py-0.5 rounded-full shrink-0" style={{ background: `${c.toolOk}1a`, color: c.toolOk }}>{gitTip}</span>
        )}
        {/* 每次对话后可撤销本轮文件更改（Git 检查点） */}
        {lastCheckpoint && streamingId === null && (
          <button onClick={undoLastTurn} disabled={gitBusy}
            className="h-6 px-2 rounded-full flex items-center gap-1 text-[10.5px] font-medium shrink-0 transition-colors disabled:opacity-40"
            style={undoArmed
              ? { background: `${c.toolErr}1f`, color: c.toolErr }
              : { background: `${c.accent}12`, color: c.accent }}
            title={`${UNDO_HINT} · 检查点 ${lastCheckpoint.hash}（${lastCheckpoint.label}）`}>
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 3v5h5M3.05 13A9 9 0 106 5.3L3 8" />
            </svg>
            {gitBusy ? '撤销中…' : undoArmed ? '确认撤销？' : '撤销本轮更改'}
          </button>
        )}
        {kbSavedTip && (
          <span className="text-[10.5px] px-2 py-0.5 rounded-full shrink-0" style={{ background: `${c.toolOk}1a`, color: c.toolOk }}>
            已存入知识库（对话 笔记本）
          </span>
        )}
        {/* Git 检查点面板入口 */}
        <button onClick={() => setShowGit(v => !v)}
          className="h-6 px-2 rounded-full flex items-center gap-1 text-[10.5px] font-medium shrink-0 transition-colors"
          style={{ background: showGit ? `${c.accent}12` : c.bgInput, color: showGit ? c.accent : c.textTertiary }}
          title="Git 检查点：状态 / 历史 / 差异 / 回滚" aria-label="Git 检查点">
          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v18m-7-9h14" />
          </svg>
          Git
        </button>
        {/* 操作项：悬停显形，功能全保留 */}
        <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
        <button onClick={browseWorkDir} className="px-2 py-0.5 rounded-md text-[10.5px] font-medium shrink-0"
          style={{ background: c.bgInput, color: c.textTertiary }}>
          选择…
        </button>
        {ownWorkDir && (
          <button onClick={() => setSessionWorkDir('')} className="px-2 py-0.5 rounded-md text-[10.5px] shrink-0"
            style={{ color: c.textMuted }} title="恢复跟随全局" aria-label="恢复跟随全局工作目录">
            重置
          </button>
        )}
        {/* 宽屏模式：加宽正文到 1100px */}
        <button onClick={() => {
          const next = localStorage.getItem('lyclaw_chat_wide') === '1' ? '0' : '1'
          try { localStorage.setItem('lyclaw_chat_wide', next) } catch {}
          window.dispatchEvent(new Event('chat-wide-changed'))
        }}
          className="px-2 py-0.5 rounded-md text-[10.5px] shrink-0"
          style={{ color: localStorage.getItem('lyclaw_chat_wide') === '1' ? c.accent : c.textTertiary }}
          title="宽屏 / 标准 正文宽度切换" aria-label="切换正文宽度">
          宽屏
        </button>
        {/* 大纲导航：列出全部用户消息，点击滚动定位 */}
        {messages.length > 3 && (
          <div className="relative">
            <button onClick={() => setShowOutline(v => !v)}
              className="px-2 py-0.5 rounded-md text-[10.5px] shrink-0"
              style={{ color: showOutline ? c.accent : c.textTertiary }} title="对话大纲：快速跳转任意提问" aria-label="对话大纲">
              大纲
            </button>
            {showOutline && (
              <div className="absolute right-0 top-7 z-40 rounded-lg py-1 shadow-lg w-64 max-h-72 overflow-y-auto scrollbar-thin glass-strong"
                style={{ border: `1px solid ${c.border}` }} onMouseLeave={() => setShowOutline(false)}>
                {messages.map((m, i) => m.role === 'user' ? (
                  <button key={m.id} onClick={() => {
                    setShowOutline(false)
                    const el = document.querySelector(`[data-msg-idx="${i}"]`)
                    el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }}
                    className="w-full text-left px-3 py-1.5 text-[11.5px] truncate transition-colors hover:opacity-70"
                    style={{ color: c.text }} title={m.content}>
                    {i / 2 + 1}. {m.content.replace(/\n/g, ' ').slice(0, 40) || '（空）'}
                  </button>
                ) : null)}
              </div>
            )}
          </div>
        )}
        <button onClick={playAllTts} disabled={messages.length === 0}
          className="px-2 py-0.5 rounded-md text-[10.5px] shrink-0 disabled:opacity-30"
          style={{ color: ttsPlay?.running ? c.accent : c.textTertiary }}
          title={ttsPlay?.running ? `连续朗读中（${(ttsPlay.idx || 0) + 1}/${ttsPlay.total}）· 点击停止` : '连续朗读全部回复（再点停止）'} aria-label="连续朗读">
          {ttsPlay?.running ? `朗读 ${(ttsPlay.idx || 0) + 1}/${ttsPlay.total}` : '连续朗读'}
        </button>
        <button onClick={() => setShowExportMenu(v => !v)} disabled={messages.length === 0}
          className="px-2 py-0.5 rounded-md text-[10.5px] shrink-0 disabled:opacity-30"
          style={{ color: c.textTertiary }} title="导出对话（Markdown / 公文红头 / 纯文本 / JSON）" aria-label="导出对话">
          导出
        </button>
        </div>
        {showExportMenu && (
          <div className="absolute right-4 top-9 z-30 rounded-lg py-1 shadow-lg w-40 glass-strong"
            style={{ border: `1px solid ${c.border}` }} onMouseLeave={() => setShowExportMenu(false)}>
            {([
              ['md', EXPORT_META.md.label],
              ['doc', EXPORT_META.doc.label],
              ['html', EXPORT_META.html.label],
              ['gongwen', EXPORT_META.gongwen.label],
              ['gongwen-doc', EXPORT_META['gongwen-doc'].label],
              ['txt', EXPORT_META.txt.label],
              ['json', EXPORT_META.json.label],
              ['kb', '存入知识库'],
            ] as [ExportFormat | 'kb', string][]).map(([fmt, label]) => (
              <button key={fmt} onClick={() => { doExport(fmt); setShowExportMenu(false) }}
                className="w-full text-left px-3 py-1.5 text-[12px] transition-colors hover:opacity-70"
                style={{ color: fmt === 'kb' ? '#0b6b4f' : c.text }}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="flex-1 flex min-h-0">
        {/* Main chat column */}
        <div className="flex-1 flex flex-col min-w-0">
        <div className="flex-1 flex flex-col min-h-0">
          {messages.length === 0 ? (
            <>
              <WelcomeHero onPick={(text: string) => { setTimeout(() => sendRef.current(text), 100) }} />
              <div className="shrink-0">
                <MessageInput
                  sessionId={sessionId}
                  incomingScreenshot={incomingScreenshot}
                  onScreenshotConsumed={onScreenshotConsumed}
                  onSend={handleSendQueued}
                  onOpenResearch={onOpenResearch}
                  planMode={planMode}
                  onTogglePlanMode={handleTogglePlanMode}
                  queueCount={queue.length}
                  currentModel={chatSettings.model}
                  onModelChange={onModelChange}
                  messages={messages}
                  settings={chatSettings}
                />
              </div>
            </>
          ) : (
            <>
              <ChatView
                messages={messages}
                streamingId={streamingId}
                chatMode={chatMode}
                onAbort={abort}
                onQuickSend={handleQuickSend}
                onRegenerate={handleRegenerate}
                onRegenerateAt={handleRegenerateAt}
                onOpenBrowser={onOpenBrowser}
                onRollback={handleRollback}
                onEditMessage={handleEditMessage}
                sessionId={sessionId}
              contextLimit={Number(settings.contextWindow) || 0}
            />
              {goal && goalDismissed !== goal.text + goal.status && (
                <div className="px-6 pt-1 pb-2 shrink-0">
                  <GoalCard goal={goal} onStop={stopGoal} onDismiss={() => setGoalDismissed(goal.text + goal.status)} />
                </div>
              )}
              {plan && plan.steps.length > 0 && (
                <div className="px-6 pt-1 pb-2 shrink-0">
                  <PlanCard plan={plan} onClear={clearPlan}
                    planModeOn={planMode}
                    planApproved={planApproved}
                    onApprove={(fb?: string) => approvePlan(fb)}
                    onExitPlanMode={exitPlanMode} />
                </div>
              )}
              <MessageInput
                sessionId={sessionId}
                incomingScreenshot={incomingScreenshot}
                onScreenshotConsumed={onScreenshotConsumed}
                onSend={handleSendQueued}
                  onOpenResearch={onOpenResearch}
                  planMode={planMode}
                  onTogglePlanMode={handleTogglePlanMode}
                queueCount={queue.length}
                queueItems={queue}
                onRemoveQueued={removeQueued}
                currentModel={chatSettings.model}
                onModelChange={onModelChange}
                messages={messages}
                settings={chatSettings}
              />
            </>
          )}
          {error && (
            <div className="px-6 py-2 text-xs shrink-0" style={{ color: c.toolErr }}>{error}</div>
          )}
        </div>
        </div>

        {/* Side panel toggle —— 默认极淡，悬停显形（ChatGPT 风格克制的边缘控件） */}
        <button
          onClick={() => setShowPanel(v => !v)}
          className="group/panel w-6 shrink-0 flex flex-col items-center justify-center gap-2 border-l transition-colors"
          style={{ borderColor: c.borderLight, background: showPanel ? `${c.accent}10` : 'transparent' }}
          title={showPanel ? '收起面板' : '打开右侧面板（文件 / 终端 / 浏览器 / 子Agent）'}>
          <svg className="w-3.5 h-3.5 opacity-25 group-hover/panel:opacity-100 transition-opacity" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}
            style={{ color: showPanel ? c.accent : c.textMuted, transform: showPanel ? 'rotate(180deg)' : 'none', transition: 'transform .2s, opacity .15s' }}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M8 9l-3 3 3 3m8 0h3M4 6a2 2 0 012-2h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V6z" />
          </svg>
          {!showPanel && (
            <div className="flex flex-col items-center gap-2 opacity-0 group-hover/panel:opacity-100 transition-opacity">
              <MiniDot label="文" active={panelTab === 'files'} onClick={(e) => { e.stopPropagation(); changePanelTab('files') }} />
              <MiniDot label="端" active={panelTab === 'terminal'} onClick={(e) => { e.stopPropagation(); changePanelTab('terminal') }} />
              <MiniDot label="浏" active={panelTab === 'browser'} onClick={(e) => { e.stopPropagation(); changePanelTab('browser') }} />
              <MiniDot label="子" active={panelTab === 'subagent'} onClick={(e) => { e.stopPropagation(); changePanelTab('subagent') }} />
            </div>
          )}
        </button>

        {/* Side panel */}
        {showPanel && (
          <div className="w-[340px] shrink-0 min-h-0">
            <ChatSidePanel workDir={effectiveWorkDir} mainMessages={messages} settings={chatSettings}
              tab={panelTab} onTabChange={changePanelTab} browserUrl={browserUrl} />
          </div>
        )}

        {/* Git 检查点面板 */}
        {showGit && (
          <div className="w-[340px] shrink-0 min-h-0 border-l" style={{ borderColor: c.border }}>
            <GitPanel workDir={effectiveWorkDir} onClose={() => setShowGit(false)} refreshSignal={gitRefresh} />
          </div>
        )}
      </div>
    </div>
  )
}

function MiniDot({ label, active, onClick }: { label: string; active: boolean; onClick: (e: React.MouseEvent) => void }) {
  const { c } = useTheme()
  return (
    <button onClick={onClick}
      className="w-4 h-4 rounded text-[8px] font-medium flex items-center justify-center transition-colors"
      style={{ background: active ? c.accent : c.bgInput, color: active ? '#fff' : c.textTertiary }}>
      {label}
    </button>
  )
}

// memo（v14.11.5）：配合 App 侧稳定回调，隐藏标签在任意其他标签流式时不再重渲染
export default memo(ChatTab)
