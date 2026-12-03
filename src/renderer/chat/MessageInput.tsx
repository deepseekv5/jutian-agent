import { useState, useRef, useEffect, useCallback, useMemo, memo } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import type { AttachedFile, Message, Settings } from '../types'
import { BUILTIN_TOOLS } from '../types'
import ContextGauge, { type ContextPart } from './ContextGauge'
import { buildChatSystemPrompt } from '../engine/chatPrompt'
import { refreshSkillManifest } from '../engine/skillManifest'
import { estimateTokens, guessModelContext } from '../utils/tokens'
import { ASSISTANT_NAME } from '../brand'
import { MODE_ACCENT, GONGWEN_PROMPT } from '../../shared/chatModes'
import { PROMPT_TEMPLATES } from '../../shared/promptTemplates'
import { hhmmss } from '../utils/datetime'
import { pickDroppedFiles, dragHint } from '../utils/dragDrop'
import { selfCheck, shouldBlock } from '../engine/selfCheck'
import { effectiveApiKey } from '../store/storage'
import { loadClipHistory, removeClipItem, type ClipItem } from '../utils/clipboardHistory'
import { baseName } from '../utils/pathName'
import { matchTrigger, snippetVars } from '../../shared/snippets'
import { loadSnippets } from '../store/snippets'
import { pasteDisposition, pastedFileName, dedupeAttachments, exceedsSizeLimit, humanSize, MAX_AUDIO_BYTES } from '../../shared/attachments'
import { readDraft, saveDraft, dropDraft } from '../store/drafts'
import { inputStats } from '../../shared/drafts'
import { fetchCompat } from '../api'

interface InstalledSkill { name: string; display_name?: string; description?: string; version?: string }

interface Props {
  onSend: (content: string, selectedSkillIds?: string[], attachedFiles?: AttachedFile[], sendOpts?: { accessLevel?: string; thinking?: string; swarm?: boolean; team?: any; chatMode?: 'general' | 'coding'; kb?: boolean; goal?: string }) => void
  /** 打开深度调研专属工作台，参数为当前输入框内容（带过去当初始问题） */
  onOpenResearch?: (seed?: string) => void
  planMode?: boolean
  onTogglePlanMode?: () => void
  disabled?: boolean
  /** 消息队列长度：流式中发送会排队 */
  queueCount?: number
  /** 待发消息队列（可视化，可单条取消） */
  queueItems?: { id: string; content: string }[]
  onRemoveQueued?: (id: string) => void
  /** 全局截图派发下来的 dataURL */
  incomingScreenshot?: string | null
  onScreenshotConsumed?: () => void
  currentModel?: string
  onModelChange?: (model: string) => void
  messages?: Message[]
  settings?: Settings
  /** 当前会话 id：用于草稿按会话隔离 */
  sessionId?: string
}

/** 思考程度档位 —— id 与 useChat 的 thinkText 键一一对应 */
const THINK_LEVELS = [
  { id: 'none', label: '关闭', hint: '直接作答，不展开推理' },
  { id: 'low', label: '低', hint: '简短思考后作答' },
  { id: 'medium', label: '中', hint: '适度思考后作答' },
  { id: 'high', label: '高', hint: '深入思考，权衡多种方案' },
  { id: 'max', label: '最大', hint: '穷举关键细节后再作答' },
]
const THINK_DEFAULT = 'medium'
/** 档位强调色（随强度递进） */
const THINK_COLORS: Record<string, string> = {
  none: '#9ca3af', low: '#6ee7b7', medium: '#34d399', high: '#10b981', max: '#047857',
}

/** 单次任务模式开关 */
type ModeKey = 'plan' | 'search' | 'draw' | 'dev' | 'swarm' | 'gongwen'

const MODES: { key: ModeKey; label: string; color: string; title: string; icon: string }[] = [
  { key: 'plan', label: '规划', color: '#d97706', title: '任务规划：先拆解步骤再逐步执行', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4' },
  { key: 'search', label: '联网', color: '#2563eb', title: '联网搜索（web_search）', icon: 'M21 12a9 9 0 01-9 9m9-9a9 9 0 00-9-9m9 9H3m9 9a9 9 0 01-9-9m9 9c1.657 0 3-4.03 3-9s-1.343-9-3-9m0 18c-1.657 0-3-4.03-3-9s1.343-9 3-9m-9 9a9 9 0 019-9' },
  { key: 'draw', label: '画画', color: '#0891b2', title: 'AI 画画（image_generate）', icon: 'M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z' },
  { key: 'dev', label: '造技能', color: '#16a34a', title: '开发新的 Skill（create_skill）', icon: 'M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z' },
  { key: 'gongwen', label: '公文', color: '#c7000b', title: '公文写作（GB/T 9704 规范：通知/请示/报告/批复/函/纪要）', icon: 'M6 2h9l5 5v15H6V2zm8 1.5V8h4.5M9 12h8M9 15.5h8M9 19h5' },
  { key: 'swarm', label: '集群', color: '#0891b2', title: 'Agent 集群：多智能体拆解并协作执行', icon: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z' },
]

const SWARM_TEAM_OPTIONS = [
  { id: 'auto', label: '自动' },
  { id: 'writing', label: '写作' },
  { id: 'dev', label: '开发' },
  { id: 'research', label: '研究' },
  { id: 'employees', label: '员工团队（可@接力）' },
]

/** 斜杠命令：输入 / 快速启用模式与工具（runs 引用组件内函数，定义在组件内部） */
type SlashCmd = { cmd: string; label: string; hint: string; key: string }
const SLASH_COMMANDS: SlashCmd[] = [
  { cmd: '联网', label: '联网搜索', hint: '开启 web_search 联网模式', key: 'search' },
  { cmd: '规划', label: '任务规划', hint: '先拆解步骤再逐步执行', key: 'plan' },
  { cmd: '画画', label: 'AI 画画', hint: 'image_generate 生成图片', key: 'draw' },
  { cmd: '公文', label: '公文写作', hint: 'GB/T 9704 党政机关公文规范', key: 'gongwen' },
  { cmd: '造技能', label: '开发技能', hint: 'create_skill 开发新 Skill', key: 'dev' },
  { cmd: '集群', label: 'Agent 集群', hint: '多智能体拆解协作', key: 'swarm' },

  { cmd: '知识库', label: '知识库增强', hint: 'RAG 检索笔记/索引', key: 'kb' },
  { cmd: '截图', label: '截图提问', hint: '框选屏幕区域提问', key: 'shot' },
  { cmd: '定时', label: '定时发送', hint: '2 分钟后自动发出（v14.8）', key: 'sched' },
  { cmd: '改写', label: 'AI 改写草稿', hint: '润色后填回输入框（v14.8）', key: 'rewrite' },
  { cmd: '朗读', label: '朗读最后回复', hint: '朗读最新一条 AI 消息（v14.8）', key: 'readaloud' },
  { cmd: '编码', label: 'Coding 模式', hint: '工作目录边界 + 工具优先', key: 'coding' },
  { cmd: '通用', label: '通用模式', hint: '日常对话', key: 'general' },
  { cmd: '思考低', label: '思考:低', hint: '简短思考，更快回复', key: 'think-low' },
  { cmd: '思考高', label: '思考:高', hint: '深入推理，权衡方案', key: 'think-high' },
  { cmd: '思考最大', label: '思考:最大', hint: '穷举关键细节后作答', key: 'think-max' },

  // v12.1：把新面板接进入口（命令名都是中文，与上面风格一致）
  { cmd: '导出', label: '导出会话', hint: 'Markdown · 可筛选', key: 'export' },
  { cmd: '模板', label: '提示词模板', hint: '10 个常用模板', key: 'templates' },
  { cmd: '片段', label: '代码片段库', hint: '触发器一键展开', key: 'snippets' },
  { cmd: '用量', label: '用量与成本', hint: 'Token 趋势 / 花费', key: 'usage' },
  { cmd: '诊断', label: '环境自检', hint: '一键检查并复制报告', key: 'diagnostics' },
  { cmd: '待办', label: '待办清单', hint: 'AI 维护的工作清单', key: 'todos' },
  { cmd: '对比', label: '多模型对比', hint: '同一问题并行生成', key: 'compare' },
  { cmd: '备份', label: '数据备份', hint: '导出/导入', key: 'backup' },
  // 1024 彩蛋（v12.3）：只在节日窗口出现，平时搜不到
  { cmd: '1024', label: '1024 彩蛋', hint: '程序员节快乐', key: 'egg1024' },
]

const MODES_OFF: Record<ModeKey, boolean> = { plan: false, search: false, draw: false, dev: false, swarm: false, gongwen: false }

// ─── composer 状态条：模式 · 模型 · 工作目录 · git 分支（学 ClerkBox 输入框上方的状态行）───
function ComposerStatusBar({ chatMode, modelLabel, workDir, disabled, engine, onSwitchEngine }: { chatMode: 'general' | 'coding'; modelLabel: string; workDir: string; disabled?: boolean; engine?: string; onSwitchEngine?: () => void }) {
  const { c } = useTheme()
  const { lang } = useLanguage()
  const [git, setGit] = useState<{ branch: string; changes: number } | null>(null)
  useEffect(() => {
    let alive = true
    setGit(null)
    if (!workDir) return
    const t = setTimeout(() => {
      fetchCompat(`/api/git/status?dir=${encodeURIComponent(workDir)}`)
        .then(r => r.json())
        .then(d => { if (alive && d?.success && d.isRepo) setGit({ branch: String(d.branch || ''), changes: (d.changes || []).length }) })
        .catch(() => {})
    }, 400)
    return () => { alive = false; clearTimeout(t) }
  }, [workDir, disabled])
  const base = workDir ? workDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : ''
  // 模式色与空态/切换器同源（shared/chatModes）：办公绿 / 编程蓝，一眼可辨。
  // v16.5.1：|| general 兜底——模式值来源多（localStorage/props），绝不让 mode 变 undefined
  const mode = MODE_ACCENT[chatMode] || MODE_ACCENT.general
  return (
    <div className="flex items-center gap-2 px-1 pb-1.5 text-[10.5px] min-w-0" style={{ color: c.textMuted }}>
      <span className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded"
        style={{ background: `${mode.color}12`, color: mode.color }}>
        <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: mode.color }} />
        {lang === 'en' ? mode.en : mode.zh}
      </span>
      <button type="button" onClick={onSwitchEngine} title="点击切换 JT Core 内核"
        className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded transition-colors"
        style={{ background: (engine === 'ultra' || engine === 'super') ? '#c7000b18' : `${c.accent}12`, color: (engine === 'ultra' || engine === 'super') ? '#c7000b' : c.accent }}>
        <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M10.5 6h3M10.5 18h3M6 10.5v3M18 10.5v3M8 8h8v8H8z" /></svg>
        {engine === 'super' ? 'Super' : engine === 'auto' ? 'Auto' : engine === 'ultra' ? 'Ultra' : engine === 'harness' ? 'Harness' : 'Pro+'}
      </button>
      <span className="font-mono truncate max-w-[180px] composer-status-secondary" title={modelLabel}>{modelLabel || '未配置模型'}</span>
      {base && (
        <span className="inline-flex items-center gap-1 truncate max-w-[160px] composer-status-secondary" title={workDir}>
          <svg className="w-2.5 h-2.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" /></svg>
          <span className="truncate">{base}</span>
        </span>
      )}
      {git && (
        <span className="inline-flex items-center gap-1 shrink-0 composer-status-secondary" title={`分支 ${git.branch}${git.changes ? ` · ${git.changes} 处变更` : ''}`}>
          <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M12 3v6m0 0l-3-3m3 3l3-3M6 9a3 3 0 100-6 3 3 0 000 6zm12 0a3 3 0 100-6 3 3 0 000 6zM6 9v6a3 3 0 003 3h6a3 3 0 003-3V9" /></svg>
          <span className="font-mono">{git.branch}</span>
          {git.changes > 0 && <span className="font-mono">+{git.changes}</span>}
        </span>
      )}
    </div>
  )
}

