import { useState, useEffect, useRef, useCallback, useReducer } from 'react'
import type { Message, Settings, ToolCall, ToolDef, AttachedFile } from '../types'
import { BUILTIN_TOOLS } from '../types'
import { listMessages, createMessage, updateMessageContent, updateMessageThinking, updateMessageToolCalls, updateMessageSwarm, updateMessageVariants, deleteMessagesAfter, effectiveApiKey } from '../store/storage'
import { streamChatViaServer } from '../engine/serverStream'
import { buildPermissionRequest, denialMessage } from '../../shared/permission'
import { askPermission, isSessionApproved, approveForSession } from '../app/permissionGate'
import { streamChat, type StreamCallbacks } from '../engine/stream'
import { isTurboOn, markTurboActive } from '../engine/turbo'
import { planCompression, mergeSummary, buildCompressedMessages, type ApiMsgLike } from '../engine/contextCompress'
import { executeTool } from '../engine/tools'
import { buildChatSystemPrompt } from '../engine/chatPrompt'
import { parsePlanArgs, planAck, planReject, loadPlan, savePlan, clearPlan, type Plan } from '../../shared/planTool'
import { gatePlanTool, PLAN_MODE_PROMPT, PLAN_MODE_INITIAL, planModeReducer } from '../../shared/planMode'
import { parsePlanFromText, looksLikePlan } from '../engine/planParse'
import { sanitizeTitle, fallbackTitle } from '../utils/titleSanitize'
import { baseName } from '../utils/pathName'
import { runtimeEnvLine } from '../utils/platform'
import { extractReasoning } from '../../shared/reasoning'
import { buildCodingPersona, OFFICE_MODE_SUFFIX } from '../../shared/chatModes'
import { refreshAgentsMd, getAgentsMd } from '../engine/agentsMd'
import { runSubagents } from '../engine/subagent'
import { pushNotice } from '../notify'
import { estimateTokens } from '../utils/tokens'
import { addUsage } from '../store/usage'
import { appendUsageRecord } from '../store/usageHistory'
import { describeError } from '../../shared/errors'
import { enqueue } from '../../shared/sendQueue'
import { loadQueue, saveQueue } from '../store/sendQueue'
import { useSendQueue } from './useSendQueue'

/** 正在流式输出的消息 ID（null = 没有在输出） */
type StreamingId = string | null

/**
 * 已加载的 Skill 工具缓存
 * 格式: Map<skillName, ToolDef[]>
 */
const loadedSkills = new Map<string, ToolDef[]>()

// ─── 集群生产力：团队模板 + 敏感操作拦截 ───
export type SwarmTeam = 'auto' | 'writing' | 'dev' | 'research' | 'employees'
import { loadEmployees, type Employee } from '../../shared/employees'

export const SWARM_TEAMS: Record<Exclude<SwarmTeam, 'auto'>, { name: string; agents: { name: string; role: string; task: (topic: string) => string }[] }> = {
  // employees 走 loadEmployees 的专门分支（见下方 team === 'employees'），此处占位保持类型完整
  employees: { name: '员工集群', agents: [] },
  writing: {
    name: '写作团队',
    agents: [
      { name: '研究员', role: '素材与结构', task: (t) => `调研与「${t}」相关的素材、要点，规划文章结构与论据清单` },
      { name: '撰写者', role: '起草全文', task: (t) => `基于素材与结构，撰写「${t}」的完整初稿并保存到工作区` },
      { name: '审校员', role: '润色校对', task: (t) => `审校「${t}」初稿：修正逻辑、润色语言、校对事实，输出终稿建议` },
    ],
  },
  dev: {
    name: '开发团队',
    agents: [
      { name: '架构师', role: '设计与规划', task: (t) => `为「${t}」设计技术方案与文件结构，在工作区输出设计文档` },
      { name: '实现者', role: '编写代码', task: (t) => `按设计方案实现「${t}」的核心代码，文件保存到工作区` },
      { name: '测试者', role: '运行验证', task: (t) => `运行/检查「${t}」的实现，修复问题并输出验证报告` },
    ],
  },
  research: {
    name: '研究团队',
    agents: [
      { name: '资料员', role: '收集资料', task: (t) => `围绕「${t}」收集关键资料与数据，在工作区整理成 notes.md` },
      { name: '分析员', role: '归纳分析', task: (t) => `基于资料分析「${t}」的要点、趋势与结论，输出分析笔记` },
      { name: '报告员', role: '成稿汇报', task: (t) => `整合分析结果，输出「${t}」的完整研究报告并保存` },
    ],
  },
}

// 敏感操作判定已收敛到 shared/sensitiveOps（主对话的权限闸门与集群共用同一判据）
import { checkSensitiveTool } from '../../shared/sensitiveOps'
import { fetchCompat } from '../api'

// ─── 上下文自动压缩 ───
// 每个会话的历史摘要（内存缓存 + /api/memories 持久化，跨重启有效）
const ctxSummaries = new Map<string, string>()

async function loadCtxSummary(sid: string): Promise<string> {
  if (ctxSummaries.has(sid)) return ctxSummaries.get(sid)!
  try {
    const res = await fetchCompat('/api/ctx-summary')
    if (res.ok) {
      const map = await res.json()
      const hit = (map && typeof map === 'object' && !Array.isArray(map)) ? map[sid] : null
      if (hit) { ctxSummaries.set(sid, String(hit)); return String(hit) }
    }
  } catch { /* ignore */ }
  return ''
}

export { ctxSummaries }

// ─── 音频附件：MiMo 先识别，再连同问题交主模型（v14.7）───
const AUDIO_EXT_RE = /\.(mp3|wav|m4a|aac|ogg|oga|opus|flac|amr|wma|webm)$/i
/** 性能（v14.9）：流结束把最终内容/工具调用 patch 进占位消息，替代整段 listMessages re-fetch。
 *  re-fetch 会换掉全部消息对象引用（tool_calls/variants 全新数组），击穿所有气泡 memo，
 *  且长会话要重新下载+反序列化整个会话。 */
function patchAssistantFinal(
  setMessages: React.Dispatch<React.SetStateAction<any[]>>,
  sessionId: string,
  assistantMsgId: string,
  patch: { content?: string; thinking?: string; tool_calls?: any[]; variants?: string[] },
): void {
  // 流畅度 v19.1.4：同 flush 路径——先查末尾（流式消息几乎总在最后），命中即
  // 只复制数组外壳、复用全部前缀引用，让未变消息的 memo 全部 bail out。
  setMessages(prev => {
    const i = prev.length && prev[prev.length - 1].id === assistantMsgId
      ? prev.length - 1 : prev.findIndex(m => m.id === assistantMsgId)
    if (i < 0) return prev
    const next = prev.slice()
    next[i] = {
      ...prev[i],
      ...(patch.content !== undefined ? { content: patch.content } : {}),
      ...(patch.thinking !== undefined ? { thinking: patch.thinking } : {}),
      ...(patch.tool_calls !== undefined ? { tool_calls: patch.tool_calls } : {}),
      ...(patch.variants !== undefined ? { variants: patch.variants } : {}),
    }
    return next
  })
}

const isAudioAttached = (f: any): boolean => {
  if (f?.dataUrl && String(f.dataUrl).startsWith('data:audio/')) return true
  if (f?.file && /^audio\//i.test(String(f.file.type || ''))) return true
  return AUDIO_EXT_RE.test(String(f?.name || ''))
}

const fileToDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
  const fr = new FileReader()
  fr.onload = () => resolve(String(fr.result || ''))
  fr.onerror = reject
  fr.readAsDataURL(file)
})

/** 把附件还原成 base64：dataUrl → 浏览器 File → 磁盘路径（服务端读） */
async function resolveAudioBase64(f: AttachedFile): Promise<{ b64: string; mime: string }> {
  let dataUrl = ''
  if (f.dataUrl) dataUrl = f.dataUrl
  else if (f.file) dataUrl = await fileToDataUrl(f.file)
  if (dataUrl) {
    const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/s)
    if (m) return { mime: m[1] || 'audio/mpeg', b64: m[2] }
    throw new Error('音频 dataUrl 格式异常')
  }
  if (f.path) {
    const r = await fetchCompat(`/api/file-base64?path=${encodeURIComponent(f.path)}`)
    if (!r.ok) throw new Error('读取音频文件失败 HTTP ' + r.status)
    const d = await r.json()
    if (d?.data) return { mime: d.mime || 'audio/mpeg', b64: d.data }
  }
  throw new Error('读不到音频数据')
}

/** MiMo 识别音频（语音→文字；音乐→曲风描述），失败回落本地/云端 STT 链 */
async function analyzeAttachedAudio(f: AttachedFile): Promise<string> {
  const { b64, mime } = await resolveAudioBase64(f)
  try {
    const r = await fetchCompat('/api/mimo/analyze', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audioBase64: b64, mimeType: mime }),
    })
    const d = await r.json().catch(() => ({} as any))
    const text = String(d?.text || '').trim()
    if (!r.ok || !text) throw new Error(String(d?.error || 'HTTP ' + r.status))
    return text
  } catch (mimoErr) {
    // 未配 MiMo / MiMo 失败 → 走服务端 STT（本地 whisper → 云端兜底）
    const bin = Uint8Array.from(atob(b64), ch => ch.charCodeAt(0))
    const fd = new FormData()
    fd.append('audio', new Blob([bin], { type: mime }), f.name || 'audio.mp3')
    const r2 = await fetchCompat('/api/speech-to-text', { method: 'POST', body: fd })
    const d2 = await r2.json().catch(() => ({} as any))
    const text2 = String(d2?.text || '').trim()
    if (!r2.ok || !text2) {
      const reason = String(d2?.error || (mimoErr instanceof Error ? mimoErr.message : String(mimoErr)))
      throw new Error(reason)
    }
    return text2
  }
}