function MessageInput({ onSend, onOpenResearch, planMode, onTogglePlanMode, disabled, currentModel, onModelChange, messages, settings, queueCount = 0, queueItems, onRemoveQueued, incomingScreenshot, onScreenshotConsumed, sessionId }: Props) {
  // 草稿恢复（v12.1）：切会话或意外关窗后不丢正在打的内容
  const [value, setValue] = useState(() => readDraft(sessionId || ''))
  // 输入统计（v12.1）：字数 / 估算 token / 估算花费，随输入实时更新
  const stats = useMemo(() => inputStats(value), [value])
  const [showToolbar, setShowToolbar] = useState(false)
  const [selectedSkillIds, setSelectedSkillIds] = useState<string[]>([])
  const [installedSkills, setInstalledSkills] = useState<InstalledSkill[]>([])
  const [showSkillSelector, setShowSkillSelector] = useState(false)
  const [isListening, setIsListening] = useState(false)
  const [sttError, setSttError] = useState('')
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([])
  const [transcribing, setTranscribing] = useState(false)
  const [volume, setVolume] = useState(0)
  const [focused, setFocused] = useState(false)
  // 对话模式：通用 / Coding（全局记忆，随时切换）。
  // v16.5.1 崩溃修复：localStorage 可能存着非法值（'chat' 是 App 层的对话模式标记、
  // 也可能被外部写进任意脏值）——直接 as-cast 后 MODE_ACCENT[chatMode] 取到 undefined，
  // ComposerStatusBar 里 mode.color 白屏。读时归一，非法值一律归 general。
  const [chatMode, setChatMode] = useState<'general' | 'coding'>(() => (localStorage.getItem('lyclaw_chat_mode') === 'coding' ? 'coding' : 'general'))
  const switchChatMode = (m: 'general' | 'coding') => { setChatMode(m); try { localStorage.setItem('lyclaw_chat_mode', m) } catch {} }

  // 草稿自动保存：输入停顿 800ms 落盘一次。
  // 逐字写 localStorage 会在大段粘贴时卡输入（同步 IO），所以必须防抖。
  useEffect(() => {
    if (!sessionId) return
    const t = setTimeout(() => saveDraft(sessionId, value), 800)
    return () => clearTimeout(t)
  }, [value, sessionId])

  // 切换会话时：把旧草稿存好，再把新会话的草稿读进来
  // 统一草稿存储（v14.9）：此前并存两套互不读取的草稿（drafts 桶 + lyclaw_draft_* 裸键），
  // 后写的裸键版本胜出，drafts 桶写了个寂寞。现在只认 drafts 桶，旧裸键数据首读迁移。
  const draftSessionRef = useRef(sessionId)
  useEffect(() => {
    if (draftSessionRef.current === sessionId) return
    const prev = draftSessionRef.current
    if (prev) saveDraft(prev, value)
    draftSessionRef.current = sessionId
    let text = readDraft(sessionId || '')
    if (!text && sessionId) {
      // 旧版本数据迁移：裸键有值而桶里没有 → 搬进桶并清掉裸键
      try {
        const legacy = localStorage.getItem('lyclaw_draft_' + sessionId)
        if (legacy) { text = legacy; saveDraft(sessionId, legacy); localStorage.removeItem('lyclaw_draft_' + sessionId) }
      } catch { /* ignore */ }
    }
    setValue(text)
    // 只在 sessionId 变化时执行，value 不参与依赖（否则每次打字都会重跑）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // 模板库 / 片段库点击「填入输入框」→ 追加到当前草稿（不覆盖已有内容）。
  // 用事件而不是 context：这两个面板是懒加载的独立标签页，共享 context
  // 会把它们并进首屏 chunk（vite 懒加载坑，见记忆）。
  useEffect(() => {
    const onInsert = (e: Event) => {
      const text = String((e as CustomEvent).detail ?? '')
      if (!text) return
      setValue((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${text}` : text))
    }
    window.addEventListener('insert-into-input', onInsert)
    return () => window.removeEventListener('insert-into-input', onInsert)
  }, [])
  // 侧栏顶部的 编程/办公 切换 → 同步到本 composer
  useEffect(() => {
    const h = () => setChatMode((localStorage.getItem('lyclaw_chat_mode') as 'general' | 'coding') || 'general')
    window.addEventListener('chat-mode-changed', h)
    return () => window.removeEventListener('chat-mode-changed', h)
  }, [])
  const [thinking, setThinking] = useState<string>(() => {
    try {
      const v = localStorage.getItem('lyclaw_thinking')
      if (v && THINK_LEVELS.some(l => l.id === v)) return v
    } catch {}
    return THINK_DEFAULT
  })
  const [showThinking, setShowThinking] = useState(false)
  const [modes, setModes] = useState<Record<ModeKey, boolean>>(MODES_OFF)
  // 知识库开关（粘性：整段对话保持；默认关，避免每次悄悄注入并花 embedding）
  const [kbOn, setKbOn] = useState<boolean>(() => { try { return localStorage.getItem('lyclaw_kb_on') === '1' } catch { return false } })
  // 目标模式开关：开启后下一条消息作为「目标」，评估器逐轮检查、未达成自动续跑（≤3 轮）
  const [goalOn, setGoalOn] = useState(false)
  // 深度调研开关：本轮输入作为调研问题，服务端编排检索→抓取→带引用报告
  // 本次权限档位（粘性）：ask=需确认 / edit=可编辑 / full=完全访问；useChat 据此注入权限提示
  const [access, setAccess] = useState<string>(() => { try { return localStorage.getItem('lyclaw_access_level') || 'edit' } catch { return 'edit' } })
  const pickAccess = (v: string) => { setAccess(v); try { localStorage.setItem('lyclaw_access_level', v) } catch {} }
  const toggleKb = () => setKbOn(v => { const n = !v; try { localStorage.setItem('lyclaw_kb_on', n ? '1' : '0') } catch {} return n })
  const [swarmTeam, setSwarmTeam] = useState<string>('auto')
  const analyserRef = useRef<AnalyserNode | null>(null)
  const rafRef = useRef<number | null>(null)
  const mediaRecorderRef = useRef<any>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const { c, theme } = useTheme()
  const { t } = useLanguage()
  // 读设计 token（v14.11.5）：不再各写一份玻璃色，与 --glass-bg-strong 保持同源
  const glass = theme === 'dark'
    ? 'var(--glass-bg-strong, rgba(36,36,40,0.72))'
    : 'var(--glass-bg-strong, rgba(255,255,255,0.72))'

  // --- 语音输入 ---
  const sendWav = useCallback(async (chunks: Float32Array[]) => {
    const totalLen = chunks.reduce((s, c) => s + c.length, 0)
    if (totalLen < 1600) return
    const pcm = new Int16Array(totalLen)
    let offset = 0
    for (const c of chunks) { for (let i = 0; i < c.length; i++) { pcm[offset++] = Math.max(-32768, Math.min(32767, Math.round(c[i] * 32768))) } }
    const header = new ArrayBuffer(44)
    const dv = new DataView(header)
    const writeStr = (pos: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(pos + i, s.charCodeAt(i)) }
    writeStr(0, 'RIFF'); dv.setUint32(4, 36 + pcm.byteLength, true); writeStr(8, 'WAVE'); writeStr(12, 'fmt '); dv.setUint32(16, 16, true)
    dv.setUint16(20, 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true)
    writeStr(36, 'data'); dv.setUint32(40, pcm.byteLength, true)
    const wav = new Blob([header, pcm.buffer], { type: 'audio/wav' })
    setTranscribing(true)
    try {
      const formData = new FormData(); formData.append('audio', wav, 'recording.wav')
      const res = await fetchCompat('/api/speech-to-text', { method: 'POST', body: formData })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json()
      const text = data?.text || ''
      if (text) setValue(prev => prev.trim() ? prev + ' ' + text : text)
      else setSttError('未识别到语音')
    } catch (e: any) { setSttError(e.message || '语音识别失败') }
    finally { setTranscribing(false) }
  }, [])

  const startVolumeMeter = useCallback((stream: MediaStream, audioCtx: AudioContext, source: MediaStreamAudioSourceNode) => {
    const analyser = audioCtx.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.55
    source.connect(analyser)
    analyserRef.current = analyser
    const data = new Uint8Array(analyser.frequencyBinCount)
    // 节流 ~10Hz（v14.11.5）：每帧 setVolume 会让整个 MessageInput 60fps 重渲染；
    // 波形是视觉动画，10Hz 足够顺滑
    let lastEmit = 0
    const loop = (t: number) => {
      analyser.getByteFrequencyData(data)
      let sum = 0
      for (let i = 0; i < data.length; i++) sum += data[i]
      const avg = sum / data.length / 255
      if (t - lastEmit >= 100) { lastEmit = t; setVolume(Math.min(1, avg * 2.2)) }
      rafRef.current = requestAnimationFrame(loop)
    }
    loop(0)
  }, [])

  const stopVolumeMeter = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    analyserRef.current = null
    setVolume(0)
  }, [])

  // ─── 语音输入：优先使用浏览器原生 SpeechRecognition（实时转写、无需上传音频）───
  //     若浏览器不支持或语音服务不可用，则自动回退到服务端识别引擎。
  const [browserSttBroken, setBrowserSttBroken] = useState(false)
  const [sttEngine, setSttEngine] = useState<'browser' | 'server' | null>(null)
  const speechRef = useRef<any>(null)
  const baseTextRef = useRef('')
  const finalTextRef = useRef('')

  // v18.9.15：卸载即释放麦克风——此前监听中关掉聊天标签页，服务端 STT 的
  // stream/AudioContext/rAF 只靠 60s 超时兜底（麦克风最长多开 60s、音量循环
  // 空转），浏览器 STT 的 recognition 也只在手动 toggle 时停。
  // 只释放不发送：卸载=放弃本次口述，不发半截音频。
  useEffect(() => () => {
    try { speechRef.current?.stop() } catch { /* 已停止 */ }
    const rec = mediaRecorderRef.current
    if (rec) {
      try { clearTimeout(rec._timeout) } catch { /* 无超时 */ }
      try {
        rec.processor?.disconnect(); rec.source?.disconnect()
        void rec.audioCtx?.close?.()
        rec.stream?.getTracks?.().forEach((t: MediaStreamTrack) => t.stop())
      } catch { /* 已释放 */ }
      stopVolumeMeter()
    }
  }, [stopVolumeMeter])

  const browserSttCtor = () => (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition

  const startBrowserSTT = useCallback((): boolean => {
    const Ctor = browserSttCtor()
    if (!Ctor) return false
    try {
      const rec = new Ctor()
      rec.lang = 'zh-CN'
      rec.continuous = true
      rec.interimResults = true
      rec.maxAlternatives = 1

      baseTextRef.current = value.trim()
      finalTextRef.current = ''

      rec.onresult = (e: any) => {
        let interim = ''
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const r = e.results[i]
          if (r.isFinal) finalTextRef.current += r[0].transcript
          else interim += r[0].transcript
        }
        const base = baseTextRef.current
        setValue((((base ? base + ' ' : '') + finalTextRef.current + interim)).replace(/\s+$/, ''))
      }
      rec.onerror = (e: any) => {
        const err = String(e?.error || '')
        if (err === 'no-speech') { setSttError('未检测到语音'); return }
        if (err === 'aborted') return
        // 浏览器语音服务不可用 → 标记并回退到服务端
        setBrowserSttBroken(true)
        setSttError('浏览器语音识别不可用，已切换为本地识别引擎')
      }
      rec.onend = () => { speechRef.current = null; setIsListening(false) }

      rec.start()
      speechRef.current = rec
      setIsListening(true)
      setSttEngine('browser')
      setSttError('')
      return true
    } catch {
      return false
    }
  }, [value])

  // 服务端识别（回退路径）
  const startServerSTT = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const audioCtx = new AudioContext({ sampleRate: 16000 })
      const source = audioCtx.createMediaStreamSource(stream)
      const processor = audioCtx.createScriptProcessor(4096, 1, 1)
      const chunks: Float32Array[] = []
      source.connect(processor); processor.connect(audioCtx.destination)
      processor.onaudioprocess = (e) => { chunks.push(new Float32Array(e.inputBuffer.getChannelData(0))) }
      const rec = { stream, audioCtx, source, processor, chunks }
      mediaRecorderRef.current = rec as any; setIsListening(true)
      setSttEngine('server')
      startVolumeMeter(stream, audioCtx, source)
      const timeout = setTimeout(async () => {
        setIsListening(false); stopVolumeMeter()
        try { rec.processor.disconnect(); rec.source.disconnect(); await rec.audioCtx.close(); rec.stream.getTracks().forEach(t => t.stop()) } catch {}
        await sendWav(rec.chunks)
      }, 60000);
      (rec as any)._timeout = timeout
      ;(rec as any).stop = async () => { clearTimeout(timeout); setIsListening(false); stopVolumeMeter(); try { rec.processor.disconnect(); rec.source.disconnect(); await rec.audioCtx.close(); rec.stream.getTracks().forEach(t => t.stop()) } catch {}; if (rec.chunks.length) await sendWav(rec.chunks) }
    } catch (e: any) { setSttError(e.message || '麦克风不可用') }
  }, [sendWav, startVolumeMeter, stopVolumeMeter])

  const toggleListening = useCallback(async () => {
    setSttError('')
    if (isListening) {
      if (speechRef.current) { try { speechRef.current.stop() } catch {} }
      else mediaRecorderRef.current?.stop?.()
      return
    }
    if (!browserSttBroken && browserSttCtor()) {
      if (startBrowserSTT()) return
      setBrowserSttBroken(true)
    }
    await startServerSTT()
  }, [isListening, browserSttBroken, startBrowserSTT, startServerSTT])

  const fileInputRef = useRef<HTMLInputElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)

  /** 音频附件在输入条显示 ♪ 标识 */
  const isAudioFileName = (name: string) => /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|amr|wma|webm)$/i.test(String(name || ''))
  /** 删附件：按位置删（无磁盘路径的音频/粘贴文件 path 均为空，不能按 path 过滤） */
  const removeAttached = (_file: AttachedFile, idx: number) => {
    setAttachedFiles(prev => prev.filter((_, i) => i !== idx))
  }


  /** 选音频 → 挂为附件（v14.7）：发送时先经 MiMo 识别、结果连同问题交主模型，回复自动语音播报 */
  const handleAudioPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    if (!files.length) return
    const oversized = files.find(f => f.size > MAX_AUDIO_BYTES)
    if (oversized) {
      window.dispatchEvent(new CustomEvent('chat-error-toast', { detail: `音频太大（${humanSize(oversized.size)}），上限 20MB` }))
      return
    }
    setAttachedFiles(prev => dedupeAttachments([...prev, ...files.map(f => ({ path: '', name: f.name, size: f.size, file: f }))]))
  }

  const handleFileUpload = useCallback(async () => {
    const api = (window as any).electronAPI
    if (api?.openFileDialog) {
      try {
        const paths: string[] = await api.openFileDialog()
        if (!paths?.length) return
        setAttachedFiles(prev => { const existing = new Set(prev.map(f => f.path)); return [...prev, ...paths.map(p => ({ path: p, name: baseName(p) || p, size: 0 })).filter(f => !existing.has(f.path))] })
      } catch {}
      return
    }
    fileInputRef.current?.click()
  }, [])

  const handleNativeFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files; if (!files?.length) return
    setAttachedFiles(prev => { const existing = new Set(prev.map(x => x.name)); return [...prev, ...Array.from(files).map(f => ({ path: '', name: f.name, size: f.size, file: f })).filter(x => !existing.has(x.name))] })
    e.target.value = ''
  }, [])

  // ─── 拖拽入图：整个 composer 是拖放区 ───
  // 免费模型离线兜底：与 src/shared/opencodeZen.ts 的 ZEN_FREE_MODELS 保持一致，
  // 再加 Pollinations 的 keyless 档。拉不到在线清单时选择器也不能空着。
  const FREE_FALLBACK = [
    'big-pickle', 'mimo-v2.6-flash-free', 'nemotron-3.5-lightning-free',
    'step-5-preview-free', 'longcat-2.5-preview-free', 'space-bunny-free', 'openai-fast',
  ]

  // ─── 模型下拉：显示当前供应商的全部模型，打开时实时拉取 ───
  // 之前只读 settings.models（静态存的一份，来自设置页那一次拉取），
  // 换供应商或上游新增模型后这里不会更新。改为每次展开下拉就重新拉，
  // 并保留已选值——上游暂时拉不到时不能把用户当前模型弄丢。
  const [liveModels, setLiveModels] = useState<string[]>([])
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelsErr, setModelsErr] = useState('')
  // 免费模型（v12.4）：不配置任何供应商也能选——默认就显示全部免费档。
  // 从 /api/free-models 取（服务端有缓存），失败退回内置离线清单。
  const [freeModels, setFreeModels] = useState<string[]>(FREE_FALLBACK)
  useEffect(() => {
    let dead = false
    fetchCompat('/api/free-models').then(r => r.json()).then(d => {
      if (dead || !d?.ok) return
      const ids: string[] = (d.sources || []).flatMap((s: any) => (s.models || [])
        .filter((m: any) => !m.unavailable).map((m: any) => String(m.id)))
      const uniq = [...new Set(ids)].filter(Boolean)
      if (uniq.length) setFreeModels(uniq)
    }).catch(() => { /* 离线兜底已在初始值 */ })
    return () => { dead = true }
  }, [])
  const fetchLiveModels = useCallback(async () => {
    const base = settings?.apiBaseUrl || ''
    if (!base) return
    setModelsLoading(true); setModelsErr('')
    try {
      const r = await fetchCompat('/api/models-list', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Target-Base': base,
          'X-Api-Key': effectiveApiKey(settings?.apiKey),
        },
      })
      const d = await r.json()
      if (Array.isArray(d?.models) && d.models.length) setLiveModels(d.models)
      else setModelsErr(String(d?.error || '上游未返回模型'))
    } catch (e) { setModelsErr(String((e as Error)?.message || e)) }
    setModelsLoading(false)
  }, [settings?.apiBaseUrl, settings?.apiKey])

  const [dragOver, setDragOver] = useState(false)
  const [dragNotice, setDragNotice] = useState('')
  // 发送前自检提示（未配模型 / 缺联网能力）
  const [checkNotice, setCheckNotice] = useState('')
  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const dropped = Array.from(e.dataTransfer?.files || [])
    if (!dropped.length) return
    const existing = attachedFiles.map(f => f.name)
    const result = pickDroppedFiles(dropped, existing)
    if (result.accepted.length) {
      setAttachedFiles(prev => [...prev, ...result.accepted.map(f => ({ path: '', name: f.name, size: f.size, file: f }))])
    }
    const hint = dragHint(result)
    if (hint) {
      setDragNotice(hint)
      setTimeout(() => setDragNotice(''), 2600)
    }
  }, [attachedFiles])

  // 技能列表
  const loadSkills = useCallback(() => {
    refreshSkillManifest()
    fetchCompat('/api/skills/list').then(res => res.json()).then(data => {
      const list = Array.isArray(data) ? data : JSON.parse(data.output || '[]')
      setInstalledSkills(list.filter((s: InstalledSkill) => s.name !== 'builtin'))
    }).catch(() => {})
  }, [])

  useEffect(() => {
    loadSkills()
    const onSkillsChanged = () => loadSkills()
    window.addEventListener('skills-changed', onSkillsChanged)
    window.addEventListener('focus', onSkillsChanged)
    return () => {
      window.removeEventListener('skills-changed', onSkillsChanged)
      window.removeEventListener('focus', onSkillsChanged)
    }
  }, [loadSkills])

  useEffect(() => { if (showSkillSelector) loadSkills() }, [showSkillSelector, loadSkills])

  // 点击浮层外部时收起（工具面板 / 思考程度面板）
  useEffect(() => {
    if (!showToolbar && !showThinking) return
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setShowToolbar(false)
        setShowThinking(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [showToolbar, showThinking])

  // Textarea 自动增高
  useEffect(() => {
    const el = textareaRef.current
    if (el) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 200) + 'px' }
  }, [value])

  // 集群指挥室「发起集群任务」：切到 集群 + 员工团队
  useEffect(() => {
    const h = (e: Event) => {
      const team = (e as CustomEvent).detail?.team
      setModes(prev => ({ ...prev, swarm: true, autonomy: false }))
      if (team) setSwarmTeam(String(team))
    }
    window.addEventListener('swarm-preset', h)
    return () => window.removeEventListener('swarm-preset', h)
  }, [])

  const toggleSkill = (name: string) => setSelectedSkillIds(prev => prev.includes(name) ? prev.filter(id => id !== name) : [...prev, name])

  // ─── 思考程度 ───
  const thinkIdx = Math.max(0, THINK_LEVELS.findIndex(l => l.id === thinking))
  const curThink = THINK_LEVELS[thinkIdx]
  const cycleThink = () => setThinking(THINK_LEVELS[(thinkIdx + 1) % THINK_LEVELS.length].id)

  // 档位持久化（跨会话 / 刷新保留）
  useEffect(() => { try { localStorage.setItem('lyclaw_thinking', thinking) } catch {} }, [thinking])

  const toggleMode = (k: ModeKey) => setModes(m => ({ ...m, [k]: !m[k] }))

  // ─── 斜杠命令：输入 / 弹出命令菜单，↑↓ 选择，Enter 执行 ───
  const [slashIdx, setSlashIdx] = useState(0)
  const slashActive = value.startsWith('/') && !disabled
  const slashQuery = slashActive ? value.slice(1) : ''
  const slashMatches = useMemo(() => {
    if (!slashActive) return []
    const q = slashQuery.trim().toLowerCase()
    if (!q) return SLASH_COMMANDS
    return SLASH_COMMANDS.filter(x => x.cmd.toLowerCase().includes(q) || x.label.toLowerCase().includes(q))
  }, [slashActive, slashQuery])
  useEffect(() => { setSlashIdx(0) }, [slashQuery])
  const applySlash = (sc: SlashCmd) => {
    // v12.1：面板类命令直接派发事件打开对应标签页（不经过模型）
    if (sc.key === 'egg1024') {
      window.dispatchEvent(new CustomEvent('open-festival-egg'))
      setValue('')
      setSlashIdx(0)
      return
    }
    if (['export', 'templates', 'snippets', 'usage', 'diagnostics', 'backup', 'todos', 'compare'].includes(sc.key)) {
      window.dispatchEvent(new CustomEvent('open-panel', { detail: sc.key }))
      setValue('')
      setSlashIdx(0)
      return
    }
    if (sc.key === 'kb') toggleKb()
    else if (sc.key === 'shot') { setValue(''); handleScreenshot(); return }
    else if (sc.key === 'coding') switchChatMode('coding')
    else if (sc.key === 'general') switchChatMode('general')
    else if (sc.key === 'think-low') setThinking('low')
    else if (sc.key === 'think-high') setThinking('high')
    else if (sc.key === 'think-max') setThinking('max')
    else if (sc.key === 'sched') { setValue(v => v.replace(/^\/\S*\s?/, '')); startSchedule(2); return }
    else if (sc.key === 'rewrite') { setValue(v => v.replace(/^\/\S*\s?/, '')); aiRewrite(); return }
    else if (sc.key === 'readaloud') { setValue(v => v.replace(/^\/\S*\s?/, '')); window.dispatchEvent(new CustomEvent('read-aloud-last')); return }
    else if (sc.key === 'makeext') {
      // /扩展 给模型一个明确的造界面指令（不依赖模型自己识别意图）
      const rest = value.replace(/^\/\S*\s?/, '').trim()
      setValue(rest ? `请用 create_extension 工具给我创建一个界面扩展：${rest}。生成完整可交互的 panel.html，不要去读写文件。` : '请用 create_extension 工具给我创建一个界面扩展，生成完整可交互的 panel.html，不要去读写文件。')
      return
    }
    else toggleMode(sc.key as ModeKey)
    // 保留命令后已输入的正文（/联网 搜天气 → 搜天气）
    setValue(v => v.replace(/^\/\S*\s?/, ''))
    setSlashIdx(0)
  }

  // ─── @ 文件提及：输入 @ 弹出工作区文件补全（Claude Code 的 @ 语义）──
  // 只认"光标前最近的 @"，且 @ 后到光标之间不能有空格——避免把普通文本里的 @ 误判成提及。
  const [mentionIdx, setMentionIdx] = useState(0)
  const [mentionHits, setMentionHits] = useState<{ name: string; path: string }[]>([])
  const [mentionLoading, setMentionLoading] = useState(false)
  const [mentionRange, setMentionRange] = useState<{ start: number; end: number } | null>(null)

  const detectMention = useCallback((text: string, caret: number) => {
    const before = text.slice(0, caret)
    const at = before.lastIndexOf('@')
    if (at < 0) { setMentionRange(null); setMentionHits([]); return }
    const token = before.slice(at + 1)
    if (/[\s@]/.test(token)) { setMentionRange(null); setMentionHits([]); return }
    const q = token.trim().toLowerCase()
    if (!q) { setMentionRange({ start: at, end: caret }); setMentionHits([]); return }
    setMentionRange({ start: at, end: caret })
    let cancelled = false
    setMentionLoading(true)
    const root = settings?.workDir || ''
    fetchCompat(`/api/code/find-files?path=${encodeURIComponent(root)}&q=${encodeURIComponent(q)}&limit=12`)
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (cancelled) return; setMentionHits(Array.isArray(d?.files) ? d.files : []); setMentionIdx(0) })
      .catch(() => { if (!cancelled) setMentionHits([]) })
      .finally(() => { if (!cancelled) setMentionLoading(false) })
    return () => { cancelled = true }
  }, [settings])

  // 防抖（v14.11.5）：@ 后每敲一个字符都会触发一次 find-files 请求，
  // 此前无防抖且取消回调被丢弃——竞态请求互相覆盖结果
  const mentionTimerRef = useRef<number | null>(null)
  const mentionCancelRef = useRef<(() => void) | null>(null)
  const scheduleMention = useCallback((text: string, caret: number) => {
    if (mentionTimerRef.current != null) { clearTimeout(mentionTimerRef.current); mentionTimerRef.current = null }
    mentionCancelRef.current?.()
    mentionCancelRef.current = null
    mentionTimerRef.current = window.setTimeout(() => {
      mentionTimerRef.current = null
      mentionCancelRef.current = detectMention(text, caret) || null
    }, 180)
  }, [detectMention])

  const mentionActive = !!mentionRange
  const applyMention = (file: { name: string; path: string }) => {
    if (!mentionRange) return
    const ta = textareaRef.current
    const before = value.slice(0, mentionRange.start)
    const after = value.slice(mentionRange.end)
    // 插入为 markdown 链接：模型与用户都能读出真实路径
    const insert = `@[${file.name}](${file.path}) `
    const next = before + insert + after
    setValue(next)
    setMentionRange(null)
    setMentionHits([])
    requestAnimationFrame(() => {
      if (ta) {
        const pos = before.length + insert.length
        ta.focus()
        ta.setSelectionRange(pos, pos)
      }
    })
  }

  // 上下文上限：设置手动设置值优先；仍是默认 1M 时按模型名推断真实窗口
  const configuredCtxWindow = settings?.contextWindow
  const effectiveCtxLimit = useMemo(() => {
    if (configuredCtxWindow && configuredCtxWindow >= 4000 && configuredCtxWindow !== 1000000) return configuredCtxWindow
    return guessModelContext(currentModel || settings?.model)
  }, [configuredCtxWindow, currentModel, settings?.model])

  // 接收全局截图（快捷键/按钮触发）→ 加入附件
  useEffect(() => {
    if (!incomingScreenshot) return
    setAttachedFiles(prev => [...prev, { path: '', name: `截图 ${hhmmss()}.png`, size: 0, dataUrl: incomingScreenshot }])
    onScreenshotConsumed?.()
    // onScreenshotConsumed 由父组件内联传入（每次渲染新引用）：纳入依赖会在消费完成前重复追加同一截图，故按挂载期快照处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingScreenshot])

  /** 手动截屏：请求主进程抓屏 → 打开框选浮层（由 App 统一渲染与派发） */
  const handleScreenshot = useCallback(async () => {
    const api = (window as any).electronAPI
    if (api?.captureScreen) {
      const dataUrl = await api.captureScreen()
      if (dataUrl) window.dispatchEvent(new CustomEvent('open-screenshot-crop', { detail: dataUrl }))
      return
    }
    // 无 Electron API：网页降级 — 直接派发当前屏幕不可行，提示
    alert('截图功能仅在桌面版可用')
  }, [])

  // 框选完成 → 加入附件
  useEffect(() => {
    const h = (e: Event) => {
      const dataUrl = (e as CustomEvent).detail as string
      if (!dataUrl) return
      setAttachedFiles(prev => [...prev, { path: '', name: `截图 ${hhmmss()}.png`, size: 0, dataUrl }])
    }
    window.addEventListener('attach-screenshot', h)
    return () => window.removeEventListener('attach-screenshot', h)
  }, [])

  // 宽屏模式（与 ChatView 联动，ChatTab 工作区条切换）
  const [wide, setWide] = useState(() => localStorage.getItem('lyclaw_chat_wide') === '1')
  useEffect(() => {
    const h = () => setWide(localStorage.getItem('lyclaw_chat_wide') === '1')
    window.addEventListener('chat-wide-changed', h)
    return () => window.removeEventListener('chat-wide-changed', h)
  }, [])

  // 全屏编辑长文（Esc 或再次点击退出）
  const [fullscreenEdit, setFullscreenEdit] = useState(false)
  useEffect(() => {
    if (!fullscreenEdit) return
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setFullscreenEdit(false) } }
    window.addEventListener('keydown', h, true)
    return () => window.removeEventListener('keydown', h, true)
  }, [fullscreenEdit])

  // ─── 剪贴板历史面板（v14.9）：Cmd+Shift+B 或事件打开，点条目插入输入框 ───
  const [clipOpen, setClipOpen] = useState(false)
  const [clipItems, setClipItems] = useState<ClipItem[]>(() => loadClipHistory())
  const refreshClips = () => setClipItems(loadClipHistory())
  useEffect(() => {
    const open = () => { refreshClips(); setClipOpen(true); setTimeout(() => textareaRef.current?.focus(), 30) }
    const changed = () => refreshClips()
    window.addEventListener('open-clip-history', open)
    window.addEventListener('clip-history-changed', changed)
    return () => { window.removeEventListener('open-clip-history', open); window.removeEventListener('clip-history-changed', changed) }
  }, [])

  // ─── 定时发送（v14.8 / v14.9 加固）：延迟 N 分钟自动发送，带倒计时与取消 ───
  // v14.9 修复三个丢消息路径：
  //   ① 关标签/退出应用 → 落 localStorage（sched-pending），挂载时补发
  //   ② 二次定时覆盖第一条 → 已有待发时改为排队追加
  //   ③ 到点发送丢 sendOpts → 快照完整 onSend 参数
  const [schedAt, setSchedAt] = useState<number | null>(null)
  const [schedLeft, setSchedLeft] = useState(0)
  const schedTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const schedPayload = useRef<{ content: string; skills?: string[]; files?: typeof attachedFiles; opts?: Record<string, unknown> } | null>(null)
  const SCHED_KEY = 'sched-pending'
  // sched-opts-snapshot（v14.9.2）：快照完整发送选项，到点/补发不再丢 accessLevel/thinking/kb/goal
  type SchedItem = { fire: number; sessionId?: string; content: string; skills?: string[]; files?: { path: string; name: string; size: number }[]; opts?: Record<string, unknown> }
  const loadSched = (): SchedItem[] => {
    try { const a = JSON.parse(localStorage.getItem(SCHED_KEY) || '[]'); return Array.isArray(a) ? a : [] } catch { return [] }
  }
  const saveSched = (items: SchedItem[]) => {
    try { localStorage.setItem(SCHED_KEY, JSON.stringify(items)) } catch { /* ignore */ }
  }
  // 挂载补发：上次没发出去的到点消息（App 关闭期间到点的也在这里补）
  useEffect(() => {
    const items = loadSched()
    if (!items.length) return
    const now = Date.now()
    const due = items.filter(x => x.fire <= now)
    const keep = items.filter(x => x.fire > now)
    for (const d of due) {
      // 只补发属于本会话的（其他会话的由各自 MessageInput 补）
      if (d.sessionId && d.sessionId !== sessionId) continue
      if (d.content?.trim()) onSend(d.content, d.skills, d.files as never, d.opts as never)
    }
    // 修复（v14.9.2）：无条件回写 keep——此前「全部 due 都是别人会话」时
    // 条件守卫不成立、已删的 due 不回写，别人的到期消息被永久删除
    saveSched(keep)
    // 修复（v14.9.2）：本会话的未到期条目恢复倒计时与计时器
    // （此前关标签→重开后 schedAt 丢失，用户无法取消，消息也不触发只能等重挂载）
    const mine = keep.find(x => (!x.sessionId || x.sessionId === sessionId))
    if (mine) {
      schedPayload.current = { content: mine.content, skills: mine.skills, files: mine.files, opts: mine.opts }
      setSchedAt(mine.fire)
      setSchedLeft(Math.max(1, Math.ceil((mine.fire - now) / 1000)))
      if (schedTimer.current) clearInterval(schedTimer.current)
      schedTimer.current = setInterval(() => {
        const left = Math.max(0, Math.ceil((mine.fire - Date.now()) / 1000))
        setSchedLeft(left)
        if (left <= 0) {
          const pl = schedPayload.current
          if (schedTimer.current) { clearInterval(schedTimer.current); schedTimer.current = null }
          setSchedAt(null); setSchedLeft(0); schedPayload.current = null
          saveSched(loadSched().filter(x => !(x.fire === mine.fire && x.sessionId === sessionId)))
          if (pl) onSend(pl.content, pl.skills, pl.files as never, pl.opts as never)
        }
      }, 500)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const stopSchedule = () => {
    if (schedTimer.current) { clearInterval(schedTimer.current); schedTimer.current = null }
    setSchedAt(null); setSchedLeft(0); schedPayload.current = null
    // 本会话的待发条目一并清掉
    const items = loadSched().filter(x => x.sessionId !== sessionId)
    saveSched(items)
  }
  const startSchedule = (delayMin: number) => {
    const text = value.trim()
    if (!text || !onSend) return
    // ② 已有待发 → 拒绝并提示（防覆盖丢消息）
    if (schedAt !== null || loadSched().some(x => !x.sessionId || x.sessionId === sessionId)) {
      window.dispatchEvent(new CustomEvent('chat-error-toast', { detail: '已有定时消息待发送，请先等它发出或取消' }))
      return
    }
    const fire = Date.now() + delayMin * 60_000
    // 快照当前草稿 + 附件，到点原样发出
    const content = text
    const skills = selectedSkillIds.length > 0 ? [...selectedSkillIds] : undefined
    const files = attachedFiles.length > 0 ? attachedFiles.map(f => ({ path: f.path, name: f.name, size: f.size })) : undefined
    // 与 handleSend 同款选项快照（sendOpts 第四参）
    const opts = { thinking, swarm: modes.swarm, team: modes.swarm ? swarmTeam : undefined, chatMode, kb: kbOn, goal: goalOn ? text : undefined, accessLevel: access }
    schedPayload.current = { content, skills, files, opts }
    // ① 落 localStorage：关标签/退出后仍可补发
    const item: SchedItem = { fire, sessionId, content, skills, files, opts }
    saveSched([...loadSched(), item])
    if (sessionId) dropDraft(sessionId)
    setValue(''); setAttachedFiles([]); setSelectedSkillIds([])
    setSchedAt(fire); setSchedLeft(delayMin * 60)
    if (schedTimer.current) clearInterval(schedTimer.current)
    schedTimer.current = setInterval(() => {
      const left = Math.max(0, Math.ceil((fire - Date.now()) / 1000))
      setSchedLeft(left)
      if (left <= 0) {
        // 先取快照再停表：stopSchedule 会清 payload
        const pl = schedPayload.current
        if (schedTimer.current) { clearInterval(schedTimer.current); schedTimer.current = null }
        setSchedAt(null); setSchedLeft(0); schedPayload.current = null
        saveSched(loadSched().filter(x => !(x.fire === fire && x.sessionId === sessionId)))
        if (pl) onSend(pl.content, pl.skills, pl.files as never, pl.opts as never)
      }
    }, 500)
  }
  // 卸载：保留 localStorage 待发条目（下次挂载补发），只清本地计时器
  useEffect(() => () => {
    if (schedTimer.current) clearInterval(schedTimer.current)
    schedPayload.current = null
  }, [])

  // ─── AI 改写草稿（v14.8）：不发送，让当前模型把草稿改写后直接填回输入框 ───
  const [rewriting, setRewriting] = useState(false)
  const aiRewrite = async () => {
    const text = value.trim()
    if (!text || rewriting) return
    setRewriting(true)
    try {
      const r = await fetchCompat('/api/llm-proxy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Target-Base': settings?.apiBaseUrl || '',
          'X-Api-Key': effectiveApiKey(settings?.apiKey),
        },
        body: JSON.stringify({
          model: settings?.model,
          messages: [
            { role: 'system', content: '你是文字润色助手。改写用户的草稿：使其更清晰、连贯、专业，保留原意与关键信息，不添加新内容。直接输出改写结果，不要解释、不要引号。' },
            { role: 'user', content: text.slice(0, 6000) },
          ],
          max_tokens: 4096,
          stream: false,
        }),
      })
      const d = await r.json()
      const msg = d?.choices?.[0]?.message || {}
      let out = String(msg.content || '').trim()
      if (!out) {
        // 推理模型思考吃掉 max_tokens 时 content 为空：从 reasoning 提取正文
        const rc = String(msg.reasoning_content || msg.reasoning || '').trim()
        if (rc) out = rc.split('\n').filter((l: string) => l.trim() && !/^[<【]*(思考|think)/i.test(l.trim())).join('\n').trim()
      }
      if (!out) throw new Error(String(d?.error?.message || d?.error || '模型未返回内容'))
      // 掉出包裹引号
      out = out.replace(/^[「『"'\u201c\u2018]+/, '').replace(/[」』"'\u201d\u2019]+$/, '')
      setValue(out)
      textareaRef.current?.focus()
    } catch (e) {
      window.dispatchEvent(new CustomEvent('chat-error-toast', { detail: '改写失败：' + String((e as Error)?.message || e) }))
    } finally { setRewriting(false) }
  }

  // 提示词预设库：一键对输入内容套用预设指令
  const PROMPT_PRESETS: { id: string; label: string; tpl: (t: string) => string }[] = [
    { id: 'translate', label: '翻译成英文', tpl: t => `请将以下内容翻译成地道的英文，只输出译文：\n\n${t}` },
    { id: 'polish', label: '润色中文', tpl: t => `请润色以下中文文字，使其更通顺专业，保持原意，只输出润色后结果：\n\n${t}` },
    { id: 'review', label: '代码审查', tpl: t => `请审查以下代码，指出 bug、安全隐患与可改进点，按严重程度排序：\n\n${t}` },
    { id: 'explain', label: '解释代码', tpl: t => `请逐段解释以下代码的作用，简明扼要：\n\n${t}` },
    { id: 'weekly', label: '生成周报', tpl: t => `请根据以下工作记录整理成一份结构化周报（本周成果 / 进行中 / 下周计划）：\n\n${t}` },
    { id: 'summary', label: '总结要点', tpl: t => `请把以下内容总结成不超过 5 条的要点：\n\n${t}` },
  ]
  const [presetOpen, setPresetOpen] = useState(false)
  const applyPreset = (tpl: (t: string) => string) => {
    setPresetOpen(false)
    const text = value.trim()
    if (!text) return
    setValue(tpl(text))
    setTimeout(() => textareaRef.current?.focus(), 30)
  }

  // ─── 引用回复：消息气泡「引用」按钮派发 quote-message，这里插入为引用块 ───
  useEffect(() => {
    const h = (e: Event) => {
      const text = (e as CustomEvent).detail as string
      if (!text) return
      const quoted = String(text).trim().split('\n').map(l => `> ${l}`).join('\n')
      setValue(v => (v ? `${v}\n\n${quoted}\n\n` : `${quoted}\n\n`))
      setTimeout(() => textareaRef.current?.focus(), 30)
    }
    window.addEventListener('quote-message', h)
    return () => window.removeEventListener('quote-message', h)
  }, [])

  // ─── 公文模式外部唤起（v14.45.0）：NewTab「写公文」卡片 → 新会话自动开公文 ───
  useEffect(() => {
    const h = () => setModes(m => ({ ...m, gongwen: true }))
    window.addEventListener('jutian-gongwen-on', h)
    return () => window.removeEventListener('jutian-gongwen-on', h)
  }, [])

  // ─── 快速追问（v14.18.0）：回复后 chips 直接把指令填进输入框 ───
  useEffect(() => {
    const h = (e: Event) => {
      const text = (e as CustomEvent).detail as string
      if (!text) return
      setValue(text)
      setTimeout(() => textareaRef.current?.focus(), 30)
    }
    window.addEventListener('followup-fill', h)
    return () => window.removeEventListener('followup-fill', h)
  }, [])

  // ─── 快捷粘贴：Cmd/Ctrl+Shift+V 把剪贴板图片直接加为附件 ───
  useEffect(() => {
    const h = async (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'v') {
        try {
          const items = await (navigator.clipboard as any).read?.()
          if (!items) return
          for (const it of items) {
            const type = it.types?.find((t: string) => t.startsWith('image/'))
            if (type) {
              const blob = await it.getType(type)
              const name = `剪贴板图片 ${hhmmss()}.png`
              setAttachedFiles(prev => [...prev, { path: '', name, size: blob.size, file: blob }])
              e.preventDefault()
              return
            }
          }
        } catch { /* 剪贴板无图片或权限不足 */ }
      }
    }
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [])

  // ─── 草稿保存：按会话隔离，切换会话自动恢复 ───
  const handleSend = () => {
    const trimmed = value.trim()
    if (!trimmed) return
    // 发出即清草稿：否则下次进入这个会话又会看到已发送的内容
    if (sessionId) dropDraft(sessionId)

    // ─── 发送前自检：把"确定做不到"提前说，而不是等模型回一句做不到 ───
    // 只拦 block（实际只有"没配模型"）；warn 仅提示，不阻断。
    // 联网能力按"实际会被发送的工具表"判断：HARNESS 里关掉 web_search
    // 是常见配置，那种情况下不提醒用户就是假承诺。
    let hasWebTool = false
    try {
      const disabled: string[] = JSON.parse(localStorage.getItem('harness-disabled-tools') || '[]')
      hasWebTool = BUILTIN_TOOLS.some(t =>
        (t.name === 'web_search' || t.name === 'web_fetch') && !disabled.includes(t.name))
    } catch { hasWebTool = BUILTIN_TOOLS.some(t => t.name === 'web_search' || t.name === 'web_fetch') }
    const check = selfCheck(trimmed, {
      web: modes.search || hasWebTool,
      // 模型是否可用：看「有没有选模型」，而不是看 apiKey 字符串。
      // apiKey 在界面里是掩码（sk-****），effectiveApiKey 对掩码返回空串——
      // 拿它判断会把每个正常用户都误判成"没配模型"并拦下发送。
      modelConfigured: !!effectiveApiKey(settings?.apiKey) || !!settings?.model,
    })
    if (check.level !== 'ok') setCheckNotice(check.message)
    if (shouldBlock(check)) return
    if (check.level === 'warn') setTimeout(() => setCheckNotice(''), 6000)

    // 单次任务模式：按原项目语义包装用户输入
    let content = trimmed
    if (modes.dev) content = `请使用 create_skill 工具为我开发一个新的 Skill。根据以下需求设计并创建 Skill：\n\n${content}`
    if (modes.plan) content = `【任务规划模式】\n请先分析此任务，拆解为清晰的步骤清单，然后按步骤逐一执行。格式：\n1. 第一步：xxx\n2. 第二步：xxx\n...\n然后开始执行。\n\n用户任务：${content}`
    if (modes.draw) content = `请使用 image_generate 工具生成图片，内容：${content}`
    if (modes.search) content = `请使用 web_search 工具联网搜索以下内容：\n\n${content}`
    if (modes.gongwen) content = `${GONGWEN_PROMPT}\n\n【写作任务】${content}`

    onSend(
      content,
      selectedSkillIds.length > 0 ? selectedSkillIds : undefined,
      attachedFiles.length > 0 ? attachedFiles : undefined,
      { thinking, swarm: modes.swarm, team: modes.swarm ? swarmTeam : undefined, chatMode, kb: kbOn, goal: goalOn ? trimmed : undefined, accessLevel: access },
    )
    // 输入历史（↑ 回溯最近 20 条）
    try {
      const hist: string[] = JSON.parse(localStorage.getItem('lyclaw_input_history') || '[]')
      localStorage.setItem('lyclaw_input_history', JSON.stringify([trimmed, ...hist.filter(h => h !== trimmed)].slice(0, 20)))
    } catch { /* ignore */ }
    histNavRef.current = { list: [], idx: -1 }
    setValue(''); setAttachedFiles([]); setSelectedSkillIds([])
    if (sessionId) { try { localStorage.removeItem(`lyclaw_draft_${sessionId}`) } catch { /* ignore */ } }
    setModes(MODES_OFF)   // 模式为单次生效，发送后复位，避免误触发
    setGoalOn(false)   // 单次模式发送后复位
  }

  // ─── 输入历史导航：空输入按 ↑ 逐条回溯，↓ 返回 ───
  const histNavRef = useRef<{ list: string[]; idx: number }>({ list: [], idx: -1 })

  // 粘贴图片 → 直接加入附件（多模态会转 base64 发给模型）
  const handlePaste = useCallback((e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items || []
    for (const it of Array.from(items)) {
      if (it.kind === 'file' && it.type.startsWith('image/')) {
        const f = it.getAsFile()
        if (!f) continue
        e.preventDefault()
        // 去重：同一张图反复粘贴只留一份（之前会叠出多条同样的附件）
        setAttachedFiles(prev => dedupeAttachments([...prev, { path: '', name: f.name || `粘贴图片 ${hhmmss()}.png`, size: f.size, file: f }]))
        return
      }
    }

    // 超长文本粘贴转成附件（v12.1）：
    // 直接粘进输入框会让输入框卡顿、且整段进入上下文挤掉历史。
    // 阈值见 shared/attachments（8000 字符）。
    const text = e.clipboardData?.getData('text/plain') || ''
    if (text && pasteDisposition(text.length, 'text/plain') === 'file') {
      e.preventDefault()
      const name = pastedFileName(text)
      const file = new File([text], name, { type: 'text/plain' })
      const size = file.size
      if (exceedsSizeLimit([...attachedFiles.map(a => ({ size: a.size })), { size }])) {
        // 超限时改回普通粘贴，并在提示里说明原因（不静默吞掉用户内容）
        setSttError(`附件总大小超过 20MB，这段文本改为直接粘贴在输入框`)
        setValue(v => (v ? v + '\n' : '') + text)
        return
      }
      setAttachedFiles(prev => dedupeAttachments([...prev, { path: '', name, size, file }]))
      return
    }
  }, [attachedFiles])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // ─── 斜杠命令菜单（优先级最高）：↑↓ 选择 / Enter·Tab 执行 / Esc 关闭 ───
    if (slashMatches.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIdx(i => (i + 1) % slashMatches.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIdx(i => (i - 1 + slashMatches.length) % slashMatches.length); return }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const sc = slashMatches[Math.min(slashIdx, slashMatches.length - 1)]
        if (sc) applySlash(sc)
        return
      }
      if (e.key === 'Escape') { e.preventDefault(); setValue(''); setSlashIdx(0); return }
    }
    // ─── @ 文件提及菜单：↑↓ 选择 / Enter·Tab 插入 / Esc 关闭 ───
    if (mentionActive && mentionHits.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIdx(i => (i + 1) % mentionHits.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIdx(i => (i - 1 + mentionHits.length) % mentionHits.length); return }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault()
        const f = mentionHits[Math.min(mentionIdx, mentionHits.length - 1)]
        if (f) applyMention(f)
        return
      }
      if (e.key === 'Escape') { e.preventDefault(); setMentionRange(null); setMentionHits([]); return }
    }
    // ↑/↓ 输入历史：空输入按 ↑ 开始回溯；导航中 ↓ 后退，退无可退恢复空输入
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (!value) {
        try {
          const hist: string[] = JSON.parse(localStorage.getItem('lyclaw_input_history') || '[]')
          if (hist.length > 0) { e.preventDefault(); histNavRef.current = { list: hist, idx: 0 }; setValue(hist[0]) }
        } catch { /* ignore */ }
      } else if (histNavRef.current.idx >= 0) {
        const { list, idx } = histNavRef.current
        if (idx < list.length - 1) { e.preventDefault(); histNavRef.current = { list, idx: idx + 1 }; setValue(list[idx + 1]) }
      }
      return
    }
    if (e.key === 'ArrowDown' && histNavRef.current.idx >= 0) {
      const { list, idx } = histNavRef.current
      e.preventDefault()
      if (idx <= 0) { histNavRef.current = { list: [], idx: -1 }; setValue('') }
      else { histNavRef.current = { list, idx: idx - 1 }; setValue(list[idx - 1]) }
      return
    }
    if (e.key === 'Enter') {
      const ne = e.nativeEvent as any
      if (ne.isComposing || ne.keyCode === 229) return
      // enterToSend=true（默认）：Enter 发送，Shift+Enter 换行；false：Cmd/Ctrl+Enter 发送
      const enterToSend = (settings as any)?.enterToSend !== false
      if (enterToSend && !e.shiftKey) { e.preventDefault(); handleSend() }
      else if (!enterToSend && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleSend() }
    }
  }

  // ─── 上下文占用估算 ───
  // 性能（v14.9）：拆三层 useMemo。原实现依赖里有 value——每个击键都对全部历史做
  // 逐字符 token 估算 + JSON.stringify 全部 tool_calls（长会话打字明显卡顿）。
  // 系统提示/工具定义几乎不变；历史消息只随条数变化；只有「当前输入」跟 value 实时算。
  const sysTokens = useMemo(
    () => (settings ? estimateTokens(buildChatSystemPrompt(settings)) : 0),
    [settings])
  const toolTokens = useMemo(() => {
    try { return estimateTokens(JSON.stringify(BUILTIN_TOOLS)) } catch { return 0 }
  }, [])
  const msgCountKey = messages?.length || 0
  const historyTokensRef = useRef<{ n: number; tokens: number }>({ n: -1, tokens: 0 })
  if (historyTokensRef.current.n !== msgCountKey) {
    historyTokensRef.current = { n: msgCountKey, tokens: (messages || []).reduce((sum, m) => {
      if (!m.tool_calls) return sum + estimateTokens(m.content) + estimateTokens((m as any).thinking)
      try { return sum + estimateTokens(m.content) + estimateTokens((m as any).thinking) + estimateTokens(JSON.stringify(m.tool_calls)) } catch { return sum }
    }, 0) }
  }
  const historyTokens = historyTokensRef.current.tokens
  const contextParts: ContextPart[] = useMemo(() => {
    const parts: ContextPart[] = []
    if (sysTokens) parts.push({ label: '系统提示', tokens: sysTokens, color: c.textTertiary })
    if (toolTokens) parts.push({ label: '工具定义', tokens: toolTokens, color: c.accent })
    if (historyTokens) parts.push({ label: '历史消息', tokens: historyTokens, color: '#3b82f6' })
    parts.push({ label: '当前输入', tokens: estimateTokens(value), color: '#f59e0b' })
    return parts
  }, [sysTokens, toolTokens, historyTokens, value, c.accent, c.textTertiary])

  const canSend = !!value.trim()

  return (
    <div className="composer-dock composer-lift px-6 pt-2 pb-4 shrink-0 mobile-px">
      <div ref={panelRef} className="mx-auto w-full relative" style={{ maxWidth: wide ? 1100 : 860 }}>
        {/* 工具面板 —— 位于输入框上方 */}
        {showToolbar && (
          <div className="absolute bottom-full left-0 right-0 mb-3 z-40 rounded-2xl border shadow-lg animate-fade-in overflow-hidden glass-strong"
            style={{ borderColor: c.border, maxHeight: '45vh', overflowY: 'auto' }}>
            <div className="p-3 space-y-3">
              {/* 会话控制（v14.14.1）：从主行收编的目标/调研/计划/权限，一处集中 */}
              <div className="flex flex-wrap items-center gap-1.5 pb-1" style={{ borderBottom: `1px solid \${c.borderLight}` }}>
                <button onClick={() => setGoalOn(v => !v)} aria-pressed={goalOn}
                  title="目标模式：把这轮输入当作目标，评估器逐轮检查完成度，未达成自动续跑（最多 3 轮）"
                  className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                  style={{ background: goalOn ? '#7c3aed1a' : 'transparent', border: `1px solid \${goalOn ? '#7c3aed66' : c.border}`, color: goalOn ? '#7c3aed' : c.textSecondary }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4.5" /><circle cx="12" cy="12" r="0.75" fill="currentColor" /></svg>
                  <span className="text-[12px] font-medium">目标模式</span>
                </button>
                <button onClick={() => { setShowToolbar(false); onOpenResearch?.(value.trim()) }}
                  title="深度调研：多路检索 → 交叉验证 → 带引用的报告（打开专属工作台）"
                  className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                  style={{ border: `1px solid \${c.border}`, color: c.textSecondary }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 5.625c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125" /></svg>
                  <span className="text-[12px] font-medium">深度调研</span>
                </button>
                <button onClick={() => { onTogglePlanMode?.(); setShowToolbar(false) }}
                  title={planMode ? '计划模式已开启 · 点击退出' : '计划模式：先出方案，你批准后我才动手'}
                  className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                  style={{ background: planMode ? '#7c3aed1a' : 'transparent', border: `1px solid \${planMode ? '#7c3aed66' : c.border}`, color: planMode ? '#7c3aed' : c.textSecondary }}>
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15c1.012 0 1.867.668 2.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25z" /></svg>
                  <span className="text-[12px] font-medium">计划模式</span>
                </button>
                <button onClick={() => pickAccess(access === 'ask' ? 'edit' : access === 'edit' ? 'full' : 'ask')}
                  title={`本次权限：\${access === 'ask' ? '需要我确认（写/删/命令先问后做）' : access === 'edit' ? '可以编辑（删除前确认）' : '完全访问（自主完成）'} · 点击切换`}
                  className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                  style={{ background: access === 'full' ? '#dc262614' : access === 'ask' ? '#d9770614' : 'transparent', border: `1px solid \${access === 'full' ? '#dc262659' : access === 'ask' ? '#d9770659' : c.border}`, color: access === 'full' ? '#dc2626' : access === 'ask' ? '#d97706' : c.textSecondary }}>
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M16.5 10.5V6.75a4.5 4.5 0 10-9 0v3.75m-.75 11.25h10.5a2.25 2.25 0 002.25-2.25v-6.75a2.25 2.25 0 00-2.25-2.25H6.75a2.25 2.25 0 00-2.25 2.25v6.75a2.25 2.25 0 002.25 2.25z" /></svg>
                  <span className="text-[12px] font-medium">{access === 'ask' ? '需确认' : access === 'edit' ? '可编辑' : '完全访问'}</span>
                </button>
              </div>
              {attachedFiles.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {attachedFiles.map((file, idx) => (
                    <span key={file.path || `${file.name}-${idx}`} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs"
                      style={{ background: c.surfaceInput, border: `1px solid ${c.border}`, color: c.textSecondary }}>
                      {isAudioFileName(file.name) ? '♪ ' : ''}{file.name}
                      <button onClick={() => removeAttached(file, idx)} className="ml-0.5 hover:opacity-70" style={{ color: c.textTertiary }}>&times;</button>
                    </span>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-1">
                <button onClick={() => setShowSkillSelector(!showSkillSelector)} title="技能库"
                  className="btn-ghost flex items-center gap-1.5 px-2.5 h-8" style={{ color: selectedSkillIds.length > 0 ? c.accent : c.textSecondary }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 2l2.4 7.2H22l-6 4.6 2.3 7.2-6.3-4.5-6.3 4.5L8 13.8 2 9.2h7.6z" />
                  </svg>
                  技能
                </button>
                <button onClick={handleFileUpload} title="附加文件"
                  className="btn-ghost flex items-center gap-1.5 px-2.5 h-8" style={{ color: attachedFiles.length > 0 ? c.accent : c.textSecondary }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13" />
                  </svg>
                  附件
                </button>
                <button onClick={() => { setShowToolbar(false); audioInputRef.current?.click() }}
                  title="上传 mp3/wav/录音：发送时先用 MiMo 识别内容，再连同你的问题交给模型，回复自动语音播报"
                  className="btn-ghost flex items-center gap-1.5 px-2.5 h-8" style={{ color: c.textSecondary }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 9l10.5-3m0 6.553v3.75a2.25 2.25 0 01-1.632 2.163l-1.32.377a1.803 1.803 0 11-.99-3.467l2.31-.66a2.25 2.25 0 001.632-2.163zm0 0V2.25L9 5.25v10.303m0 0v3.75a2.25 2.25 0 01-1.632 2.163l-1.32.377a1.803 1.803 0 01-.99-3.467l2.31-.66A2.25 2.25 0 009 15.553z" />
                  </svg>
                  音频
                </button>
                <button onClick={() => { setShowToolbar(false); handleScreenshot() }} title="截图提问（Cmd+Shift+S 全局可用）"
                  className="btn-ghost flex items-center gap-1.5 px-2.5 h-8" style={{ color: c.textSecondary }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6.827 6.175A2.31 2.31 0 015.186 7.23c-.38.054-.757.112-1.134.175C2.999 7.58 2.25 8.507 2.25 9.574V18a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9.574c0-1.067-.75-1.994-1.802-2.169a47.865 47.865 0 00-1.134-.175 2.31 2.31 0 01-1.64-1.055l-.822-1.316a2.192 2.192 0 00-1.736-1.039 48.774 48.774 0 00-5.232 0 2.192 2.192 0 00-1.736 1.039l-.821 1.316z" />
                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.5 12.75a4.5 4.5 0 11-9 0 4.5 4.5 0 019 0zM18.75 10.5h.008v.008h-.008V10.5z" />
                  </svg>
                  截图
                </button>
                <button onClick={() => { setShowToolbar(false); aiRewrite() }} disabled={rewriting || !value.trim()}
                  title="AI 改写草稿（不发送，改写后填回输入框）"
                  className="btn-ghost flex items-center gap-1.5 px-2.5 h-8 disabled:opacity-40" style={{ color: rewriting ? c.accent : c.textSecondary }}>
                  <svg className={rewriting ? 'w-4 h-4 animate-spin' : 'w-4 h-4'} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09zM18.259 8.715L18 9.75l-.259-1.035a3.375 3.375 0 00-2.455-2.456L14.25 6l1.036-.259a3.375 3.375 0 002.455-2.456L18 2.25l.259 1.035a3.375 3.375 0 002.456 2.456L21.75 6l-1.035.259a3.375 3.375 0 00-2.456 2.456z" />
                  </svg>
                  {rewriting ? '改写中…' : 'AI 改写'}
                </button>
                <button onClick={() => { setShowToolbar(false); startSchedule(2) }} disabled={!value.trim()}
                  title="定时发送：2 分钟后自动发出（草稿与附件一起）"
                  className="btn-ghost flex items-center gap-1.5 px-2.5 h-8 disabled:opacity-40" style={{ color: c.textSecondary }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.7}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  定时发送
                </button>
              </div>

              {/* 任务模式（规划 / 联网 / 画画 / 造技能 / 集群 / 知识库） */}
              <div className="flex flex-wrap items-center gap-1">
                {/* 思考程度入口（v15.9.3）：常驻行的思考 chip 已隐藏，在此集中 */}
                <button onClick={() => { setShowToolbar(false); setShowThinking(true) }}
                  title="调整思考程度" aria-label="调整思考程度"
                  className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                  style={{ border: `1px solid ${c.border}`, color: THINK_COLORS[thinking] }}>
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                    <path d="M13 2L4.5 13.5H11l-1 8.5L18.5 10H12l1-8z" />
                  </svg>
                  <span className="text-[12px] font-medium">思考:{curThink.label}</span>
                </button>
                {/* 提示词预设入口（常驻行已隐藏，展开即选） */}
                <details className="relative">
                  <summary className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors list-none cursor-pointer"
                    style={{ border: `1px solid ${c.border}`, color: c.textSecondary }}>
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h10M4 18h13" /></svg>
                    <span className="text-[12px] font-medium">预设</span>
                  </summary>
                  <div className="absolute left-0 bottom-9 z-30 rounded-xl py-1 shadow-lg w-44 animate-fade-in glass-strong"
                    style={{ border: `1px solid ${c.border}` }}>
                    {PROMPT_PRESETS.map(p => (
                      <button key={p.id} onClick={() => { applyPreset(p.tpl); setShowToolbar(false) }}
                        className="w-full text-left px-3 py-1.5 text-[12px] transition-colors"
                        style={{ color: c.text }}>{p.label}</button>
                    ))}
                  </div>
                </details>
                {/* 对话模式入口（常驻行已隐藏） */}
                {(['general', 'coding'] as const).map(id => (
                  <button key={id} onClick={() => { switchChatMode(id); setShowToolbar(false) }}
                    title={id === 'coding' ? '编程模式：工作目录边界 + 工具优先 + 代码规范' : '通用对话模式'}
                    className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                    style={{ background: chatMode === id ? c.surfaceActive : 'transparent', border: `1px solid ${chatMode === id ? c.border : 'transparent'}`, color: chatMode === id ? c.textHead : c.textTertiary }}>
                    {id === 'coding' ? 'Coding' : '通用'}
                  </button>
                ))}
                {MODES.map(m => {
                  const on = modes[m.key]
                  return (
                    <button key={m.key} onClick={() => toggleMode(m.key)} title={m.title} aria-pressed={on}
                      className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                      style={{
                        background: on ? `${m.color}1a` : 'transparent',
                        border: `1px solid ${on ? `${m.color}66` : c.border}`,
                        color: on ? m.color : c.textSecondary,
                      }}>
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                        <path strokeLinecap="round" strokeLinejoin="round" d={m.icon} />
                      </svg>
                      <span className="text-[12px] font-medium">{m.label}</span>
                    </button>
                  )
                })}
                <button onClick={toggleKb} title="知识库检索增强（RAG）：开启后本条会检索你的笔记/索引并引用作答" aria-pressed={kbOn}
                  className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors"
                  style={{
                    background: kbOn ? '#0596691a' : 'transparent',
                    border: `1px solid ${kbOn ? '#05966966' : c.border}`,
                    color: kbOn ? '#059669' : c.textSecondary,
                  }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
                  </svg>
                  <span className="text-[12px] font-medium">知识库</span>
                </button>
                {modes.swarm && (
                  <select value={swarmTeam} onChange={e => setSwarmTeam(e.target.value)}
                    className="h-8 px-2 rounded-full text-[12px] outline-none cursor-pointer shrink-0"
                    style={{ background: c.surfaceInput, color: c.textSecondary, border: `1px solid ${c.border}` }}
                    title="选择集群团队模板">
                    {SWARM_TEAM_OPTIONS.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                  </select>
                )}
              </div>

              {/* 对话模式 / 思考程度 / 预设 */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <div className="h-8 p-0.5 rounded-full flex items-center shrink-0 jt-composer-secondary" style={{ background: c.surfaceInput }}>
                  {([['general', '通用'], ['coding', 'Coding']] as const).map(([id, label]) => {
                    const active = chatMode === id
                    return (
                      <button key={id} onClick={() => switchChatMode(id)}
                        className="h-7 px-2.5 rounded-full text-[11.5px] font-medium transition-all"
                        style={active
                          ? { background: c.surfaceCard, color: c.textHead, boxShadow: '0 1px 2px rgba(0,0,0,0.10)' }
                          : { color: c.textTertiary }}
                        title={id === 'coding' ? '编程模式：工作目录边界 + 工具优先 + 代码规范' : '通用对话模式'}>
                        {label}
                      </button>
                    )
                  })}
                </div>
                <button onClick={() => setShowThinking(v => !v)}
                  className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors shrink-0 jt-composer-secondary"
                  style={{ background: showThinking ? c.surfaceActive : 'transparent' }}
                  title="调整思考程度" aria-label="调整思考程度">
                  <span className="relative flex">
                    {thinking === 'max' && <span className="think-halo" />}
                    <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none"
                      stroke={THINK_COLORS[thinking]} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                      <path d="M13 2L4.5 13.5H11l-1 8.5L18.5 10H12l1-8z" />
                    </svg>
                  </span>
                  <span className="text-[12.5px] font-medium" style={{ color: THINK_COLORS[thinking] }}>
                    思考:{curThink.label}
                  </span>
                </button>
                <div className="relative shrink-0">
                  <button onClick={() => setPresetOpen(v => !v)} disabled={!value.trim()}
                    className="h-8 px-2.5 rounded-full flex items-center gap-1.5 transition-colors disabled:opacity-40"
                    style={{ background: presetOpen ? c.surfaceActive : 'transparent', color: c.textSecondary }}
                    title="提示词预设：对输入内容套用常用指令">
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 3v4M3 5h4M6 17v4m-2-2h4m5-16l2.286 6.857L21 12l-5.714 2.143L13 21l-2.286-6.857L5 12l5.714-2.143L13 3z" />
                    </svg>
                    <span className="text-[12px] font-medium">预设</span>
                  </button>
                  {presetOpen && (
                    <div className="absolute left-0 bottom-9 z-30 rounded-xl py-1 shadow-lg w-44 animate-fade-in glass-strong"
                      style={{ border: `1px solid ${c.border}` }} onMouseLeave={() => setPresetOpen(false)}>
                      {PROMPT_PRESETS.map(p => (
                        <button key={p.id} onClick={() => { applyPreset(p.tpl); setPresetOpen(false) }}
                          className="w-full text-left px-3 py-1.5 text-[12px] transition-colors"
                          style={{ color: c.text }} onMouseEnter={ev => ev.currentTarget.style.background = c.surfaceHover} onMouseLeave={ev => ev.currentTarget.style.background = 'transparent'}>
                          {p.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* 模型切换 */}
              {(() => {
                const modelList = [...new Set([...((settings as any)?.models || []), settings?.model].filter(Boolean))]
                if (modelList.length === 0) return null
                return (
                  <select value={currentModel || ''} onChange={e => onModelChange?.(e.target.value)}
                    className="text-[12px] rounded-lg px-2.5 h-8 outline-none cursor-pointer w-full"
                    style={{ background: c.surfaceInput, color: c.textSecondary, border: `1px solid ${c.border}` }}>
                    {modelList.map(m => <option key={m} value={m}>{m}</option>)}
                  </select>
                )
              })()}

              {showSkillSelector && (
                <div className="rounded-xl border p-2.5" style={{ borderColor: c.border, background: c.surfaceInput }}>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-medium" style={{ color: c.textSecondary }}>技能 ({selectedSkillIds.length}/{installedSkills.length})</span>
                    <button onClick={() => selectedSkillIds.length === installedSkills.length ? setSelectedSkillIds([]) : setSelectedSkillIds(installedSkills.map(s => s.name))}
                      className="text-[11px]" style={{ color: c.accent }}>
                      {selectedSkillIds.length === installedSkills.length ? '取消全选' : '全选'}
                    </button>
                  </div>
                  <div className="max-h-48 overflow-y-auto space-y-1">
                    {installedSkills.length === 0 ? (
                      <div className="px-2 py-4 text-center text-xs" style={{ color: c.textTertiary }}>暂无已安装的技能</div>
                    ) : installedSkills.map(skill => {
                      const checked = selectedSkillIds.includes(skill.name)
                      return (
                        <label key={skill.name} className="flex items-center gap-2 px-2 py-1.5 cursor-pointer rounded-lg transition-colors"
                          style={{ color: c.text }}>
                          <input type="checkbox" checked={checked} onChange={() => toggleSkill(skill.name)} className="w-3.5 h-3.5 rounded" style={{ accentColor: c.accent }} />
                          <div className="min-w-0">
                            <div className="text-sm font-medium truncate" style={{ color: c.textHead }}>{skill.display_name || skill.name}</div>
                            {skill.description && <div className="text-[10px] truncate" style={{ color: c.textTertiary }}>{skill.description}</div>}
                          </div>
                        </label>
                      )
                    })}
                  </div>
                  <button onClick={() => setShowSkillSelector(false)} className="w-full mt-2 py-1.5 rounded-lg text-xs font-medium"
                    style={{ background: c.accent, color: c.accentText }}>确认</button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 思考程度面板 —— 参考 ChatGPT / Codex 的强度选择器 */}
        {showThinking && (
          <div className="absolute bottom-full left-0 mb-3 z-40 w-[440px] max-w-full rounded-2xl border shadow-lg animate-fade-in px-4 pt-3.5 pb-4 glass-strong"
            style={{ borderColor: c.border }}>
            {/* 头部：闪电 · 档位 · 重置（最大档带光环） */}
            <div className="relative flex items-center mb-0.5">
              <span className="relative flex shrink-0">
                {thinking === 'max' && <span className="think-halo" />}
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none"
                  stroke={THINK_COLORS[thinking]} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                  <path d="M13 2L4.5 13.5H11l-1 8.5L18.5 10H12l1-8z" />
                </svg>
              </span>
              <div className="flex-1 flex items-center justify-center gap-1">
                <span className="text-[17px] font-bold tracking-tight" style={{ color: THINK_COLORS[thinking] }}>
                  {curThink.label}
                </span>
                <button onClick={cycleThink} title="切换到下一档"
                  className="w-5 h-5 rounded flex items-center justify-center transition-colors"
                  style={{ color: c.textTertiary }}
                  onMouseEnter={e => { e.currentTarget.style.background = c.surfaceHover }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}>
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                  </svg>
                </button>
              </div>
              <button onClick={() => setThinking(THINK_DEFAULT)} title="恢复默认（中）"
                className="w-6 h-6 rounded-md flex items-center justify-center shrink-0 transition-colors"
                style={{ color: c.textTertiary }}
                onMouseEnter={e => { e.currentTarget.style.background = c.surfaceHover }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}>
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h5M4.05 13A9 9 0 106 5.3L4 8" />
                </svg>
              </button>
            </div>

            {/* 当前模型 */}
            <div className="text-center text-[11.5px] mb-3 truncate" style={{ color: c.textTertiary }}>
              {currentModel || settings?.model || '默认模型'}
            </div>

            {/* 强度滑块（轨道上有持续游动的小点） */}
            <div className="think-slider-wrap">
              <input type="range" min={0} max={THINK_LEVELS.length - 1} step={1} value={thinkIdx}
                onChange={e => setThinking(THINK_LEVELS[Number(e.target.value)].id)}
                className="think-slider" aria-label="思考程度" />
              <div className="think-dots" aria-hidden="true" />
            </div>

            {/* 档位刻度 */}
            <div className="flex justify-between mt-2 px-[7px]">
              {THINK_LEVELS.map((l, i) => (
                <button key={l.id} onClick={() => setThinking(l.id)}
                  className="text-[10.5px] transition-colors"
                  style={{ color: i === thinkIdx ? THINK_COLORS[thinking] : c.textMuted, fontWeight: i === thinkIdx ? 600 : 400 }}>
                  {l.label}
                </button>
              ))}
            </div>

            <div className="mt-2.5 text-center text-[11.5px]" style={{ color: c.textTertiary }}>{curThink.hint}</div>
          </div>
        )}

        {/* 录音指示 */}
        {(isListening || transcribing) && (
          <div className="mb-2 h-8 flex items-center justify-center">
            {isListening && !transcribing && (
              sttEngine === 'browser' ? (
                <div className="flex items-center gap-2">
                  <span className="w-2 h-2 rounded-full animate-pulse" style={{ background: c.toolErr }} />
                  <span className="text-[11.5px]" style={{ color: c.textSecondary }}>正在聆听…点击麦克风结束</span>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <div className="flex items-end gap-[3px] h-5">
                    {Array.from({ length: 20 }).map((_, i) => {
                      const wave = 0.4 + 0.6 * Math.abs(Math.sin(i * 0.85 + Date.now() / 280))
                      return (
                        <span key={i} className="w-[3px] rounded-full transition-all duration-75"
                          style={{ height: `${Math.max(3, 4 + volume * 20 * wave)}px`, background: c.accent, opacity: 0.75 + 0.25 * wave }} />
                      )
                    })}
                  </div>
                  <span className="text-[11.5px]" style={{ color: c.textSecondary }}>录音中…点击麦克风结束并转写</span>
                </div>
              )
            )}
            {transcribing && (
              <div className="flex items-center gap-2">
                <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none" style={{ color: c.accent }}>
                  <circle className="opacity-20" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="3" />
                  <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                <span className="text-[11.5px]" style={{ color: c.accent }}>正在转写…</span>
              </div>
            )}
          </div>
        )}

        {/* 斜杠命令菜单：输入 / 触发，↑↓ 选择，Enter 执行 */}
        {slashActive && slashMatches.length > 0 && (
          <div className="absolute bottom-full left-0 right-0 mb-2 z-40 rounded-2xl border shadow-lg animate-fade-in overflow-hidden glass-strong"
            style={{ borderColor: c.border }}>
            <div className="py-1.5 max-h-64 overflow-y-auto scrollbar-thin">
              {slashMatches.map((sc, i) => (
                <button key={sc.key} onClick={() => applySlash(sc)} onMouseEnter={() => setSlashIdx(i)}
                  className="w-full flex items-center gap-3 px-4 py-2 text-left transition-colors"
                  style={{ background: i === slashIdx ? c.surfaceHover : 'transparent' }}>
                  <span className="text-[12.5px] font-mono font-semibold shrink-0" style={{ color: c.accent }}>/{sc.cmd}</span>
                  <span className="text-[12.5px]" style={{ color: c.text }}>{sc.label}</span>
                  <span className="ml-auto text-[11px] shrink-0 hidden sm:inline" style={{ color: c.textTertiary }}>{sc.hint}</span>
                </button>
              ))}
            </div>
            <div className="px-4 py-1.5 text-[10.5px] border-t" style={{ color: c.textMuted, borderColor: c.borderLight }}>
              ↑↓ 选择 · Enter 确认 · Esc 取消 · 命令后的文字会保留
            </div>
          </div>
        )}

        {/* 剪贴板历史面板（v14.9） */}
        {clipOpen && (
          <div className="absolute bottom-full left-0 right-0 mb-2 z-40 rounded-2xl border shadow-lg animate-fade-in overflow-hidden glass-strong"
            style={{ borderColor: c.border }}>
            <div className="flex items-center px-4 py-2 border-b" style={{ borderColor: c.borderLight }}>
              <span className="text-[11.5px] font-semibold" style={{ color: c.textHead }}>剪贴板历史</span>
              <span className="flex-1" />
              {clipItems.length > 0 && (
                <button onClick={() => { void import('../utils/clipboardHistory').then(m => { m.clearClipHistory(); refreshClips() }) }}
                  className="text-[10.5px] px-2 py-0.5 rounded-md" style={{ color: c.textTertiary }}>清空</button>
              )}
              <button onClick={() => setClipOpen(false)} className="ml-2 text-[10.5px] px-2 py-0.5 rounded-md" style={{ color: c.textTertiary }}>关闭</button>
            </div>
            <div className="py-1.5 max-h-56 overflow-y-auto scrollbar-thin">
              {clipItems.length === 0 && (
                <div className="px-4 py-3 text-[12px]" style={{ color: c.textTertiary }}>
                  还没有复制记录——在对话里复制消息/代码后会出现在这里（上限 20 条）
                </div>
              )}
              {clipItems.map((it) => (
                <div key={it.ts} className="group flex items-start gap-2 px-4 py-2 transition-colors" style={{ background: 'transparent' }}>
                  <button onClick={() => {
                    setValue(v => (v ? v + '\n' + it.text : it.text))
                    setClipOpen(false)
                    setTimeout(() => textareaRef.current?.focus(), 30)
                  }}
                    className="flex-1 min-w-0 text-left" title="点击插入输入框">
                    <div className="text-[12px] line-clamp-2 whitespace-pre-wrap break-all" style={{ color: c.text }}>{it.text.slice(0, 160)}</div>
                    <div className="text-[10px] mt-0.5" style={{ color: c.textTertiary }}>
                      {new Date(it.ts).toLocaleTimeString()}{it.src === 'code' ? ' · 代码' : it.src === 'msg' ? ' · 消息' : it.src === 'table' ? ' · 表格' : ''}
                    </div>
                  </button>
                  <button onClick={() => { removeClipItem(it.ts); refreshClips() }}
                    className="opacity-0 group-hover:opacity-100 text-[11px] px-1.5 rounded" style={{ color: c.textTertiary }} title="删除该条">×</button>
                </div>
              ))}
            </div>
          </div>
        )}
        {/* @ 文件提及菜单：输入 @ 触发，补全工作区文件路径 */}
        {mentionActive && (mentionHits.length > 0 || mentionLoading) && (
          <div className="absolute bottom-full left-0 right-0 mb-2 z-40 rounded-2xl border shadow-lg animate-fade-in overflow-hidden glass-strong"
            style={{ borderColor: c.border }}>
            <div className="py-1.5 max-h-64 overflow-y-auto scrollbar-thin">
              {mentionLoading && mentionHits.length === 0 && (
                <div className="px-4 py-2 text-[12px]" style={{ color: c.textTertiary }}>搜索文件中…</div>
              )}
              {mentionHits.map((f, i) => (
                <button key={f.path} onClick={() => applyMention(f)} onMouseEnter={() => setMentionIdx(i)}
                  className="w-full flex items-center gap-3 px-4 py-2 text-left transition-colors"
                  style={{ background: i === mentionIdx ? c.surfaceHover : 'transparent' }}>
                  <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8} style={{ color: c.textTertiary }}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
                  </svg>
                  <span className="text-[12.5px] font-medium shrink-0" style={{ color: c.text }}>{f.name}</span>
                  <span className="ml-auto text-[11px] truncate shrink min-w-0 hidden sm:inline" style={{ color: c.textTertiary }}>{f.path}</span>
                </button>
              ))}
              {!mentionLoading && mentionHits.length === 0 && (
                <div className="px-4 py-2 text-[12px]" style={{ color: c.textTertiary }}>没有匹配的文件</div>
              )}
            </div>
            <div className="px-4 py-1.5 text-[10.5px] border-t" style={{ color: c.textMuted, borderColor: c.borderLight }}>
              ↑↓ 选择 · Enter 插入 · Esc 取消 · 插入的是带路径的链接
            </div>
          </div>
        )}

        {/* Composer —— ChatGPT 布局：文本域在上，操作行在下；毛玻璃透出动态壁纸。
            整个容器是拖放区：拖文件进来即成附件，比点附件按钮更顺手 */}
        <div
          onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDragOver(true) }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false) }}
          onDrop={handleDrop}
          className="rounded-[26px] border transition-shadow relative"
          style={{
            background: glass,
            backdropFilter: 'blur(20px) saturate(1.15)',
            WebkitBackdropFilter: 'blur(20px) saturate(1.15)',
            borderColor: dragOver ? c.accent : focused ? c.accent : c.border,
            boxShadow: dragOver
              ? `0 0 0 3px ${c.accent}22`
              : focused ? '0 2px 14px rgba(0,0,0,0.08)' : '0 1px 8px rgba(0,0,0,0.05)',
          }}>
          {/* 拖放中遮罩：明确告知"松手即成附件"，以及哪些会被挡掉 */}
          {dragOver && (
            <div className="absolute inset-0 z-30 rounded-[26px] flex flex-col items-center justify-center gap-1.5 pointer-events-none"
              style={{ background: `${c.accent}0f`, backdropFilter: 'blur(2px)' }}>
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6} style={{ color: c.accent }}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" />
              </svg>
              <span className="text-[12.5px] font-medium" style={{ color: c.accent }}>松手即加入附件</span>
              <span className="text-[10.5px]" style={{ color: c.textTertiary }}>支持代码 / 文本 / 图片 / PDF · 单个最大 20MB</span>
            </div>
          )}

          {/* 已附加文件 */}
          {attachedFiles.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-4 pt-3">
              {attachedFiles.map((file, idx) => (
                <span key={file.path || `${file.name}-${idx}`} className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px]"
                  style={{ background: c.surfaceInput, border: `1px solid ${c.border}`, color: c.textSecondary }}>
                  {isAudioFileName(file.name) ? '♪ ' : ''}{file.name}
                  <button onClick={() => removeAttached(file, idx)} className="hover:opacity-70" style={{ color: c.textTertiary }}>&times;</button>
                </span>
              ))}
            </div>
          )}

          {/* 拖放结果 / 发送前自检提示 */}
          {(dragNotice || checkNotice) && (
            <div className="px-4 pt-2 space-y-1">
              {dragNotice && <div className="text-[11px]" style={{ color: c.textTertiary }}>{dragNotice}</div>}
              {checkNotice && (
                <div className="flex items-start gap-1.5 text-[11.5px] leading-relaxed"
                  style={{ color: '#b45309' }}>
                  <svg className="w-3.5 h-3.5 shrink-0 mt-px" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-9 3.75h.008v.008H12v-.008z" />
                  </svg>
                  <span>{checkNotice}</span>
                </div>
              )}
            </div>
          )}

          {modes.gongwen && (
            <div className="flex flex-wrap gap-1.5 px-1 pt-2">
              {PROMPT_TEMPLATES.filter(tp => tp.id.startsWith('gw-')).map(tp => (
                <button key={tp.id} onClick={() => {
                  setValue(v => `${tp.body}\n\n【写作任务】${v.trim() || '……'}`)
                  setTimeout(() => textareaRef.current?.focus(), 30)
                }}
                  className="h-7 px-2.5 rounded-full text-[11.5px] flex items-center gap-1 transition-colors"
                  style={{ border: '1px solid #c7000b44', color: '#c7000b', background: '#c7000b0d' }}
                  title={tp.description}>
                  {tp.name.replace('公文·', '')}
                </button>
              ))}
            </div>
          )}
          <textarea ref={textareaRef} value={value}
            onChange={e => {
              const next = e.target.value
              // 片段触发器：输入 "log " 时整段替换为片段内容。
              // 只在"用户刚敲完一个空格"时尝试，避免每输入一个字符都全表扫描。
              if (next.endsWith(' ') && next.length > value.length) {
                const hit = matchTrigger(next, loadSnippets())
                if (hit && snippetVars(hit.snippet.body).length === 0) {
                  const expanded = hit.rest ? `${hit.snippet.body}\n${hit.rest}` : hit.snippet.body
                  setValue(expanded)
                  scheduleMention(expanded, expanded.length)
                  return
                }
              }
              setValue(next)
              scheduleMention(next, e.target.selectionStart ?? next.length)
            }}
            onPaste={handlePaste} onKeyDown={handleKeyDown}
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
            placeholder={disabled ? t(`回复生成中，发送将排队（${queueCount} 条待发）`, `Reply in progress — queued (${queueCount})`) : chatMode === 'coding' ? t('描述编程任务，可直接粘贴报错信息…', 'Describe the coding task; paste errors directly…') : t(`给 ${ASSISTANT_NAME} 发送消息`, `Message ${ASSISTANT_NAME}`)}
            rows={fullscreenEdit ? 16 : 1}
            className="w-full bg-transparent text-[16px] px-5 pt-3.5 pb-1 resize-none outline-none disabled:opacity-50 leading-[1.6]"
            style={{ color: c.text, caretColor: c.accent, maxHeight: fullscreenEdit ? 'none' : 200, minHeight: fullscreenEdit ? 380 : 28 }} />

          {/* 操作行 —— ChatGPT 风格：+ 菜单 ·（激活标签）· 麦克风 · 发送 */}
          <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 px-2.5 pb-2.5 pt-0.5">
            <button onClick={() => { setShowToolbar(v => !v); setShowThinking(false) }}
              className="w-8 h-8 rounded-full flex items-center justify-center transition-colors shrink-0"
              style={{ color: c.textSecondary, background: showToolbar ? c.surfaceActive : 'transparent' }}
              onMouseEnter={e => { if (!showToolbar) e.currentTarget.style.background = c.surfaceHover }}
              onMouseLeave={e => { if (!showToolbar) e.currentTarget.style.background = 'transparent' }}
              title="工具 · 模式 · 模型" aria-label="工具 · 模式 · 模型">
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 5v14M5 12h14" />
              </svg>
            </button>


            {/* 高频能力直排（开启后由右侧已启用 chip 接管，避免重复） */}
            {!modes.search && (
              <button onClick={() => toggleMode('search')} aria-pressed={false}
                title="联网搜索（web_search）" aria-label="联网搜索"
                className="h-8 px-2.5 rounded-full flex items-center gap-1.5 shrink-0 transition-colors jt-composer-secondary"
                style={{ border: `1px solid ${c.border}`, color: c.textSecondary }}>
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c1.657 0 3 4.03 3 9s-1.343 9-3 9-3-4.03-3-9 1.343-9 3-9z" /></svg>
                <span className="text-[12px] font-medium">联网</span>
              </button>
            )}
            {!modes.gongwen && (
              <button onClick={() => toggleMode('gongwen')} aria-pressed={false}
                title="公文写作（GB/T 9704 规范）" aria-label="公文写作"
                className="h-8 px-2.5 rounded-full flex items-center gap-1.5 shrink-0 transition-colors jt-composer-secondary"
                style={{ border: `1px solid ${c.border}`, color: c.textSecondary }}>
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}><path strokeLinecap="round" strokeLinejoin="round" d="M6 2h9l5 5v15H6V2zm8 1.5V8h4.5M9 12h8M9 15.5h8M9 19h5" /></svg>
                <span className="text-[12px] font-medium">公文</span>
              </button>
            )}
            {/* 已启用项：ChatGPT 的 tools chip 位（点击即关闭，全部功能保留在 + 菜单内） */}
            {MODES.filter(m => modes[m.key]).map(m => (
              <button key={m.key} onClick={() => toggleMode(m.key)} title={`关闭${m.label}`}
                className="h-8 pl-2.5 pr-2 rounded-full flex items-center gap-1.5 shrink-0 transition-colors"
                style={{ background: `${m.color}14`, border: `1px solid ${m.color}59`, color: m.color }}>
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d={m.icon} />
                </svg>
                <span className="text-[12px] font-medium">{m.label}</span>
                <svg className="w-3 h-3 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            ))}
            {kbOn && (
              <button onClick={toggleKb} title="关闭知识库增强"
                className="h-8 pl-2.5 pr-2 rounded-full flex items-center gap-1.5 shrink-0 transition-colors"
                style={{ background: '#05966914', border: '1px solid #05966959', color: '#059669' }}>
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4" />
                </svg>
                <span className="text-[12px] font-medium">知识库</span>
                <svg className="w-3 h-3 opacity-60" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            )}
            {/* 思考程度：常驻下拉（对应参考 UI 的 "High ▾" 芯片） */}
            <span className="h-8 pl-2.5 pr-1.5 rounded-full flex items-center gap-1 shrink-0 transition-colors jt-composer-secondary"
              style={{ background: `${THINK_COLORS[thinking]}14`, border: `1px solid ${THINK_COLORS[thinking]}59` }}
              title="思考程度：档位越深推理越充分">
              <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ color: THINK_COLORS[thinking] }}>
                <path d="M13 2L4.5 13.5H11l-1 8.5L18.5 10H12l1-8z" />
              </svg>
              <select value={thinking} onChange={e => setThinking(e.target.value)} aria-label="思考程度"
                className="bg-transparent outline-none cursor-pointer text-[12px] font-medium appearance-none pr-0.5"
                style={{ color: THINK_COLORS[thinking] }}>
                {THINK_LEVELS.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}
              </select>
              <svg className="w-3 h-3 opacity-60 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2} style={{ color: THINK_COLORS[thinking] }}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
              </svg>
            </span>

            {/* 模型：常驻下拉（对应参考 UI 的 "gpt-5.6-sol ▾" 芯片） */}
            {(() => {
              // 免费模型置顶（默认可选），用户自定义与上游清单跟在后面
              const mineSet = [...new Set([...liveModels, ...((settings as any)?.models || []), settings?.model].filter(Boolean))] as string[]
              const mine = mineSet.filter(m => !freeModels.includes(m))
              const freeHit = freeModels.filter(m => mineSet.includes(m) || true)
              const modelChoices = mineSet.length ? mineSet : freeHit
              const cur = currentModel || settings?.model || ''
              if (modelChoices.length === 0) {
                return <span className="h-8 px-2.5 rounded-full flex items-center text-[12px] font-mono shrink-0 max-w-[170px] truncate jt-composer-secondary" style={{ background: c.surfaceInput, color: c.textTertiary, border: `1px solid ${c.border}` }} title={modelsErr || '未配置模型（设置 → 推理）'}>{modelsLoading ? '拉取中…' : (cur || '未配置模型')}</span>
              }
              return (
                <span className="h-8 pl-2.5 pr-1.5 rounded-full flex items-center gap-1 shrink-0 max-w-[190px] jt-composer-secondary" style={{ background: c.surfaceInput, border: `1px solid ${c.border}` }}
                  title={modelsErr ? `上游拉取失败：${modelsErr}（显示已缓存清单）` : `切换模型 · 共 ${modelChoices.length} 个`}>
                  <select value={cur}
                    // 展开即实时拉取当前供应商的模型清单
                    onFocus={() => { fetchLiveModels() }}
                    onMouseDown={() => { fetchLiveModels() }}
                    onChange={e => onModelChange?.(e.target.value)} aria-label="切换模型"
                    className="bg-transparent outline-none cursor-pointer text-[12px] font-mono appearance-none max-w-[150px] truncate"
                    style={{ color: c.textSecondary }}>
                    <optgroup label="免费模型（免 key）">
                      {freeModels.map(m => <option key={'f_'+m} value={m}>{m}</option>)}
                    </optgroup>
                    {mine.length > 0 && (
                      <optgroup label="我的模型">
                        {mine.map(m => <option key={m} value={m}>{m}</option>)}
                      </optgroup>
                    )}
                  </select>
                  <svg className="w-3 h-3 opacity-60 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2} style={{ color: c.textTertiary }}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                  </svg>
                </span>
              )
            })()}

            {modes.swarm && (
              <select value={swarmTeam} onChange={e => setSwarmTeam(e.target.value)}
                className="h-8 px-2 rounded-full text-[12px] outline-none cursor-pointer shrink-0"
                style={{ background: c.surfaceInput, color: c.textSecondary, border: `1px solid ${c.border}` }}
                title="选择集群团队模板">
                {SWARM_TEAM_OPTIONS.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
            )}

            {(selectedSkillIds.length > 0 || attachedFiles.length > 0) && (
              <span className="text-[11px] px-2 py-0.5 rounded-full" style={{ background: c.surfaceInput, color: c.textSecondary }}>
                {selectedSkillIds.length > 0 && `${selectedSkillIds.length} 技能`}
                {selectedSkillIds.length > 0 && attachedFiles.length > 0 && ' · '}
                {attachedFiles.length > 0 && `${attachedFiles.length} 附件`}
              </span>
            )}

            <div className="flex-1" />

            {/* 全屏编辑长文 */}
            {(value.trim().length > 80 || fullscreenEdit) && (
              <button onClick={() => setFullscreenEdit(v => !v)}
                className="w-8 h-8 rounded-full flex items-center justify-center transition-colors shrink-0"
                style={{ color: fullscreenEdit ? c.accent : c.textSecondary, background: fullscreenEdit ? c.surfaceActive : 'transparent' }}
                title={fullscreenEdit ? '退出全屏编辑 (Esc)' : '全屏编辑长文'}>
                {fullscreenEdit ? (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M9 9V4.5M9 9H4.5M15 9h4.5M15 9V4.5M9 15v4.5M9 15H4.5M15 15h4.5M15 15v4.5" />
                  </svg>
                ) : (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 3.75v4.5m0-4.5h4.5m-4.5 0L9 9M20.25 3.75h-4.5m4.5 0v4.5m0-4.5L15 9M3.75 20.25v-4.5m0 4.5h4.5m-4.5 0L9 15M20.25 20.25v-4.5m0 4.5h-4.5m4.5 0L15 15" />
                  </svg>
                )}
              </button>
            )}

            {/* 输入 Token 实时估算 */}
            {value.trim() && (
              <span className="text-[11px] font-mono select-none shrink-0" style={{ color: c.textMuted }} title="当前输入的 Token 估算">
                ≈{estimateTokens(value)} tok
              </span>
            )}

            <button onClick={toggleListening} disabled={disabled}
              className="w-8 h-8 rounded-full flex items-center justify-center transition-colors shrink-0"
              style={{ color: isListening ? c.toolErr : c.textSecondary, background: isListening ? `${c.toolErr}18` : 'transparent' }}
              onMouseEnter={e => { if (!isListening) e.currentTarget.style.background = c.surfaceHover }}
              onMouseLeave={e => { if (!isListening) e.currentTarget.style.background = 'transparent' }}
              title={browserSttBroken ? '语音输入（本地识别引擎）' : '语音输入（浏览器实时识别）'} aria-label="语音输入">
              <svg className={`w-[18px] h-[18px] ${isListening ? 'animate-pulse' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 18.75a6 6 0 006-6v-1.5m-6 7.5a6 6 0 01-6-6v-1.5m6 7.5v3.75m-3.75 0h7.5M12 15.75a3 3 0 01-3-3V4.5a3 3 0 116 0v8.25a3 3 0 01-3 3z" />
              </svg>
            </button>

            {value.trim().length >= 1 && (
              <span className="text-[10px] font-mono mr-1 shrink-0 select-none" style={{ color: c.textMuted }} title="字数">
                {value.replace(/\s/g, '').length}
              </span>
            )}
            <button onClick={handleSend} disabled={!canSend}
              className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 transition-all ${thinking === 'max' && canSend ? 'think-halo-glow' : ''}`}
              style={{
                background: canSend ? c.accent : c.surfaceActive,
                color: canSend ? c.accentText : c.textMuted,
                cursor: canSend ? 'pointer' : 'not-allowed',
              }}
              title={t('发送', 'Send')} aria-label={t('发送', 'Send')}>
              <svg className="w-[18px] h-[18px]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 12L3.269 3.126A59.768 59.768 0 0121.485 12 59.77 59.77 0 013.27 20.876L5.999 12zm0 0h7.5" />
              </svg>
            </button>
          </div>
        </div>

        {/* 消息队列指示 */}
        {schedAt !== null && (
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl text-[11.5px] mx-auto w-full" style={{ maxWidth: wide ? 1100 : 860, background: 'rgba(16,163,127,.10)', color: 'var(--brand, #10a37f)' }}>
            <svg className="w-3.5 h-3.5 animate-pulse" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            <span>定时发送：{schedLeft >= 60 ? Math.floor(schedLeft / 60) + ' 分 ' + (schedLeft % 60) + ' 秒' : schedLeft + ' 秒'}后自动发出</span>
            <span className="flex-1" />
            <button onClick={stopSchedule} className="px-2.5 h-6 rounded-full text-[11px] font-medium" style={{ background: c.bgInput, color: c.textSecondary }}>取消</button>
          </div>
        )}
        {queueCount > 0 && (
          <div className="mb-1.5 rounded-xl border overflow-hidden animate-fade-in" style={{ background: c.bgCard, borderColor: c.border }}>
            <div className="flex items-center gap-2 px-3 h-8 border-b" style={{ borderColor: c.borderLight }}>
              <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none" style={{ color: c.accent }}>
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
              </svg>
              <span className="text-[11.5px] font-medium" style={{ color: c.textSecondary }}>
                消息队列 · {queueCount} 条待发
              </span>
              <span className="ml-auto text-[10.5px]" style={{ color: c.textTertiary }}>{t('当前回复结束后自动依次发送', 'Will send automatically after the current reply')}</span>
            </div>
            <div className="max-h-32 overflow-y-auto scrollbar-thin">
              {(queueItems || []).map((q, i) => (
                <div key={q.id} className="group flex items-center gap-2 px-3 py-1.5" style={{ borderTop: i > 0 ? `1px solid ${c.borderLight}` : 'none' }}>
                  <span className="w-4 h-4 rounded-full flex items-center justify-center text-[9px] font-bold shrink-0"
                    style={{ background: c.bgInput, color: c.textTertiary }}>{i + 1}</span>
                  <span className="text-[12px] truncate flex-1" style={{ color: c.textSecondary }} title={q.content}>
                    {q.content.replace(/\s+/g, ' ').slice(0, 80) || '（空）'}
                  </span>
                  <button onClick={() => onRemoveQueued?.(q.id)}
                    className="w-5 h-5 rounded-full flex items-center justify-center shrink-0 opacity-0 group-hover:opacity-100 transition-opacity"
                    style={{ color: c.textTertiary }}
                    onMouseEnter={e => { e.currentTarget.style.background = c.surfaceHover; e.currentTarget.style.color = c.toolErr }}
                    onMouseLeave={e => { e.currentTarget.style.background = 'transparent'; e.currentTarget.style.color = c.textTertiary }}
                    title="取消发送">
                    <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* composer 状态条：模式 · 模型 · 工作目录 · git 分支 */}
        <ComposerStatusBar chatMode={chatMode} modelLabel={currentModel || settings?.model || ''} workDir={settings?.workDir || ''} disabled={disabled}
          engine={settings?.agentEngine} onSwitchEngine={() => {
            const all = ['vercel', 'server', 'client', 'ultra', 'harness', 'auto', 'super'];
            const cur = String(settings?.agentEngine || 'vercel');
            const next = all[(all.indexOf(cur) + 1) % all.length];
            try { const raw = localStorage.getItem('lyclaw_settings'); const st = raw ? JSON.parse(raw) : {}; st.agentEngine = next; localStorage.setItem('lyclaw_settings', JSON.stringify(st)); } catch {}
            fetch('/api/agent/engine', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine: next }) }).catch(() => {});
            window.dispatchEvent(new CustomEvent('settings-updated', { detail: { ...(settings || {}), agentEngine: next } }));
          }} />

        {/* 免责声明 + 上下文仪表 */}
        <div className="mt-1 flex items-center justify-center gap-3 text-[11.5px]" style={{ color: c.textTertiary }}>
          <span className="text-center">
            {sttError ? <span style={{ color: c.toolErr }}>{sttError} </span> : null}
            {disabled ? '正在思考…' : `${ASSISTANT_NAME} 可能会犯错。请核查重要信息。`}
          </span>
          {/* 输入统计（v12.1）：只在有内容时显示，空输入不占位 */}
          {stats.chars > 0 && (
            <span className="text-[10px] font-mono shrink-0 mr-2" style={{ color: c.textMuted }}
              title="估算值：中文约 1 字 1 token，英文约 4 字符 1 token">
              {stats.chars} 字 · ~{stats.tokens} tokens
            </span>
          )}
          <ContextGauge parts={contextParts} limit={effectiveCtxLimit} />
        </div>

        <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleNativeFileChange} />
        <input ref={audioInputRef} type="file" accept="audio/*,.mp3,.wav,.m4a" multiple className="hidden" onChange={handleAudioPick} />
      </div>
    </div>
  )
}

// 性能（v18.7.0）：输入框是 2000 行的重组件，流式期间 useChat 每 ~50ms flush 一次
// setMessages 都会让它全量重渲染。它对 messages 的唯一用途是「上下文 token 估算」
// 的缓存键（msgCountKey = messages.length，见 historyTokensRef）——条数不变时估算值
// 本来就不重算。因此比较器把「长度相同的 messages」视为相等：逐字增长不再触发
// 输入框重渲染；条数变化或任一其他 prop 变化仍正常重渲染（显示结果与之前逐 flush
// 重渲染完全一致）。配套：ChatTab 侧 onTogglePlanMode 已提成稳定引用。
function messageInputPropsEqual(a: Props, b: Props): boolean {
  if ((a.messages?.length ?? 0) !== (b.messages?.length ?? 0)) return false
  const ka = a as unknown as Record<string, unknown>
  const kb = b as unknown as Record<string, unknown>
  for (const k of Object.keys(ka)) {
    if (k === 'messages') continue
    if (!Object.is(ka[k], kb[k])) return false
  }
  for (const k of Object.keys(kb)) {
    if (k === 'messages') continue
    if (!(k in ka)) return false
  }
  return true
}

export default memo(MessageInput, messageInputPropsEqual)