export function useChat(sessionId: string | null, settings: Settings, onFirstMessageDone?: (userContent: string) => void, onAiTitle?: (sid: string, title: string) => void) {
  const [messages, setMessages] = useState<Message[]>([])
  // 始终持有当前 sessionId：异步回调里用它判断「我这条结果还属于当前会话吗」
  const sessionIdRef = useRef<string | null>(sessionId)
  sessionIdRef.current = sessionId
  const [streamingId, setStreamingId] = useState<StreamingId>(null)
  const streamingRef = useRef<StreamingId>(null)  // ref avoids stale closure in send
  streamingRef.current = streamingId
  // 修复（v14.9）：send 入口到 setStreamingId 之间隔着多个 await（音频识别可达数秒），
  // 期间二次发送不会被拦。inFlight 在入口同步置位、finally 清除。
  const inFlightRef = useRef(false)
  // 本次挂载里用户发过消息的会话 id（供 loadMessages 跳过过期覆盖）
  const ownSentForSessionRef = useRef<string | null>(null)
  // perf8：持最新 messages 供 send 内本地 append（避免闭包读旧数组）
  const messagesRef = useRef<Message[]>([])
  messagesRef.current = messages
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const titleDoneRef = useRef(false)
  const onFirstMessageDoneRef = useRef(onFirstMessageDone)
  onFirstMessageDoneRef.current = onFirstMessageDone
  const onAiTitleRef = useRef(onAiTitle)
  onAiTitleRef.current = onAiTitle
  // Track the last user message content for re-send after rollback
  const lastUserContentRef = useRef<string>('')
  const lastSkillIdsRef = useRef<string[] | undefined>(undefined)
  // 消息分支：重新生成时把旧回答暂存于此，流结束后归档进新消息的 variants
  const pendingVariantRef = useRef<string[] | null>(null)

  // ─── 目标模式：一个目标而非一串指令，独立评估器逐轮检查，未达标自动续跑（封顶 3 轮）───
  const [goal, setGoal] = useState<{ text: string; rounds: number; status: 'running' | 'done' | 'stopped'; lastCheck: string } | null>(null)
  const goalRef = useRef<{ text: string; rounds: number; active: boolean } | null>(null)
  const MAX_GOAL_ROUNDS = 3
  const stopGoal = useCallback(() => {
    if (goalRef.current) goalRef.current.active = false
    setGoal(g => (g ? { ...g, status: 'stopped' } : g))
  }, [])

  // ─── 任务清单（update_plan）：多步任务的实时进度，按会话隔离 ───
  const [plan, setPlanState] = useState<Plan | null>(null)
  const planSessionRef = useRef<string | null>(null)
  const setPlan = useCallback((p: Plan | null) => {
    setPlanState(p)
    if (p === null && sessionIdRef.current) clearPlan(`lyclaw_plan_${sessionIdRef.current}`)
  }, [])
  // 切会话时读取该会话自己的清单（不清掉别人的进度）
  useEffect(() => {
    planSessionRef.current = sessionId
    setPlanState(loadPlan(`lyclaw_plan_${sessionId || ''}`))
  }, [sessionId])
  const clearSessionPlan = useCallback(() => {
    if (sessionId) clearPlan(`lyclaw_plan_${sessionId}`)
    setPlanState(null)
  }, [sessionId])

  // ─── 计划模式：只读探索 → 出计划 → 批准后才允许执行 ───
  // 与权限档位（ask/edit/full）正交：计划模式是"先给我看方案"，权限档位是"你能不能动手"。
  // 状态机在 shared/planMode（纯函数、有测试），这里只做 UI 侧接线。
  const [pmState, pmDispatch] = useReducer(planModeReducer, PLAN_MODE_INITIAL)
  const planMode = pmState.active
  // 门禁只在"发起请求的那一刻"取值，用 ref 持有，避免流式中途切换档位影响已在跑的工具调用
  const planApprovedRef = useRef(false)
  planApprovedRef.current = pmState.approved
  const pendingPlanResume = pmState.resume
  /** 用户从计划卡片点"批准"（或带修改意见）：解除只读门禁并把意图送给模型 */
  const approvePlan = useCallback((feedback?: string) => pmDispatch({ type: 'approve', feedback }), [])
  const exitPlanMode = useCallback(() => pmDispatch({ type: 'exit' }), [])
  const enterPlanMode = useCallback(() => pmDispatch({ type: 'enter' }), [])

  // 评估器：独立轻量请求，判断目标是否已达成（不污染主对话上下文）。
  // 三态返回：ok=false 表示评估器本身不可用（模型未配置/请求失败/解析失败），
  // 此时绝不能续跑 —— 拿"评估失败"当"未完成"会空转烧额度。
  const evaluateGoal = useCallback(async (goalText: string, lastReply: string): Promise<{ done: boolean; note: string; ok: boolean }> => {
    // 配置优先，否则免费回落（与角色聊天同一套免 key 网关）
    const ep = settings.apiBaseUrl && settings.model
      ? { base: settings.apiBaseUrl, key: effectiveApiKey(settings.apiKey), model: settings.model }
      : { base: 'https://api.kilo.ai/api/gateway/v1', key: 'free', model: 'openrouter/free' }
    if (!ep.base) return { done: false, note: '未配置模型，无法评估', ok: false }
    try {
      const res = await fetchCompat('/api/llm-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Target-Base': ep.base, 'X-Api-Key': ep.key },
        body: JSON.stringify({
          model: ep.model,
          messages: [
            { role: 'system', content: '你是任务完成度评估器。给定「目标」和「最新回复」，判断目标是否已被实质性完成。只输出 JSON：{"done":true|false,"note":"一句话说明还缺什么或已完成什么"}。不要因为客套话判定完成；宁可保守判未完成。' },
            { role: 'user', content: `目标：${goalText}\n\n最新回复：${lastReply.slice(0, 3000)}` },
          ],
          max_tokens: 200, stream: false, temperature: 0,
        }),
      })
      if (!res.ok) return { done: false, note: '评估服务暂不可用', ok: false }
      const data = await res.json()
      const text = String(data?.choices?.[0]?.message?.content || '')
      const m = text.match(/\{[\s\S]*\}/)
      if (!m) return { done: false, note: '', ok: false }
      const parsed = JSON.parse(m[0])
      return { done: !!parsed.done, note: String(parsed.note || '').slice(0, 120), ok: true }
    } catch { return { done: false, note: '评估失败', ok: false } }
  }, [settings.apiBaseUrl, settings.apiKey, settings.model])

  // AI 自动生成对话标题（轻量请求，失败时静默保留截断标题；设置中可关闭）
  const generateAiTitle = useCallback(async (sid: string, userContent: string, assistantExcerpt: string) => {
    try {
      if (settings.autoTitle === false) return
      const res = await fetchCompat('/api/llm-proxy', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Target-Base': settings.apiBaseUrl,
          'X-Api-Key': effectiveApiKey(settings.apiKey),
        },
        body: JSON.stringify({
          model: settings.model,
          messages: [
            { role: 'system', content: '你是对话标题生成器。根据对话内容生成一个简洁准确的标题：不超过10个字，概括对话主题。直接输出标题本身，不要引号、句号或任何解释。' },
            { role: 'user', content: `用户：${userContent.slice(0, 300)}${assistantExcerpt ? `\n\n助手：${assistantExcerpt.slice(0, 200)}` : ''}` },
          ],
          max_tokens: 2000,
          stream: false,
        }),
      })
      if (!res.ok) return
      const data = await res.json()
      const msg = data.choices?.[0]?.message || {}
      // 推理模型（如 step 系列）思考会吃掉 max_tokens，content 可能为空 → 回退从 reasoning 提取
      let title = (msg.content || '').trim()
      const rc0 = extractReasoning(msg)
      if (!title && rc0) {
        const rc = rc0
        const m = rc.match(/[「『"']([^」』"']{2,20})[」』"']/) || rc.match(/(?:标题|题目|可以?[叫称])(?:是|为|用)[:：]?\s*([^\n，。,.]{2,20})/)
        if (m) title = m[1].trim()
        else {
          const ls = rc.split('\n').map((l) => l.replace(/^[#*>\-`\s]+/, '').trim()).filter(Boolean)
          title = (ls[ls.length - 1] || '').slice(0, 20).trim()
        }
      }
      title = sanitizeTitle(title)
      // 清洗后为空 = 模型给的并不是标题（客套话/元叙述/空串）。
      // 这时宁可回退到本地截断的首句，也不要把客套话显示在 tab 和侧栏上
      if (!title) title = fallbackTitle(userContent)
      if (title) onAiTitleRef.current?.(sid, title)
    } catch { /* 标题生成失败不影响主流程 */ }
  }, [settings.apiBaseUrl, settings.apiKey, settings.model, settings.autoTitle])

  const loadMessages = useCallback(async () => {
    if (!sessionId) return
    // 竞态防护：快速切换会话时，先发的慢响应回来后不能覆盖新会话的消息。
    // 捕获本次请求的 sessionId，写回前校验它仍是当前会话
    const reqId = sessionId
    const msgs = await listMessages(reqId)
    if (sessionIdRef.current !== reqId) return
    // v14.10.1：仅当「同一次挂载里本会话刚发过消息」时跳过覆盖——
    // 加载是异步的，用户可能在它返回前就发送（本地已 append userMsg/占位），
    // 此时服务端快照与本地状态不一致，覆盖会丢消息或重复。
    // 用 ownSentForSessionRef 精确限定，避免误伤「切换到老会话」的正常加载。
    if (ownSentForSessionRef.current === reqId) return
    setMessages(msgs)
  }, [sessionId])

  useEffect(() => {
    // 切换会话即重置「本会话已发送」标记：否则切走再切回时加载会被永久跳过
    ownSentForSessionRef.current = null
    loadMessages()
  }, [sessionId, loadMessages])

  // 跨设备接力（v18.9.0）：另一端生成结束时，本端拉取持久化结果替换本地视图
  // （跟随端没有本地流式状态，直接以服务端快照为准）
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail || {}
      if (d.sessionId && sessionIdRef.current && d.sessionId !== sessionIdRef.current) return
      loadMessages()
    }
    window.addEventListener('chat-live-end', h)
    return () => window.removeEventListener('chat-live-end', h)
  }, [loadMessages])

  // 切换会话即中止在途请求：否则旧会话的流式/调研结果会继续写进新会话的消息列表
  useEffect(() => {
    return () => { abortRef.current?.abort() }
  }, [sessionId])

  // ─── Agent 集群：分解 → 顺次执行（带工具）→ 主 Agent 汇报 ───
  const runAgentSwarm = useCallback(async (mid: string, task: string, apiMessages: any[], signal?: AbortSignal, team?: SwarmTeam): Promise<string> => {
    const workDir = settings.workDir || ''
    const targetBase = settings.provider === 'local' ? 'http://localhost:1234/v1' : settings.apiBaseUrl
    const targetKey = settings.provider === 'local' ? 'lm-studio' : (settings.apiKey || '')
    // OpenAI 格式工具定义（agent 可调用全部内置工具）
    const toolDefs = BUILTIN_TOOLS.map((t: any) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }))

    const patchSwarm = (swarm: any) => setMessages(prev => prev.map(m => m.id === mid ? { ...m, swarm } : m))
    // swarm 状态对象：提升到函数顶层作用域，runAgent 内部才能引用（此前 const 声明在 try 块内导致 "swarm is not defined"）
    let swarm: any = { phase: '正在组建集群…', agents: [] }

    // 单个 agent：带工具循环（最多 5 轮），知道工作区
    const runAgent = async (ag: any, priorOutputs: string, task: string): Promise<string> => {
      let calledAnyTool = false
      const roster = (swarm.plan || swarm.agents || []).map((p: any) => p.name + (p.role ? `(${p.role})` : '')).join('、')
      const msgs: any[] = [
        {
          role: 'system',
          content: (ag.systemPrompt ? ag.systemPrompt + '\n\n' : '') + `你是集群中的 agent「${ag.name}」，职责：${ag.role}。全程使用中文。
当前工作区目录：${workDir || '未指定（请使用绝对路径）'}。注意：write_file 的 path 参数只放文件路径本身，不要把本提示文字当作路径。
${priorOutputs ? `前面 agent 已完成的工作（可基于它们继续）：${priorOutputs.slice(0, 3000)}` : '你是第一个执行的 agent。'}
你有完整的工具可用：read_file / write_file / edit_file / shell / list_dir / search_files 等。
【分工边界】你只负责上面分配给你的子任务，不要替其他 agent 完成他们的工作。如果该部分已被前面 agent 完成，你只需要检查/验证并报告，不要重复执行。
【硬性要求】你必须实际调用至少一次工具（write_file / edit_file / shell 等）来完成任务：真实创建/修改文件、执行命令。只输出思考或文字总结而不调用工具，视为任务未完成，会被判定为失败。
【接力】你可以在输出中用 @同事名 把下一步点名交给班表里的其他成员。当前班表：${roster || '仅你一人'}。点名格式示例：@开发 请实现登录接口。被点名的成员会接着你的产出继续。`,
        },
        ...apiMessages.slice(-4).filter((m: any) => m.role === 'user' || m.role === 'assistant').map((m: any) => ({ role: m.role, content: typeof m.content === 'string' ? m.content.slice(0, 400) : '' })),
        { role: 'user', content: `总任务：${task.slice(0, 800)}。你的子任务：${ag.task}。完成后输出执行结果总结（供下一个 agent 和主 Agent 参考），不要思考过程。` },
      ]
      // 工具循环
      for (let round = 0; round < 5; round++) {
        if (signal?.aborted) throw new Error('已停止')
        const res = await fetchCompat('/api/llm-proxy', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Target-Base': targetBase,
            'X-Api-Key': targetKey,
            ...(workDir ? { 'X-Work-Dir': encodeURIComponent(workDir) } : {}),
          },
          body: JSON.stringify({
            model: settings.model,
            messages: msgs,
            tools: toolDefs,
            tool_choice: 'auto',
            stream: false,
          }),
          signal,
        })
        if (!res.ok) throw new Error(`LLM ${res.status}`)
        const data = await res.json()
        const msg = data.choices?.[0]?.message
        if (!msg) throw new Error('空响应')
        // 记录思考过程（展示用，不回传模型；本地 UI 即时更新，DB 按 agent 落库）
        const rcSwarm = extractReasoning(msg)
        if (rcSwarm) {
          ag.messages = [...(ag.messages || []), { role: 'thinking', content: rcSwarm }].slice(-10)
          patchSwarm(swarm)
        }
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          calledAnyTool = true
          msgs.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls })
          for (const tc of msg.tool_calls) {
            let args: any = {}
            try { args = JSON.parse(tc.function?.arguments || '{}') } catch {}
            // 敏感操作拦截（设置可关闭）：删除文件 / 高危命令不允许集群自主执行
            const blocked = settings.sensitiveBlock !== false ? checkSensitiveTool(tc.function?.name, args) : null
            let content: string
            if (blocked) {
              content = `【安全拦截】该操作（${blocked.label}）在集群模式下被拦截，请改用非破坏性方案。`
            } else {
              const r = await executeTool({ name: tc.function?.name, args }, workDir || undefined)
              content = (r.success ? r.output : `错误: ${r.error}`).slice(0, 3000)
            }
            msgs.push({ role: 'tool', tool_call_id: tc.id, content })
            ag.messages = [...(ag.messages || []), { role: 'tool', tool_call_id: tc.id, content }].slice(-10)
          }
          ag.messages = [...(ag.messages || []), { role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls }].slice(-10)
          patchSwarm(swarm)
          continue
        }
        // 还没有实际调用过任何工具 → 推一把，让它真正动手，而不是只输出文字宣称完成
        if (!calledAnyTool && round < 3) {
          msgs.push({
            role: 'user',
            content: '你还没有调用任何工具！任务要求实际执行：请立即选择最合适的工具（write_file / edit_file / shell / list_dir / read_file / search_files 等）调用一次，完成真实操作，而不是只输出文字。现在调用工具。',
          })
          ag.messages = [...(ag.messages || []), { role: 'assistant', content: msg.content || '' }].slice(-10)
          patchSwarm(swarm)
          continue
        }
        const text = (msg.content || '').trim() || '（无输出）'
        const noToolNote = calledAnyTool ? '' : '\n\n（注意：本 agent 全程未实际调用工具，输出仅为文字）'
        ag.messages = [...(ag.messages || []), { role: 'assistant', content: msg.content || '' }].slice(-10)
        patchSwarm(swarm)
        return text + noToolNote
      }
      return calledAnyTool ? '（达到工具调用轮次上限，输出当前进度）' : '（多次尝试后仍未调用工具，未能实际执行）'
    }

    try {
      // 阶段 1：任务分解（顺次流水线，前一个的产出供后一个使用）
      patchSwarm({ phase: '正在组建集群…', agents: [] })
      let plan: any[] = []
      // 指定了团队模板 → 直接用预设阵容（跳过 LLM 分解，分工稳定可靠）
      if (team === 'employees') {
        // 自定义员工团队：按花名册顺序开班，动态 @ 接力
        const empList = loadEmployees()
        plan = empList.map((e: Employee) => ({ name: e.name, role: e.role, task: `按你的职责参与「${task.slice(0, 60)}」，判断是否该你出力；若轮不到你就在输出中简短说明并 @ 下一位。`, systemPrompt: e.prompt, employeeId: e.id }))
      } else if (team && team !== 'auto' && SWARM_TEAMS[team]) {
        const topic = (task as string).slice(0, 60)
        plan = SWARM_TEAMS[team].agents.map((a: any) => ({ name: a.name, role: a.role, task: a.task(topic) }))
      } else {
      let raw = ''
      try {
        const res = await fetchCompat('/api/llm-proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Target-Base': targetBase, 'X-Api-Key': targetKey },
          body: JSON.stringify({
            model: settings.model,
            messages: [
              { role: 'system', content: '你是任务调度器。用户任务将由多个 agent 按顺序组成的流水线完成（前一个 agent 的产出作为后一个的输入），每个 agent 都能调用工具读写文件和执行命令。把任务拆解为 3-5 个按执行顺序衔接的子任务，第一个通常是调研/规划，中间是实际执行，最后是检查/整合。只输出 JSON 数组本身，禁止输出思考过程、解释或 markdown 代码块。格式：[{"name":"agent名(2-4个字)","role":"职责(10字内)","task":"子任务描述(40字内)"}]' },
              { role: 'user', content: task.slice(0, 1500) },
            ],
            max_tokens: 700,
            stream: false,
          }),
          signal,
        })
        if (!res.ok) throw new Error(String(res.status))
        const data = await res.json()
        raw = (data.choices?.[0]?.message?.content || '').trim()
      } catch { raw = '' }
      const s = raw.indexOf('['); const e = raw.lastIndexOf(']')
      try { plan = JSON.parse(raw.slice(s, e + 1)) } catch { plan = [] }
      // 分解失败或不足 2 个时，使用标准流水线兜底（保证真实分工）
      if (!Array.isArray(plan) || plan.length < 2) {
        const topic = task.slice(0, 60)
        plan = [
          { name: '研究员', role: '调研与规划', task: `调研与「${topic}」相关的背景、关键要点，在工作区创建 notes.md 记录研究结论和执行计划` },
          { name: '实现者', role: '实际执行', task: `基于研究员的结论，实际完成任务「${topic}」的核心工作（创建/修改文件或执行命令），产物保存到工作区` },
          { name: '审校员', role: '检查与整合', task: `检查工作区内已产出的文件与内容质量，修正问题并输出最终整合结论` },
        ]
      }
      plan = plan.slice(0, 5)
      }

      const planById = plan.map((p: any, i: number) => ({ ...p, name: p.name || `agent${i + 1}` }))
      swarm = {
        phase: team === 'employees' ? '员工集群 · 顺次执行中（可 @ 接管任务）' : 'agents 顺次执行中',
        plan: planById,
        agents: planById.map((p: any, i: number) => ({ name: p.name, role: p.role || '', task: p.task || '', status: i === 0 ? 'running' : 'pending', output: '', messages: [], systemPrompt: p.systemPrompt, employeeId: p.employeeId })),
      }
      patchSwarm(swarm)
      updateMessageSwarm(mid, sessionId || '', swarm).catch(() => {})

      // 阶段 2：顺次执行（前一个的产出作为后一个的输入上下文）
      const priorOutputs: string[] = []
      const queue: any[] = [...swarm.agents]
      const finished = new Set<string>()
      for (let qi = 0; qi < queue.length; qi++) {
        const ag = queue[qi]
        if (signal?.aborted) break
        if (finished.has(ag.name)) continue
        finished.add(ag.name)
        ag.status = 'running'
        patchSwarm(swarm)
        try {
          const prior = priorOutputs.length > 0 ? priorOutputs.join('\n\n') : ''
          const out = await runAgent(ag, prior, task)
          // @ 接力：输出中点名了尚未出场的成员 → 把他排到下一位
          try {
            const mentions = [...String(out || '').matchAll(/@([\u4e00-\u9fa5A-Za-z\w]{1,8})/g)].map(m => m[1])
            for (const m of mentions) {
              const target = swarm.agents.find((a: any) => a.name === m && !finished.has(a.name))
              if (target) {
                const ti = queue.findIndex((x: any) => x.name === m)
                if (ti >= 0) queue.splice(ti, 1)
                queue.splice(qi + 1, 0, target)
              }
            }
          } catch { /* 解析失败不影响主流程 */ }
          // 反应时间：让"执行中"状态有可见时长，避免瞬间跳变
          await new Promise((r) => setTimeout(r, 700))
          ag.status = 'done'
          ag.output = out || '（完成，无文字总结）'
          priorOutputs.push(`【${ag.name}】${out || '（完成）'}`)
        } catch (e: any) {
          if (signal?.aborted) {
            ag.status = 'pending'
            ag.output = ag.output || '（已停止）'
            break
          }
          // 有实际产出（工具已成功执行/已有回复）→ 记成功但标注中断；纯失败才标红
          if (ag.messages && ag.messages.length > 0) {
            await new Promise((r) => setTimeout(r, 700))
            ag.status = 'done'
            const partial = ag.output || '（已产出部分结果）'
            ag.output = `${partial}\n\n（注意：后续步骤中断：${e.message}）`
            priorOutputs.push(`【${ag.name}】${partial}`)
          } else {
            ag.status = 'error'
            ag.output = `失败: ${e.message}`
            priorOutputs.push(`【${ag.name}】(失败) ${e.message}`)
          }
        }
        patchSwarm(swarm)
        updateMessageSwarm(mid, sessionId || '', swarm).catch(() => {})
      }
      if (signal?.aborted) {
        swarm.phase = '已停止'
        patchSwarm(swarm)
        updateMessageSwarm(mid, sessionId || '', swarm).catch(() => {})
        return swarm.agents.map((ag: any) => `【${ag.name}】${ag.output || '（未执行）'}`).join('\n\n')
      }

      // 阶段 3：主 Agent 汇报成果
      swarm.phase = '主 Agent 汇报中…'
      patchSwarm(swarm)
      const merged = swarm.agents.map((ag: any) => `【${ag.name}（${ag.role}）】${ag.status === 'error' ? '(失败) ' : ''}${ag.output}`).join('\n\n')
      let final = ''
      try {
        const res = await fetchCompat('/api/llm-proxy', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Target-Base': targetBase,
            'X-Api-Key': targetKey,
            ...(workDir ? { 'X-Work-Dir': encodeURIComponent(workDir) } : {}),
          },
          body: JSON.stringify({
            model: settings.model,
            messages: [
              { role: 'system', content: `你是主 Agent（集群协调者），负责向用户汇报集群工作成果。全程使用中文。各 agent 按流水线顺次完成了任务，工作区目录：${workDir || '系统默认'}。请合并所有 agent 的产出，输出一份连贯、直接、可执行的最终汇报：说明完成了什么、产出了哪些文件（如有，列出路径）、关键结论与后续建议。直接输出汇报本身，不要思考过程。` },
              { role: 'user', content: `总任务：${task.slice(0, 800)}\n\n${merged}` },
            ],
            stream: false,
          }),
          signal,
        })
        if (res.ok) {
          const data = await res.json()
          final = (data.choices?.[0]?.message?.content || '').trim()
        }
      } catch { /* 汇总失败用原始合并 */ }
      if (!final) final = merged
      swarm.phase = 'done'
      pushNotice({ type: 'swarm', title: '集群任务完成', body: (task || '').slice(0, 60) })
      patchSwarm(swarm)
      updateMessageSwarm(mid, sessionId || '', swarm).catch(() => {})
      return final
    } catch (e: any) {
      return `集群执行失败: ${e.message}`
    }
  }, [settings, sessionId])

  /**
   * 加载 Skill 的工具定义并缓存
   */
  const loadSkillTools = useCallback(async (skillName: string): Promise<ToolDef[]> => {
    if (loadedSkills.has(skillName)) return loadedSkills.get(skillName)!
    
    try {
      const result = await executeTool({ name: 'load_skill', args: { name: skillName } })
      if (!result.success || !result.output) return []
      
      const data = JSON.parse(result.output)
      const tools: ToolDef[] = (data.tools || []).map((t: any) => ({
        name: t.name,
        description: `[${skillName}] ${t.description}`,
        parameters: t.parameters,
      }))
      
      if (tools.length > 0) loadedSkills.set(skillName, tools)
      return tools
    } catch {
      return []
    }
  }, [])

  // 消息分支：把重新生成前的旧回答归档为新消息的 variants（一次性）
  const flushPendingVariants = useCallback(async (assistantMsgId: string) => {
    const pv = pendingVariantRef.current
    if (!pv || pv.length === 0) return null
    pendingVariantRef.current = null
    try { await updateMessageVariants(assistantMsgId, sessionId!, pv) } catch { /* 分支归档失败不影响主流程 */ }
    return pv
  }, [sessionId])

  const send = useCallback(async (content: string, selectedSkillIds?: string[], attachedFiles?: AttachedFile[], sendOpts?: { accessLevel?: string; thinking?: string; swarm?: boolean; team?: any; chatMode?: 'general' | 'coding'; kb?: boolean; goal?: string; goalContinue?: boolean }) => {
    if (!sessionId || streamingRef.current !== null || inFlightRef.current) return
    inFlightRef.current = true
    ownSentForSessionRef.current = sessionId
    setError(null)

    // Store for potential rollback
    lastUserContentRef.current = content
    lastSkillIdsRef.current = selectedSkillIds

    // 目标模式：首次带 goal 发送时初始化目标状态（续跑轮次 goalContinue=true 不重复初始化）
    if (sendOpts?.goal && !sendOpts.goalContinue) {
      goalRef.current = { text: sendOpts.goal, rounds: 1, active: true }
      setGoal({ text: sendOpts.goal, rounds: 1, status: 'running', lastCheck: '' })
    } else if (!sendOpts?.goalContinue) {
      // 普通发送：结束任何进行中的目标，避免残留
      goalRef.current = null
      setGoal(null)
    }

    // 计划批准后的续跑：把"已批准，开始执行"补发一次，模型据此解除只读约束
    if (pendingPlanResume) {
      pmDispatch({ type: 'consumeResume' })
      content = `${content}\n\n${pendingPlanResume}`
    }

    // 构建附加文件上下文
    let userContent = content
    // 音频附件（v14.7）：先经 MiMo 识别（语音→文字 / 音乐→曲风描述），识别结果随消息交给主模型；
    // 本条带过音频时回复完成后自动语音播报（MiMo TTS 优先，见 onDone）
    let hadAudio = false
    let audioBlocks = ''
    if (attachedFiles && attachedFiles.length > 0) {
      const auds = attachedFiles.filter(isAudioAttached).slice(0, 2)
      for (const f of auds) {
        hadAudio = true
        try {
          const text = await analyzeAttachedAudio(f)
          audioBlocks += `\n\n--- 音频附件《${f.name}》识别结果 ---\n${text}`
        } catch (e) {
          audioBlocks += `\n\n--- 音频附件《${f.name}》识别失败 ---\n（${String((e as Error)?.message || e)}。请直接用文字告诉用户音频未能识别。）`
        }
      }
    }
    if (attachedFiles && attachedFiles.length > 0) {
      // 有磁盘路径的给 file:// 链接；图片附件（v15.2.0）先落盘到画廊再记 ![](/api/gallery/file/...)
      // ——之前 dataUrl 图只在消息里列名字，重启后气泡变文字、会话画廊聚合不到用户自己的图
      const lines: string[] = []
      for (const f of attachedFiles) {
        if (isAudioAttached(f)) { lines.push(`- ${f.name}（音频，MiMo 识别结果见下方）`); continue }
        const isImg = /\.(png|jpe?g|gif|webp)$/i.test(f.name) || (f.dataUrl && f.dataUrl.startsWith('data:image/'))
        if (isImg) {
          try {
            const payload: { session_id: string; name: string; dataUrl?: string; path?: string } = { session_id: sessionId, name: f.name }
            if (f.dataUrl && f.dataUrl.startsWith('data:image/')) payload.dataUrl = f.dataUrl
            else if (f.file) {
              const dataUrl = await new Promise<string>((resolve, reject) => {
                const fr = new FileReader()
                fr.onload = () => resolve(String(fr.result || ''))
                fr.onerror = reject
                fr.readAsDataURL(f.file!)
              })
              if (!dataUrl.startsWith('data:image/')) throw new Error('not image')
              payload.dataUrl = dataUrl
              f.dataUrl = dataUrl // 复用：后面 imageParts ① 直接命中，不再重复读文件
            } else if (f.path) payload.path = f.path
            else { lines.push(`- ${f.name}`); continue }
            const r = await fetchCompat('/api/gallery/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
            const d = r.ok ? await r.json().catch(() => null) : null
            if (d?.url) { lines.push(`- ![${f.name}](${d.url})`); continue }
            throw new Error('save failed')
          } catch { lines.push(`- ${f.name}（图片，已随消息发送）`) }
        }
        else if (f.dataUrl) lines.push(`- ${f.name}（图片，已随消息发送）`)
        else if (f.path) lines.push(`- [${f.name}](file://${f.path})`)
        else lines.push(`- ${f.name}`)
      }
      userContent = `${content}\n\n--- 附加文件 ---\n${lines.join('\n')}${audioBlocks}`
    }

    // 保存用户消息
    const userMsg = await createMessage({ session_id: sessionId, role: 'user', content: userContent })
    // 深度调研不在这里：v11.1 起它有自己的工作台（panels/ResearchPanel），
    // 聊天内联跑只能把进度覆写进一条消息，来源与历史都没地方呈现

    // 目标模式：把这条用户消息标记为「Goal」，气泡左上角显示标签（侧车存储，不动消息表）
    if (sendOpts?.goal && !sendOpts.goalContinue) {
      try {
        const map = JSON.parse(localStorage.getItem('lyclaw_msg_goal') || '{}')
        map[userMsg.id] = sendOpts.goal
        const keys = Object.keys(map)
        if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete map[k]
        localStorage.setItem('lyclaw_msg_goal', JSON.stringify(map))
      } catch { /* ignore */ }
    }
    // perf8（v14.9）：本地 append 替代整段 listMessages re-fetch——
    // re-fetch 换掉全部历史对象引用，击穿所有气泡 memo；userMsg 本地就有
    // v14.10.1 关键修复：apiMessages 必须基于 appended（含刚创建的 userMsg），
    // 不能用 messagesRef.current——新建会话首条消息时 ref 还停在渲染期的空数组，
    // 过滤掉 system 后 messages 为空 → 上游报 "Invalid prompt: messages must not be empty"
    // （再发一条就好了，因为那时 ref 已同步）。
    const appended = [...messagesRef.current, userMsg]
    const updated = appended
    if (sessionIdRef.current === sessionId) setMessages(appended)
    // 自动标题：仅首条消息时立即生成（避免后续消息不断改写标题）
    if (!titleDoneRef.current) {
      titleDoneRef.current = true
      generateAiTitle(sessionId, content, '')
    }

    // 创建助手占位消息
    const assistantMsg = await createMessage({ 
      session_id: sessionId, 
      role: 'assistant', 
      content: '',
      tool_calls: [],
    })

    setStreamingId(assistantMsg.id)
    setMessages([...appended, assistantMsg])

    // 「思考了 N 秒」：记录请求发出时刻，首个流式增量到达时落盘耗时（侧车存储，不动消息表）
    const reqStartAt = Date.now()
    let thinkMsSaved = false
    const saveThinkMs = () => {
      if (thinkMsSaved) return
      thinkMsSaved = true
      try {
        const map = JSON.parse(localStorage.getItem('lyclaw_msg_think_ms') || '{}')
        map[assistantMsg.id] = Date.now() - reqStartAt
        // 只保留最近 300 条，防止无限增长
        const keys = Object.keys(map)
        if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete map[k]
        localStorage.setItem('lyclaw_msg_think_ms', JSON.stringify(map))
      } catch { /* ignore */ }
    }

    // 构建 API 消息历史 —— 系统提示词按模式彻底分家（人格/规则均不同，见 shared/chatModes）
    const chatMode = sendOpts?.chatMode === 'coding' ? 'coding' : 'general'
    const workDir = settings.workDir || ''
    // AGENTS.md 项目指令：send 前刷新缓存（跨工具标准，CLAUDE.md 回退）
    try { await refreshAgentsMd(workDir) } catch {}
    const agentsBlock = getAgentsMd(workDir) ? `\n\n【项目指令 AGENTS.md — 来自工作目录根，优先遵守】\n${getAgentsMd(workDir)}` : ''
    const systemPrompt = chatMode === 'coding'
      // 编程形态：工程 Agent 人格（动手改文件为先）+ 运行环境一行
      ? buildCodingPersona(workDir) + `\n\n【运行环境】${runtimeEnvLine()}` + agentsBlock
      // 办公形态：通用桌面助手人格 + 办公聚焦段（文档产出为先，代码操作克制）
      : buildChatSystemPrompt(settings) + '\n\n' + OFFICE_MODE_SUFFIX + agentsBlock

    // 本条消息的权限等级 / 思考程度（随时切换，仅影响当前请求）
    const accessText: Record<string, string> = {
      ask: '【本次权限：需要我确认】执行任何写文件、删文件、移动文件或终端命令前，必须先用一句话说明将要做什么并等待用户明确确认；未经确认不得执行任何有副作用的操作。',
      edit: '【本次权限：可以编辑】可自由读取、创建、修改文件并执行常规命令；但删除文件等不可逆操作前需征得用户确认。',
      full: '【本次权限：完全访问】无需逐步确认，直接自主完成任务。',
    }
    const thinkText: Record<string, string> = {
      none: '【思考程度：关闭】直接作答，不要长篇推理，回答尽量简短。',
      low: '【思考程度：低】简短思考后作答。',
      medium: '【思考程度：中】适度思考后作答。',
      high: '【思考程度：高】深入思考、考虑多种方案后作答。',
      max: '【思考程度：最大】进行最深入、最全面的思考，穷举关键细节后再作答。',
    }
    const perMsg = [accessText[sendOpts?.accessLevel || ''], thinkText[sendOpts?.thinking || '']].filter(Boolean).join('\n')
    // 计划模式约束进系统提示词（行为引导）；硬拦截在 beforeTool，不靠模型自律
    const planBlock = planMode && !planApprovedRef.current ? `\n\n${PLAN_MODE_PROMPT}` : ''
    let finalSystemPrompt = (perMsg ? `${systemPrompt}\n\n${perMsg}` : systemPrompt) + planBlock
    // ─── 知识库引用（RAG）：仅当本条开启「知识库」开关时检索注入 ───
    if (sendOpts?.kb) try {
      const kbRes = await fetchCompat('/api/kb/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: content.slice(0, 500), topK: 4 }),
      })
      if (kbRes.ok) {
        const kd = await kbRes.json()
        const hits = (kd?.hits || []).filter((h: any) => h.score > 0.35)
        if (hits.length > 0) {
          const srcLabel = (h: any) => String(h.path).startsWith('entry:') ? String(h.chunk || '').split('\n')[0].slice(0, 24) : baseName(h.path)
          const refs = hits.map((h: any, i: number) => `[${i + 1}] 《${srcLabel(h)}》\n${String(h.chunk).slice(0, 600)}`).join('\n---\n')
          finalSystemPrompt += `\n\n【知识库参考 — 来自用户的知识库，回答时优先依据】\n${refs}`
        }
      }
    } catch { /* 知识库不可用则跳过 */ }
    let apiMessages: any[] = [
      { role: 'system', content: finalSystemPrompt },
      ...updated.filter(m => m.role !== 'system').map(m => {
        const base: any = { role: m.role }
        if (m.content) base.content = m.content
        if (m.tool_calls && m.tool_calls.length > 0) {
          base.tool_calls = m.tool_calls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          }))
        }
        if (m.tool_call_id) base.tool_call_id = m.tool_call_id
        return base
      })
    ];

    // ─── 多模态：提供商开启时，把附件图片转为 base64 内容块（最多 4 张） ───
    if ((settings as any).multimodal && attachedFiles && attachedFiles.length > 0) {
      try {
        const imgs = attachedFiles.filter(f => /\.(png|jpe?g|gif|webp)$/i.test(f.name)).slice(0, 4)
        if (imgs.length > 0) {
          const imageParts: { type: string; image_url: { url: string } }[] = []
          for (const f of imgs) {
            // ① 直接携带的 dataUrl（截图提问）
            if (f.dataUrl) { imageParts.push({ type: 'image_url', image_url: { url: f.dataUrl } }); continue }
            // ② 原生 File（网页文件选择器）：前端转 base64
            if (f.file) {
              try {
                const dataUrl = await new Promise<string>((resolve, reject) => {
                  const fr = new FileReader()
                  fr.onload = () => resolve(String(fr.result || ''))
                  fr.onerror = reject
                  fr.readAsDataURL(f.file!)
                })
                if (dataUrl.startsWith('data:image/')) { imageParts.push({ type: 'image_url', image_url: { url: dataUrl } }); continue }
              } catch { /* 失败走路径读取 */ }
            }
            // ③ 磁盘路径 → 后端读 base64
            if (f.path) {
              const r = await fetchCompat(`/api/file-base64?path=${encodeURIComponent(f.path)}`)
              if (r.ok) {
                const d = await r.json()
                if (d?.data) imageParts.push({ type: 'image_url', image_url: { url: `data:${d.mime};base64,${d.data}` } })
              }
            }
          }
          if (imageParts.length > 0) {
            const lastUser = [...apiMessages].reverse().find(m => m.role === 'user')
            if (lastUser) {
              lastUser.content = [{ type: 'text', text: String(lastUser.content || '') }, ...imageParts]
            }
          }
        }
      } catch { /* 图片加载失败则按纯文本发送 */ }
    }

    // ─── 上下文自动压缩：超过阈值时把较早历史折叠成 AI 摘要 ───
    // 策略（保留区按 token 反推、摘要长度封顶、失败不丢历史）见 engine/contextCompress
    {
      const plan = planCompression(apiMessages as ApiMsgLike[], estimateTokens, {
        pct: Number((settings as any).autoCompactPct) || 70,
        ctxWindow: Number(settings.contextWindow) || 0,
      })
      if (plan.shouldCompress && plan.oldChunk.length > 0) {
        let summary = await loadCtxSummary(sessionId)
        try {
          const res = await fetchCompat('/api/llm-proxy', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Target-Base': settings.apiBaseUrl, 'X-Api-Key': effectiveApiKey(settings.apiKey) },
            body: JSON.stringify({
              model: settings.model,
              messages: [
                { role: 'system', content: '你是对话压缩器。把提供的历史对话压缩成一份要点式摘要（400字以内），保留：用户的核心需求与偏好、已完成的操作与结果、重要文件路径/命令/数据、未完成的事项。直接输出摘要本身。' },
                { role: 'user', content: plan.oldChunk.map(m => `${m.role === 'user' ? '用户' : m.role === 'assistant' ? '助手' : '工具'}: ${typeof m.content === 'string' ? m.content.slice(0, 500) : JSON.stringify(m).slice(0, 400)}`).join('\n') },
              ],
              max_tokens: 3000,
              stream: false,
            }),
          })
          if (res.ok) {
            const data = await res.json()
            const cm = data.choices?.[0]?.message || {}
            const extra = ((cm.content || '') || String(cm.reasoning_content || '').split('\n').slice(-1)[0] || '').trim()
            if (extra) {
              // mergeSummary 对总长度封顶：否则长对话里摘要自身会膨胀成新的超长上下文
              summary = mergeSummary(summary, extra)
              ctxSummaries.set(sessionId, summary)
              fetchCompat('/api/ctx-summary', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: sessionId, value: summary }) }).catch(() => {})
            }
          }
        } catch { /* 压缩失败则照常发送原消息，绝不因为摘要生成失败丢掉历史 */ }

        const compressed = buildCompressedMessages(finalSystemPrompt, summary, plan.recent as ApiMsgLike[], plan.oldChunk.length)
        if (compressed) apiMessages = compressed as typeof apiMessages
      }
    }

    // 收集 Skill 工具：如果指定了 selectedSkillIds，只加载选中的；否则加载全部已缓存
    const extraTools: ToolDef[] = []
    if (selectedSkillIds && selectedSkillIds.length > 0) {
      // 仅加载用户选中的 Skill 工具
      for (const skillName of selectedSkillIds) {
        const tools = await loadSkillTools(skillName)
        extraTools.push(...tools)
      }
    } else {
      // 未选择时加载全部已缓存 Skill 工具
      for (const [, tools] of loadedSkills) {
        extraTools.push(...tools)
      }
    }

    // ─── MCP 外部工具（v5.0，学自 Zode 的可插拔工具生态）───
    try {
      const mcpRes = await fetchCompat('/api/mcp/tools')
      if (mcpRes.ok) {
        const mcpData = await mcpRes.json()
        for (const t of (mcpData.tools || [])) {
          extraTools.push({ name: t.name, description: t.description, parameters: t.parameters })
        }
      }
    } catch { /* MCP 不可用时静默跳过 */ }

    // ─── Agent 集群模式：拆解→顺次→主 Agent 汇报，不走单模型流式 ───
    if (sendOpts?.swarm) {
      const swarmCtrl = new AbortController()
      abortRef.current = swarmCtrl
      setStreamingId(assistantMsg.id) // 锁定输入：集群运行期间禁止再发消息，避免多集群互相干扰
      const final = await runAgentSwarm(assistantMsg.id, userContent, apiMessages, swarmCtrl.signal, sendOpts?.team)
      await updateMessageContent(assistantMsg.id, sessionId, final)
      await flushPendingVariants(assistantMsg.id)
      addUsage(settings.model, estimateTokens(userContent) * 3, estimateTokens(final))
      // 明细（用量面板的成本趋势用）：聚合表只知道"天+模型"，
      // 没有逐条时间戳就算不出趋势与单次成本
      appendUsageRecord({
        ts: Date.now(), model: settings.model, provider: settings.apiBaseUrl,
        promptTokens: estimateTokens(userContent) * 3, completionTokens: estimateTokens(final),
        ok: true,
      })
      setStreamingId(null)
      // perf9（v14.9）：本地 patch 替代 re-fetch（集群分支：结果在 final 里）
      patchAssistantFinal(setMessages, sessionId, assistantMsg.id, { content: final })
      abortRef.current = null
      return
    }


    let fullContent = ''
    let fullThinking = ''
    const allToolCalls: ToolCall[] = []
    // 时序交错:记录每个工具调用开始时正文已流出的长度(preLen),
    // 渲染层据此把「话→工具→话」按真实顺序排布
    const toolPreLen: Record<string, number> = {}
    // 同理记录思考累积长度(thinkLen):把一整条 thinking 按工具边界切成
    // 「思考→执行→思考」多块，而不是全堆在最上方
    const toolThinkLen: Record<string, number> = {}

    // ─── 流式渲染节流：chunk 先入缓冲批量刷新，避免每 token 全列表重渲染 ───
    // 迅驰引擎开启时用 16ms（一帧）让首字更快；仍是合批，非逐 token setState。
    // 未开时保持 50ms 的实验基准（v18.9.15 验证过 0 个 >50ms 阻塞）。
    const turboFlushMs = isTurboOn() ? 16 : 50
    let flushTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleFlush = () => {
      if (flushTimer) return
      if (isTurboOn()) markTurboActive()   // 流式期间暂关实时模糊（保观感、提流畅）
      flushTimer = setTimeout(() => {
        flushTimer = null
        // 流畅度 v19.1.4：流式消息永远是数组最后一条——此前每 flush 对全量
        // 消息跑 .map（100 条 × 16ms = 6000 次对象判断/秒）。直接定位末尾，
        // 复用前缀引用（也让 MessageBubble 的 memo 只失效最后一条）；
        // 末尾不是目标时（并发追加）才回退到 indexOf 精确定位。
        setMessages(prev => {
          const i = prev.length && prev[prev.length - 1].id === assistantMsg.id
            ? prev.length - 1
            : prev.findIndex(m => m.id === assistantMsg.id)
          if (i < 0) return prev
          const next = prev.slice()
          next[i] = { ...prev[i], content: fullContent, thinking: fullThinking || (prev[i] as any).thinking }
          return next
        })
      }, turboFlushMs)
    }

    const callbacks: StreamCallbacks = {
      onChunk: (delta) => {
        saveThinkMs()
        fullContent += delta
        scheduleFlush()
      },

      onThinking: (delta) => {
        saveThinkMs()
        fullThinking += delta
        scheduleFlush()
      },

      onToolStart: (toolCall) => {
        saveThinkMs()
        toolPreLen[toolCall.id] = fullContent.length
        toolThinkLen[toolCall.id] = fullThinking.length
        // preLen/thinkLen 必须在流式卡片上就带上（v14.2.2 修复）：
        // 此前只在 onToolEnd 的 allToolCalls 里带，流式期间 hasThink=false，
        // 时间线不切分 → 第二轮思考全部粘进顶部思考卡，看起来「没有填入新的思考」
        const marks = { preLen: toolPreLen[toolCall.id] ?? 0, thinkLen: toolThinkLen[toolCall.id] ?? 0 }
        setMessages(prev => prev.map(m => {
          if (m.id !== assistantMsg.id) return m
          const list = m.tool_calls || []
          const i = list.findIndex(x => x.id === toolCall.id)
          // 流式 pending 卡已占位 → 就地转 running；否则新增
          if (i >= 0) {
            const next = [...list]
            next[i] = { ...next[i], ...toolCall, status: 'running' as const, ...marks }
            return { ...m, tool_calls: next }
          }
          return { ...m, tool_calls: [...list, { ...toolCall, status: 'running' as const, ...marks }] }
        }))
        
        // 如果 AI 调用了 load_skill，动态加载该 skill 的工具
        if (toolCall.name === 'load_skill') {
          try {
            const args = JSON.parse(toolCall.arguments || '{}')
            loadSkillTools(args.name).then(tools => {
              if (tools.length > 0) {
                console.log(`[Skill] 已加载 ${args.name}: ${tools.length} 个工具`)
              }
            })
          } catch {}
        }
      },

      onToolEnd: (toolCall) => {
        allToolCalls.push({ ...toolCall, preLen: toolPreLen[toolCall.id] ?? 0, thinkLen: toolThinkLen[toolCall.id] ?? 0 })
        setMessages(prev => prev.map(m =>
          m.id === assistantMsg.id
            ? {
                ...m,
                tool_calls: (m.tool_calls || []).map(t =>
                  t.id === toolCall.id ? toolCall : t
                ),
              }
            : m
        ))
      },

      onDone: async (_full, _toolCalls) => {
        // 流真正结束：清掉"工具参数写入中"等瞬时状态条
        window.dispatchEvent(new CustomEvent('chat-stream-done', { detail: { sessionId } }))
        // 发送成功清同内容待重试（v14.9.2）：用户网络断→旧消息入队→手动重发成功后，
        // 网络恢复时队列里那条还会重发一遍，造成重复消息。成功即视为该内容已送达。
        try {
          const q = loadQueue()
          const kept = q.filter(x => !(x.sessionId === sessionId && x.content === userContent))
          if (kept.length !== q.length) saveQueue(kept)
        } catch { /* 队列清理失败不影响主流程 */ }
        await updateMessageContent(assistantMsg.id, sessionId, fullContent)
        const flushedVariants = await flushPendingVariants(assistantMsg.id)
        if (fullThinking) {
          await updateMessageThinking(assistantMsg.id, sessionId, fullThinking)
        }
        if (allToolCalls.length > 0) {
          await updateMessageToolCalls(assistantMsg.id, sessionId, allToolCalls)
        }
        // 用量统计（token 计数惰性到此处，不再阻塞请求发出）
        const promptTokens = computeSentTokens()
        addUsage(settings.model, promptTokens, estimateTokens(fullContent) + estimateTokens(fullThinking))
        appendUsageRecord({
          ts: Date.now(), model: settings.model, provider: settings.apiBaseUrl,
          promptTokens,
          completionTokens: estimateTokens(fullContent) + estimateTokens(fullThinking),
          ok: true,
        })
        // 回复完成系统通知（设置开启且窗口在后台时）
        try {
          const __hour = new Date().getHours()
          const __quiet = (settings as any)?.notifyQuiet !== false && (__hour >= 22 || __hour < 8)
          if ((settings as any)?.notifyDone && !__quiet && document.hidden && typeof Notification !== 'undefined') {
            if (Notification.permission === 'granted') {
              new Notification('巨天agent', { body: '回复已完成，回来看看吧' })
            } else if (Notification.permission !== 'denied') {
              Notification.requestPermission().then(p => { if (p === 'granted') new Notification('巨天agent', { body: '回复已完成，回来看看吧' }) }).catch(() => {})
            }
          }
        } catch { /* ignore */ }
        // 计划模式：模型以自由文本给出方案时，解析成结构化清单让用户一键批准
        // （模型也可以用 update_plan 工具，那条路径在下方工具分支处理）
        if (planMode && !planApprovedRef.current && looksLikePlan(fullContent)) {
          const parsed = parsePlanFromText(fullContent)
          if (parsed && parsed.steps.length > 0) {
            setPlan({ explanation: '', steps: parsed.steps.map(s => ({ title: s.title, status: 'pending' as const })) })
          }
        }
        setStreamingId(null)
        // 性能（v14.9）：本地 patch 替代全量 re-fetch（DB 已在流过程中逐段写好）
        patchAssistantFinal(setMessages, sessionId, assistantMsg.id, {
          content: fullContent,
          thinking: fullThinking || undefined,
          ...(allToolCalls.length ? { tool_calls: allToolCalls } : {}),
          ...(flushedVariants ? { variants: flushedVariants } : {}),
        })
        // 自动朗读：设置开启常驻；本条消息带过音频附件时无条件播报（v14.7 音频进→语音出）
        try {
          if (((settings as any)?.autoSpeak || hadAudio) && fullContent.trim()) {
            const spoken = fullContent.replace(/```[\s\S]*?```/g, '（代码已省略）').replace(/[*_#>`|]/g, '').slice(0, hadAudio ? 3000 : 1500)
            let voice = 'zh-CN-XiaoxiaoNeural'
            let speed = '1.0'
            try { const raw = localStorage.getItem('lyclaw_settings'); if (raw) { const ls = JSON.parse(raw); voice = ls.voiceId || voice; speed = ls.ttsSpeed || speed } } catch {}
            fetchCompat('/api/edge-tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: spoken, voice, speed: Number(speed) || 1.0 }) })
              .then(r => { if (!r.ok) throw new Error(); return r.blob() })
              .then(b => { new Audio(URL.createObjectURL(b)).play().catch(() => {}) })
              .catch(() => {})
          }
        } catch { /* ignore */ }
        // 首次对话完成后生成标题：本会话第一条用户消息才生成
        // v14.10.1：用发送前快照 updated（含本轮 userMsg）判断——
        // 此前误用 messagesRef.current，onDone 时 ref 已含本轮消息 → 判定恒 false，
        // AI 标题永远不生成（只剩截断兜底）。
        if (updated.filter(m => m.role === 'user').length === 1 && onFirstMessageDoneRef.current) {
          onFirstMessageDoneRef.current(userContent)
          generateAiTitle(sessionId, userContent, fullContent)
        }
      },

      onClientTool: async (tc) => {
        // 客户端工具的调用记录也要进 allToolCalls——否则 update_plan /
        // dispatch_subagents 的卡片只活在当前流里，刷新后整条消失
        // （服务端工具走 onToolEnd 会记录，客户端工具绕过了那条路径）
        const record = (result: string) => {
          allToolCalls.push({
            ...tc,
            status: /"ok":false|"error"/.test(result) ? 'error' : 'done',
            result,
            finished_at: new Date().toISOString(),
            preLen: toolPreLen[tc.id] ?? 0,
            thinkLen: toolThinkLen[tc.id] ?? 0,
          })
          return result
        }
        if (tc.name === 'update_plan') {
          // 任务清单：解析后写入本会话的 plan 状态并持久化，UI 实时显示进度
          const { plan: p, error } = parsePlanArgs(tc.arguments || '{}')
          if (!p) return record(planReject(error || '参数无效'))
          setPlan(p)
          savePlan(`lyclaw_plan_${sessionId}`, p)
          return record(planAck(p))
        }
        if (tc.name !== 'dispatch_subagents') return record('{"ok":false,"error":"unknown"}')
        try {
          const args = JSON.parse(tc.arguments || '{}')
          return record(await runSubagents({ agents: args.agents || [], settings, signal: controller.signal }))
        } catch (e: any) {
          return record(JSON.stringify({ ok: false, error: String(e?.message || e) }))
        }
      },

      /**
       * 权限闸门 —— 代码层强制，不依赖模型遵守提示词。
       *
       * ask 档：敏感操作（删除文件/高危命令/清空文件）直接拒绝并让模型
       * 改用非破坏性方案；普通写操作放行（用户已表达"需要确认"意图时
       * 逐条弹窗会打断节奏，这里只拦不可逆的）。
       * edit 档：放行写入，仍拦不可逆操作。
       * full 档：全部放行。
       */
      beforeTool: async (tc) => {
        // 计划模式硬只读：未批准时副作用工具一律拦下（代码层，优先于权限档位判断）
        if (planMode && !planApprovedRef.current) {
          const gate = gatePlanTool(tc.name, false)
          if (!gate.allowed) {
            return JSON.stringify({ ok: false, error: `【计划模式】${gate.reason}${gate.hint ? ' ' + gate.hint : ''}` })
          }
        }
        const level = sendOpts?.accessLevel || 'ask'
        if (level === 'full') return null
        let args: Record<string, unknown> = {}
        try { args = JSON.parse(tc.arguments || '{}') } catch { /* 参数不合法交给工具自身报错 */ }
        // 真审批（v14.4）：判定 → 弹窗 → 本次/本会话/拒绝。
        // 以前这里是硬拒绝：用户连「要不要执行」都看不到，只能看到失败。
        const req = buildPermissionRequest(tc.id, tc.name, args, settings.workDir || '')
        if (!req) return null
        if (level === 'edit' && req.risk !== 'dangerous') return null
        if (isSessionApproved(req.scopeKey)) return null
        const decision = await askPermission(req)
        if (decision === 'deny') return denialMessage(req)
        if (decision === 'allow-session') approveForSession(req.scopeKey)
        return null
      },

      onError: async (err) => {
        console.warn('[stream error]', err)
        // 失败也记用量（ok:false）——没有失败数据的成功率全是假象
        try {
          appendUsageRecord({
            ts: Date.now(), model: settings.model, provider: settings.apiBaseUrl,
            promptTokens: estimateTokens(userContent), completionTokens: estimateTokens(fullContent),
            ok: false,
          })
        } catch { /* 统计失败不影响错误处理 */ }
        // 错误归类：把 "TypeError: Failed to fetch" 这类原文翻译成
        // 用户能做行动的提示（网络/密钥/限流/上下文超限…）
        const info = describeError(err)
        // 已产出部分内容就保留（不能让用户白等一场）
        await updateMessageContent(assistantMsg.id, sessionId, fullContent || `${info.message}${info.hint ? '\n\n' + info.hint : ''}`)
        if (fullThinking) {
          await updateMessageThinking(assistantMsg.id, sessionId, fullThinking)
        }
        if (allToolCalls.length > 0) {
          await updateMessageToolCalls(assistantMsg.id, sessionId, allToolCalls)
        }
        // 网络/超时这类"重试可能成功"的失败：入待发队列，恢复后自动重发。
        // 且 assistant 占位消息要删掉，否则重发后会出现一问两答。
        let queued = false
        if ((info.kind === 'network' || info.kind === 'timeout') && !fullContent.trim()) {
          try {
            // 修复（v14.9）：会话仍存在校验——流式中删会话后，消息不能进死会话队列
            // （否则重试队列会被任意存活标签 drain，把这条消息发进别的会话）
            const alive = await fetchCompat('/api/sessions/' + sessionId, {}).then(r => r.ok).catch(() => false)
            if (!alive) { setStreamingId(null); return }
            const q = enqueue(loadQueue(), {
              id: `q_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
              sessionId,
              content: userContent,
              // skills 一并入队（v14.9.2）：drain 重发时带原选择的技能，不再回落全部缓存
              opts: { ...(sendOpts ? { ...sendOpts } : {}), skills: selectedSkillIds },
              createdAt: Date.now(),
            })
            saveQueue(q)
            queued = true
            await deleteMessagesAfter(sessionId, assistantMsg.id)  // 清掉空的 assistant 占位
          } catch { /* 入队失败不阻塞错误提示 */ }
        }
        setStreamingId(null)
        // 性能（v14.9.2）：错误收尾也走本地 patch/delete，不再全量 re-fetch
        if (queued) {
          setMessages(prev => prev.filter(m => m.id !== assistantMsg.id))
        } else {
          patchAssistantFinal(setMessages, sessionId, assistantMsg.id, {
            content: fullContent || `${info.message}${info.hint ? '\n\n' + info.hint : ''}`,
            thinking: fullThinking || undefined,
            ...(allToolCalls.length ? { tool_calls: allToolCalls } : {}),
          })
        }
      },
    }

    const controller = new AbortController()
    abortRef.current = controller

    // 兜底（v14.10.1）：上游对空 messages 报 "Invalid prompt: messages must not be empty"，
    // 用户看到的是「发生未知错误」。任何历史拼接路径出错都不能把空请求发出去——
    // 补回本轮用户输入，并把异常上报诊断（而不是静默）。
    if (apiMessages.filter(m => m.role !== 'system').length === 0) {
      apiMessages = [
        { role: 'system', content: typeof apiMessages[0]?.content === 'string' ? apiMessages[0].content : '' },
        { role: 'user', content: userContent },
      ]
      try {
        fetch('/api/client-error', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: '[useChat] apiMessages 为空，已兜底补回用户输入', url: location.href }),
        }).catch(() => {})
      } catch { /* ignore */ }
    }

    // 记录本次请求的输入规模（含工具定义）供用量统计。
    // 流畅度 v19.1.5：此前在这里同步对全量历史 estimateTokens+JSON.stringify，
    // 长会话发消息时阻塞请求发出；两处消费都在响应之后，改为惰性计算。
    let sentPromptTokens = 0
    let tokensComputed = false
    const computeSentTokens = () => {
      if (tokensComputed) return sentPromptTokens
      tokensComputed = true
      sentPromptTokens = apiMessages.reduce((s, m) => s + estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')) + estimateTokens(m.tool_calls ? JSON.stringify(m.tool_calls) : ''), 0)
      return sentPromptTokens
    }

    try {
      const netStatus = (phase: 'connecting' | 'first-token' | 'retrying', info?: { attempt?: number }) => {
        window.dispatchEvent(new CustomEvent('chat-net-status', { detail: { phase, sessionId, attempt: info?.attempt } }))
      }
      // 工具参数写入通知（v13.9.4）：轻状态条用，不再建伪卡片
      const toolDraft = (draft: { name: string }) => {
        window.dispatchEvent(new CustomEvent('chat-tool-draft', { detail: { ...draft, sessionId } }))
      }
      // 性能报告（v13.11）：完成后在界面右下角浮出本次耗时结构，
      // 让「这次为什么慢」对用户可见（数据同时已上报 /api/perf-log）
      const onPerf = (r: { totalMs: number; rounds: number; llmMs: number; toolMs: number; toolCalls: number; toolErrors: number }) => {
        window.dispatchEvent(new CustomEvent('chat-perf', { detail: { sessionId, ...r } }))
      }
      // 内核选择（v15.0.0）：JT Core Pro+ 三档 + Ultra（服务端同端点按 engine 字段分发）；
      // 设置里可切回渲染层循环作为对照/兜底
      const engine = settings.agentEngine === 'client' ? 'client'
        : settings.agentEngine === 'server' || settings.agentEngine === 'ultra' || settings.agentEngine === 'harness' || settings.agentEngine === 'auto' || settings.agentEngine === 'super' ? 'server'
        : 'vercel'
      const callArgs = [{ ...callbacks, onNetStatus: netStatus, onToolDraft: toolDraft, onPerf }, controller.signal, extraTools] as const
      if (engine === 'vercel') {
        // 按需加载：AI SDK 体积较大，首屏不需要它
        const { streamChatVercel } = await import('../engine/vercelStream')
        await streamChatVercel(settings, apiMessages, ...callArgs)
      } else if (engine === 'server') {
        await streamChatViaServer(settings, apiMessages, ...callArgs, sessionId)
      } else {
        await streamChat(settings, apiMessages, ...callArgs)
      }
    } finally {
      inFlightRef.current = false
      // 如果被中止，手动清理流状态（stream.ts 吞掉 AbortError 不会触发 onDone）
      if (controller.signal.aborted) {
        await updateMessageContent(assistantMsg.id, sessionId, fullContent || '(已中止)')
        // 中止也要把已产生的思考落库——否则用户点了停止就再也看不到
        // 模型前面想了什么（实测反馈："终止后看不到思考过程"）
        if (fullThinking) {
          await updateMessageThinking(assistantMsg.id, sessionId, fullThinking)
        }
        if (allToolCalls.length > 0) {
          await updateMessageToolCalls(assistantMsg.id, sessionId, allToolCalls)
        }
        setStreamingId(null)
        // perf9（v14.9）：本地 patch 替代 re-fetch（中止路径同样换引用击穿 memo）
        patchAssistantFinal(setMessages, sessionId, assistantMsg.id, {
          content: fullContent || '(已中止)',
          thinking: fullThinking || undefined,
          ...(allToolCalls.length ? { tool_calls: allToolCalls } : {}),
        })
      }
      abortRef.current = null
      // 上游降级检测（v15.2）：放在 finally 保证三个引擎都覆盖到。
      // 主模型失败时代理会静默切免费模型，用户只会觉得「变笨了」。
      try {
        const h = await fetch('/api/health').then((r) => r.json())
        if (h?.lastRelay) {
          window.dispatchEvent(new CustomEvent('chat-relay-fallback', { detail: { relay: h.lastRelay } }))
        }
      } catch { /* 检测失败不影响主流程 */ }
    }

    // ─── 目标模式：本轮回复完成后，独立评估器判定是否达成；未达成且未超轮次则自动续跑 ───
    // 中止（controller.signal.aborted）时不续跑；goalContinue 递归调用不再重复初始化目标。
    if (!controller.signal.aborted && goalRef.current?.active) {
      const g = goalRef.current
      const verdict = await evaluateGoal(g.text, fullContent)
      // 评估器不可用（模型未配置/请求失败/解析失败）→ 停止，绝不拿"评估失败"当"未完成"续跑
      if (!verdict.ok) {
        g.active = false
        setGoal({ text: g.text, rounds: g.rounds, status: 'stopped', lastCheck: verdict.note || '评估器暂不可用，已停止自动续跑' })
        return
      }
      if (verdict.done) {
        g.active = false
        setGoal({ text: g.text, rounds: g.rounds, status: 'done', lastCheck: verdict.note || '目标已达成' })
        return
      }
      if (g.rounds >= MAX_GOAL_ROUNDS) {
        g.active = false
        setGoal({ text: g.text, rounds: g.rounds, status: 'stopped', lastCheck: `已评估 ${g.rounds} 次仍未达成，自动停止` })
        return
      }
      g.rounds += 1
      setGoal({ text: g.text, rounds: g.rounds, status: 'running', lastCheck: verdict.note })
      // 上一轮流已真正结束（onDone 已 await 落盘），解锁流式守卫后递归续跑
      streamingRef.current = null
      await send(`（目标模式 · 自动续跑 ${g.rounds}/${MAX_GOAL_ROUNDS}）评估器判断目标尚未达成：${verdict.note || '请继续'}。请接着完成目标：「${g.text}」`, lastSkillIdsRef.current, undefined, { ...sendOpts, goal: undefined, goalContinue: true })
    }
  }, [sessionId, settings, loadSkillTools, generateAiTitle, runAgentSwarm, evaluateGoal, flushPendingVariants, setPlan, planMode, pendingPlanResume])

  const rollbackTo = useCallback(async (messageIndex: number) => {
    if (!sessionId) return
    // 流式守卫（v14.9）：输出中回滚会截断 DB 里正在写的 assistant 行，
    // 且流回调继续写已删除的消息——先中止再回滚
    if (streamingRef.current !== null) { abortRef.current?.abort(); setStreamingId(null); streamingRef.current = null }
    const targetMsg = messages[messageIndex]
    if (!targetMsg || targetMsg.role !== 'user') return

    // 删除目标消息之后的所有消息（包括目标消息之后的 assistant reply）
    try {
      await deleteMessagesAfter(sessionId, targetMsg.id)
    } catch {}

    // 截断前端状态到目标消息（包含该消息）
    const truncated = messages.slice(0, messageIndex + 1)
    setMessages(truncated)

    // 自动使用目标消息的内容重新发送
    const reContent = targetMsg.content

    // Dispatch re-send after state set, using a microtask
    setTimeout(() => {
      send(reContent, lastSkillIdsRef.current)
    }, 50)
  }, [sessionId, messages, send])

  // 编辑用户消息：截断到该消息、更新内容并重新发送（ChatGPT 风格 ✏️）
  const editMessage = useCallback(async (messageIndex: number, newContent: string) => {
    // 流式守卫（v14.9）：编辑重发前必须先停掉在途流，否则编辑内容会被流回调覆盖
    if (streamingRef.current !== null) { abortRef.current?.abort(); setStreamingId(null); streamingRef.current = null }
    if (!sessionId) return
    const targetMsg = messages[messageIndex]
    if (!targetMsg || targetMsg.role !== 'user' || !newContent.trim()) return

    try { await deleteMessagesAfter(sessionId, targetMsg.id) } catch {}
    try { await updateMessageContent(targetMsg.id, sessionId, newContent.trim()) } catch {}

    const truncated = messages.slice(0, messageIndex)
    const editedMsg = { ...targetMsg, content: newContent.trim() }
    setMessages([...truncated, editedMsg])

    setTimeout(() => {
      send(newContent.trim(), lastSkillIdsRef.current)
    }, 50)
  }, [sessionId, messages, send])

  // 消息分支：对 assistant 消息就地重新生成，旧回答归档进 variants（‹ 1/n › 可切换）
  const regenerateMessage = useCallback(async (messageIndex: number) => {
    if (!sessionId || streamingRef.current !== null) return
    const target = messages[messageIndex]
    if (!target || target.role !== 'assistant') return
    const userMsg = messages[messageIndex - 1]
    if (!userMsg || userMsg.role !== 'user') return

    // 旧回答（当前内容 + 已有历史版本）压入待归档队列
    pendingVariantRef.current = [target.content, ...(target.variants || [])].filter(Boolean)

    try { await deleteMessagesAfter(sessionId, userMsg.id) } catch {}
    setMessages(messages.slice(0, messageIndex))
    setTimeout(() => { send(userMsg.content, lastSkillIdsRef.current) }, 50)
  }, [sessionId, messages, send])

  // 待发队列自动重试：网络恢复后按顺序重发。
  // 直接复用 send()，保证重发与手动发送走完全相同的链路（权限档位/技能/附件都在 sendOpts 里）。
  useSendQueue(async (item) => {
    // 修复（v14.9）：drain 校验归属——多个 ChatTab 同时挂载、每个各有一个 drain 定时器，
    // A 会话入队的消息不能被 B 会话的实例发进 B（此前完全忽略 item.sessionId）。
    // 不是本会话的条目抛特定错误让本轮跳过但保留队列（不退避）。
    if (item.sessionId !== sessionIdRef.current) {
      const e = new Error('__SKIP_NOT_MINE__') as Error & { skip: boolean }
      e.skip = true
      throw e
    }
    // 修复（v14.9.2 高危）：本会话正在流式/在途时 send 会静默 return，
    // drain 会把「没发出去」当「发成功」从队列删除——消息静默丢失。
    // 忙时同样走 skip：条目保留在队列，下一轮 drain 再试。
    if (streamingRef.current !== null || inFlightRef.current) {
      const e = new Error('__SKIP_BUSY__') as Error & { skip: boolean }
      e.skip = true
      throw e
    }
    await send(item.content, item.opts?.skills as string[] | undefined, undefined, item.opts as any)
  })

  return {
    messages, 
    streamingId,
    error, 
    send, 
    abort: () => {
      abortRef.current?.abort()
      // 中止即退出目标模式（用户点停止 = 不再自动续跑）
      if (goalRef.current) { goalRef.current.active = false; setGoal(g => (g ? { ...g, status: 'stopped' } : g)) }
      // 把仍在 running 的工具标记为已中止：流式循环在下一个工具前才检查
      // signal，当前正在执行的那个不会再回调 onToolEnd，若不处理，
      // 界面上的工具卡会永远停在"运行中"转圈状态
      setMessages(prev => prev.map(m => {
        if (!m.tool_calls?.length) return m
        const hasRunning = m.tool_calls.some(tc => tc.status === 'running')
        if (!hasRunning) return m
        return {
          ...m,
          tool_calls: m.tool_calls.map(tc => tc.status === 'running'
            ? { ...tc, status: 'error' as const, result: tc.result || '已中止（用户停止）', finished_at: new Date().toISOString() }
            : tc),
        }
      }))
      // 集群/流式被暂停后立即解锁输入（集群会自行检测信号收尾）
      setStreamingId(null)
    },
    refresh: loadMessages,
    rollbackTo,
    editMessage,
    regenerateMessage,
    /** 目标模式状态与手动停止 */
    goal,
    stopGoal,
    /** 任务清单（update_plan 维护）：进度展示与手动清除 */
    plan,
    clearPlan: clearSessionPlan,
    /** 计划模式：只读探索 → 出计划 → 批准执行 */
    planMode,
    setPlanMode: enterPlanMode,
    approvePlan,
    exitPlanMode,
    pendingPlanResume,
    planApproved: pmState.approved,
    /** 手动加载 Skill */
    loadSkill: loadSkillTools,
    /** 已加载的 Skill 列表 */
    loadedSkills: Array.from(loadedSkills.keys()),
  }
}
