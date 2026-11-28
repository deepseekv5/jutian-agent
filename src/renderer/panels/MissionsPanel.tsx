/**
 * 长任务面板（v18.4.0 前端入口）
 *
 * 后端早已完备但渲染层零调用：/api/missions CRUD（serve.ts）+
 * shared/missionTracker.ts 的跨会话状态机。本面板把它变成用户入口：
 *   · 任务卡：目标、状态、里程碑进度条（done/total + 当前里程碑高亮）、
 *     关联会话数、累计轮次、最近更新时间
 *   · 操作：创建（目标 + 可选里程碑行）、暂停/恢复/完成/取消、
 *     标记里程碑完成、手动推进一轮（advance）
 *   · advance 由看面板的人充当评估器：填评估说明 + 勾选是否达成，
 *     服务端喂给 MissionTracker.advance()，返回的 nextDirective/reason 原样展示
 *   · 空态说明「跨会话长任务」是什么
 *
 * 数据来源（实际读 serve.ts 确认过的形状）：
 *   GET    /api/missions              -> { items: Mission[], stats: { total, byStatus, totalRounds } }
 *   POST   /api/missions              -> { goal, project?, maxRounds?(3..100), milestones?: string[] } -> 201 { mission }
 *   PUT    /api/missions/:id          -> { action: link_session|add_milestone|mark_milestone|advance|pause|resume|complete|cancel, ... }
 *   其中 advance -> { sessionId?, evaluation?: { done, note, ok } }，返回 { shouldContinue, nextDirective, reason, summary }
 *   其余 action 返回 { mission, summary }
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { requestJson, post, put } from '../api'
import { relativeShort } from '../utils/datetime'
import type { AdvancePlan, MilestoneStatus, Mission, MissionStatus } from '../../shared/missionTracker'

interface MissionStats {
  total: number
  byStatus: Record<string, number>
  totalRounds: number
}
interface ListResp { items: Mission[]; stats: MissionStats }
interface MutationResp { mission: Mission | null; summary?: string }
type AdvanceResp = AdvancePlan & { summary?: string }

/** 任务状态徽章（色板与 TasksPanel 的长线任务一致） */
const STATUS_META: Record<MissionStatus, { label: string; labelEn: string; color: string }> = {
  active:    { label: '推进中', labelEn: 'Active',    color: '#f59e0b' },
  paused:    { label: '已暂停', labelEn: 'Paused',    color: '#8f8f8f' },
  completed: { label: '已完成', labelEn: 'Completed', color: '#22c55e' },
  failed:    { label: '已失败', labelEn: 'Failed',    color: '#ef4444' },
  cancelled: { label: '已取消', labelEn: 'Cancelled', color: '#8f8f8f' },
}

const MS_LABEL: Record<MilestoneStatus, { label: string; labelEn: string }> = {
  pending:     { label: '待开始', labelEn: 'Pending' },
  in_progress: { label: '进行中', labelEn: 'In progress' },
  done:        { label: '已完成', labelEn: 'Done' },
  blocked:     { label: '受阻', labelEn: 'Blocked' },
}

/** 列表排序：未完结的排前面，同状态按最近更新倒序 */
const STATUS_RANK: Record<MissionStatus, number> = { active: 0, paused: 1, failed: 2, completed: 3, cancelled: 4 }

type Filter = 'all' | 'active' | 'paused' | 'completed' | 'ended'
const FILTERS: { id: Filter; label: string; labelEn: string }[] = [
  { id: 'all', label: '全部', labelEn: 'All' },
  { id: 'active', label: '推进中', labelEn: 'Active' },
  { id: 'paused', label: '已暂停', labelEn: 'Paused' },
  { id: 'completed', label: '已完成', labelEn: 'Completed' },
  { id: 'ended', label: '已结束', labelEn: 'Ended' },
]

export default function MissionsPanel({ onClose }: { onClose: () => void }) {
  const { c } = useTheme()
  const { t } = useLanguage()
  const [items, setItems] = useState<Mission[]>([])
  const [stats, setStats] = useState<MissionStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [filter, setFilter] = useState<Filter>('all')
  const [creating, setCreating] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [busy, setBusy] = useState('')
  const [err, setErr] = useState('')

  // 手动推进（advance）表单：随展开的卡片走，一次只展开一张卡
  const [advNote, setAdvNote] = useState('')
  const [advDone, setAdvDone] = useState(false)
  const [advResult, setAdvResult] = useState<{ missionId: string; plan: AdvancePlan } | null>(null)

  // 新建表单
  const [goal, setGoal] = useState('')
  const [project, setProject] = useState('')
  const [maxRounds, setMaxRounds] = useState('20')
  const [msLines, setMsLines] = useState<string[]>([''])

  // 展开卡内的「新增里程碑」输入（一次只展开一张卡，单值即可）
  const [newMsTitle, setNewMsTitle] = useState('')

  const load = useCallback(() => {
    requestJson<ListResp>('/api/missions')
      .then((d) => {
        setItems(Array.isArray(d?.items) ? d.items : [])
        setStats(d?.stats || null)
        setErr('')
      })
      .catch((e) => setErr(String((e as Error)?.message || e)))
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    load()
    // Super 内核可能在任何会话里推进任务，轮询同步（30s，够轻；后台标签页暂停）
    const iv = setInterval(() => { if (!document.hidden) load() }, 30000)
    return () => clearInterval(iv)
  }, [load])

  const toggleExpand = (id: string) => {
    if (expandedId === id) { setExpandedId(null); return }
    setAdvNote(''); setAdvDone(false); setNewMsTitle(''); setAdvResult(null)
    setExpandedId(id)
  }

  /** 通用状态类操作：pause/resume/complete/cancel/add_milestone/mark_milestone */
  const act = async (m: Mission, action: string, extra: Record<string, unknown> = {}) => {
    const key = `${m.id}:${action}`
    setBusy(key); setErr('')
    try {
      const resp = await put<MutationResp>(`/api/missions/${encodeURIComponent(m.id)}`, { action, ...extra })
      const next = resp?.mission
      if (next) setItems((prev) => prev.map((x) => (x.id === m.id ? next : x)))
      else await load()
      return resp
    } catch (e) {
      setErr(String((e as Error)?.message || e))
      return null
    } finally {
      setBusy('')
    }
  }

  /** 手动推进一轮：PUT action=advance，展示返回的 nextDirective / reason */
  const runAdvance = async (m: Mission) => {
    setBusy(`${m.id}:advance`); setErr('')
    try {
      const resp = await put<AdvanceResp>(`/api/missions/${encodeURIComponent(m.id)}`, {
        action: 'advance',
        sessionId: '',
        evaluation: { done: advDone, note: advNote.trim(), ok: true },
      })
      setAdvResult({
        missionId: m.id,
        plan: {
          shouldContinue: !!resp?.shouldContinue,
          nextDirective: String(resp?.nextDirective || ''),
          reason: String(resp?.reason || ''),
        },
      })
      setAdvNote(''); setAdvDone(false)
      // advance 分支的响应不带 mission，整体刷新拿到最新轮次/里程碑
      await load()
    } catch (e) {
      setErr(String((e as Error)?.message || e))
    } finally {
      setBusy('')
    }
  }

  const addMilestone = async (m: Mission) => {
    const title = newMsTitle.trim()
    if (!title) return
    const resp = await act(m, 'add_milestone', { title })
    if (resp) setNewMsTitle('')
  }

  const markDone = (m: Mission, msId: string) => act(m, 'mark_milestone', { milestoneId: msId, status: 'done' })

  const submitCreate = async () => {
    const g = goal.trim()
    if (!g) { setErr(t('请填写任务目标', 'Please enter the mission goal')); return }
    const rounds = Math.max(3, Math.min(100, parseInt(maxRounds, 10) || 20))
    const milestones = msLines.map((s) => s.trim()).filter(Boolean).slice(0, 20)
    setBusy('create'); setErr('')
    try {
      await post('/api/missions', { goal: g, project: project.trim(), maxRounds: rounds, milestones })
      setGoal(''); setProject(''); setMaxRounds('20'); setMsLines([''])
      setCreating(false)
      await load()
    } catch (e) {
      setErr(String((e as Error)?.message || e))
    } finally {
      setBusy('')
    }
  }

  const sessionCount = (m: Mission) => new Set(m.milestones.flatMap((x) => x.sessionIds)).size
  const doneCount = (m: Mission) => m.milestones.filter((x) => x.status === 'done').length

  const filtered = useMemo(() => {
    const sorted = [...items].sort(
      (a, b) => (STATUS_RANK[a.status] - STATUS_RANK[b.status]) || (b.updatedAt - a.updatedAt),
    )
    if (filter === 'all') return sorted
    if (filter === 'ended') return sorted.filter((m) => m.status === 'failed' || m.status === 'cancelled')
    return sorted.filter((m) => m.status === filter)
  }, [items, filter])

  const msDot = (s: MilestoneStatus) =>
    s === 'done' ? '#22c55e' : s === 'in_progress' ? '#f59e0b' : s === 'blocked' ? '#ef4444' : c.textMuted

  const secBtn = (label: string, onClick: () => void, danger = false) => (
    <button
      onClick={onClick}
      disabled={busy !== ''}
      className="px-2.5 py-1 rounded-lg text-[11px] transition-opacity disabled:opacity-40 shrink-0"
      style={danger
        ? { color: c.toolErr, background: `${c.toolErr}15` }
        : { color: c.textSecondary, border: `1px solid ${c.borderLight}` }}>
      {label}
    </button>
  )

  return (
    <div className="h-full flex flex-col min-h-0">
      {/* 头部：标题 + 概览统计 + 新建/关闭 */}
      <div className="px-5 py-3 border-b flex items-center gap-2 flex-wrap shrink-0" style={{ borderColor: c.borderLight }}>
        <span className="text-[14px] font-bold" style={{ color: c.textHead }}>{t('长任务', 'Missions')}</span>
        <span className="text-[10.5px]" style={{ color: c.textTertiary }}>
          {t('跨会话目标：拆里程碑，每轮会话自动评估续跑', 'Cross-session goals with milestones and auto-resume')}
        </span>
        <span className="flex-1" />
        {stats && stats.total > 0 && (
          <span className="text-[10.5px] font-mono" style={{ color: c.textTertiary }}>
            {t(`${stats.byStatus?.active || 0} 个推进中 · ${stats.total} 个任务 · 累计 ${stats.totalRounds} 轮`,
                `${stats.byStatus?.active || 0} active · ${stats.total} missions · ${stats.totalRounds} rounds`)}
          </span>
        )}
        <button
          onClick={() => { setCreating((v) => !v); setErr('') }}
          className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium shrink-0"
          style={creating ? { color: c.textTertiary, border: `1px solid ${c.borderLight}` } : { background: c.accent, color: c.accentText }}>
          {creating ? t('收起表单', 'Close form') : t('+ 新建任务', '+ New mission')}
        </button>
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

        {/* 新建表单：内联展开，不用浮层 */}
        {creating && (
          <div className="rounded-xl px-4 py-3 space-y-2" style={{ border: `1px solid ${c.border}`, background: c.bgInput }}>
            <div className="text-[12px] font-semibold" style={{ color: c.textHead }}>{t('新建长任务', 'New mission')}</div>
            <textarea
              rows={2}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder={t('目标：一句话说清要做成什么，例如「调研三款开源数据库并输出对比报告」', 'Goal: one sentence, e.g. "Research three OSS databases and write a comparison"')}
              className="w-full px-2.5 py-1.5 rounded-lg text-[12px] outline-none resize-none"
              style={{ background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
            <div className="flex items-center gap-2 flex-wrap">
              <input
                value={project}
                onChange={(e) => setProject(e.target.value)}
                placeholder={t('项目（可选）', 'Project (optional)')}
                className="px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none"
                style={{ width: 180, background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
              <span className="text-[11px]" style={{ color: c.textTertiary }}>{t('轮次上限', 'Max rounds')}</span>
              <input
                value={maxRounds}
                onChange={(e) => setMaxRounds(e.target.value.replace(/[^\d]/g, ''))}
                inputMode="numeric"
                title={t('跨会话累计轮次封顶（3-100），到顶任务判失败', 'Cross-session round cap (3-100)')}
                className="px-2 py-1.5 rounded-lg text-[11.5px] outline-none font-mono"
                style={{ width: 60, background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
            </div>
            <div className="space-y-1.5">
              {msLines.map((v, i) => (
                <div key={i} className="flex items-center gap-1.5">
                  <input
                    value={v}
                    onChange={(e) => setMsLines((prev) => prev.map((x, j) => (j === i ? e.target.value : x)))}
                    placeholder={`${t('里程碑', 'Milestone')} ${i + 1}${i === 0 ? t('（可选，如「完成资料收集」）', ' (optional)') : ''}`}
                    className="flex-1 px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none"
                    style={{ background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
                  {msLines.length > 1 && (
                    <button
                      onClick={() => setMsLines((prev) => prev.filter((_, j) => j !== i))}
                      className="w-6 h-6 rounded-md text-[13px] shrink-0 flex items-center justify-center"
                      style={{ color: c.textTertiary }}
                      title={t('删除此行', 'Remove line')}>×</button>
                  )}
                </div>
              ))}
              {msLines.length < 20 && (
                <button
                  onClick={() => setMsLines((prev) => [...prev, ''])}
                  className="text-[11px] px-2.5 py-1 rounded-lg"
                  style={{ color: c.textTertiary, border: `1px dashed ${c.borderLight}` }}>
                  + {t('添加里程碑', 'Add milestone')}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 pt-0.5">
              <button
                onClick={submitCreate}
                disabled={busy !== '' || !goal.trim()}
                className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium disabled:opacity-40"
                style={{ background: c.accent, color: c.accentText }}>
                {busy === 'create' ? t('创建中…', 'Creating…') : t('创建任务', 'Create mission')}
              </button>
              <button onClick={() => { setCreating(false); setErr('') }} className="px-3 py-1.5 rounded-lg text-[11.5px]" style={{ color: c.textTertiary }}>
                {t('取消', 'Cancel')}
              </button>
            </div>
          </div>
        )}

        {/* 状态筛选 */}
        {items.length > 0 && (
          <div className="flex items-center gap-1 flex-wrap">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                onClick={() => setFilter(f.id)}
                className="px-3 py-1.5 rounded-lg text-[11px] font-medium transition-colors"
                style={filter === f.id ? { background: c.accent, color: c.accentText } : { color: c.textTertiary, background: c.bgInput }}>
                {t(f.label, f.labelEn)}
              </button>
            ))}
            <span className="ml-auto text-[10px]" style={{ color: c.textMuted }}>{filtered.length} {t('个任务', 'missions')}</span>
          </div>
        )}

        {/* 列表主体 */}
        {loading ? (
          <div className="text-center text-[11.5px] py-10" style={{ color: c.textTertiary }}>{t('读取中…', 'Loading…')}</div>
        ) : items.length === 0 && !creating ? (
          <div className="text-center py-12 px-6">
            <div className="text-[13px] font-medium mb-2" style={{ color: c.textHead }}>{t('还没有长任务', 'No missions yet')}</div>
            <div className="text-[11.5px] leading-relaxed max-w-[400px] mx-auto" style={{ color: c.textTertiary }}>
              {t(
                '这里是「跨会话长任务」：把一个目标拆成里程碑，每轮会话自动评估进度并决定续跑——调研、大型重构、批量生成都不会被一次答复框住。点右上角「新建任务」开始，或在对话里直接说「帮我把它变成长任务」。',
                'Cross-session missions: break a goal into milestones; each session round is evaluated automatically to decide whether to continue — research, refactors and batch jobs are no longer boxed into one reply. Click "New mission" to start.'
              )}
            </div>
            <button
              onClick={() => setCreating(true)}
              className="mt-4 px-4 py-2 rounded-lg text-[12px] font-medium"
              style={{ background: c.accent, color: c.accentText }}>
              {t('新建第一个任务', 'Create first mission')}
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-10 text-[11.5px]" style={{ color: c.textMuted }}>
            {t('该状态下暂无任务', 'No missions in this state')}
          </div>
        ) : (
          filtered.map((m) => {
            const st = STATUS_META[m.status]
            const total = m.milestones.length
            const done = doneCount(m)
            const pct = total ? Math.round((done / total) * 100) : 0
            const current = m.milestones.find((x) => x.id === m.currentMilestoneId)
            const expanded = expandedId === m.id
            const terminal = m.status === 'completed' || m.status === 'cancelled'
            return (
              <div key={m.id} className="rounded-xl overflow-hidden" style={{ border: `1px solid ${m.status === 'active' ? 'rgba(245,158,11,.35)' : c.border}`, background: c.bgInput }}>
                {/* 卡头：目标 + 状态 */}
                <div className="px-4 pt-3 pb-2 flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[12.5px] font-medium leading-relaxed" style={{ color: c.text }}>{m.goal || t('（未填写目标）', '(no goal)')}</span>
                      <span className="text-[9px] px-1.5 py-0.5 rounded shrink-0" style={{ background: `${st.color}18`, color: st.color }}>{t(st.label, st.labelEn)}</span>
                      {m.project && (
                        <span className="text-[9px] px-1.5 py-0.5 rounded shrink-0" style={{ background: c.surfaceHover, color: c.textTertiary }}>{m.project}</span>
                      )}
                    </div>
                    <div className="text-[10.5px] mt-1 flex items-center gap-2 flex-wrap" style={{ color: c.textTertiary }}>
                      <span>{t('轮次', 'Rounds')} {m.rounds}/{m.maxRounds}</span>
                      <span>{t('关联会话', 'Sessions')} {sessionCount(m)}</span>
                      <span>{t('更新于', 'Updated')} {relativeShort(m.updatedAt)}</span>
                    </div>
                  </div>
                  {/* 里程碑进度：点击展开明细 */}
                  <button
                    onClick={() => toggleExpand(m.id)}
                    className="flex items-center gap-2 shrink-0 px-2 py-1 rounded-lg transition-colors"
                    style={{ color: c.textTertiary }}
                    title={t('展开里程碑与推进', 'Milestones & advance')}>
                    <div className="w-16 h-1.5 rounded-full overflow-hidden" style={{ background: c.borderLight }}>
                      <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: total && done === total ? '#22c55e' : '#f59e0b' }} />
                    </div>
                    <span className="text-[10.5px] font-mono">{done}/{total}</span>
                    <svg className={`w-3 h-3 transition-transform ${expanded ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                </div>

                {/* 当前里程碑高亮行 */}
                {current && current.status !== 'done' && (
                  <div className="mx-4 mb-2 px-2.5 py-1.5 rounded-lg flex items-center gap-1.5" style={{ background: 'rgba(245,158,11,.1)' }}>
                    <span className="w-1.5 h-1.5 rounded-full shrink-0 animate-pulse" style={{ background: '#f59e0b' }} />
                    <span className="text-[11px] truncate" style={{ color: c.textSecondary }} title={current.title}>
                      {t('当前里程碑', 'Current milestone')}：{current.title}
                    </span>
                  </div>
                )}

                {/* 操作行 */}
                {!terminal && (
                  <div className="px-4 pb-3 flex items-center gap-1.5 flex-wrap">
                    {m.status === 'active' && secBtn(
                      busy === `${m.id}:advance` ? t('推进中…', 'Advancing…') : t('推进一轮', 'Advance one round'),
                      () => toggleExpand(m.id),
                    )}
                    {m.status === 'active' && secBtn(t('暂停', 'Pause'), () => act(m, 'pause', { reason: '' }))}
                    {(m.status === 'paused' || m.status === 'failed') && secBtn(t('恢复', 'Resume'), () => act(m, 'resume'))}
                    {(m.status === 'active' || m.status === 'paused') && secBtn(t('标记完成', 'Complete'), () => act(m, 'complete', { note: '' }))}
                    {secBtn(t('取消任务', 'Cancel mission'), () => act(m, 'cancel', { reason: '' }), true)}
                    {busy !== '' && busy.startsWith(`${m.id}:`) && busy !== `${m.id}:advance` && (
                      <span className="text-[10px]" style={{ color: c.textMuted }}>{t('处理中…', 'Working…')}</span>
                    )}
                  </div>
                )}

                {/* 展开：里程碑明细 + 新增 + 手动推进 */}
                {expanded && (
                  <div className="px-4 pb-3 pt-2 space-y-2" style={{ borderTop: `1px solid ${c.borderLight}` }}>
                    {m.milestones.length === 0 ? (
                      <div className="text-[11px]" style={{ color: c.textMuted }}>
                        {t('尚未拆分里程碑——添加第一个后，会话关联与续跑指令会围绕它展开。', 'No milestones yet — sessions and resume directives will attach to the first one you add.')}
                      </div>
                    ) : (
                      <div className="space-y-1">
                        {m.milestones.map((ms) => {
                          const msl = MS_LABEL[ms.status]
                          return (
                            <div key={ms.id} className="flex items-center gap-2">
                              <span className="w-2 h-2 rounded-full shrink-0" style={{ background: msDot(ms.status) }} />
                              <span
                                className="flex-1 min-w-0 truncate text-[11.5px]"
                                style={{
                                  color: ms.id === m.currentMilestoneId ? c.textHead : c.textSecondary,
                                  fontWeight: ms.id === m.currentMilestoneId ? 600 : 400,
                                  textDecoration: ms.status === 'done' ? 'line-through' : 'none',
                                  opacity: ms.status === 'done' ? 0.6 : 1,
                                }}
                                title={ms.title}>{ms.title}</span>
                              {ms.id === m.currentMilestoneId && (
                                <span className="text-[9px] px-1.5 py-0.5 rounded shrink-0" style={{ background: 'rgba(245,158,11,.14)', color: '#f59e0b' }}>
                                  {t('当前', 'Current')}
                                </span>
                              )}
                              <span className="text-[10px] shrink-0" style={{ color: c.textMuted }}>{t(msl.label, msl.labelEn)}</span>
                              {ms.sessionIds.length > 0 && (
                                <span className="text-[10px] shrink-0 font-mono" style={{ color: c.textMuted }}>
                                  {t(`${ms.sessionIds.length} 会话`, `${ms.sessionIds.length} sess.`)}
                                </span>
                              )}
                              {ms.status !== 'done' && secBtn(t('标记完成', 'Mark done'), () => markDone(m, ms.id))}
                            </div>
                          )
                        })}
                      </div>
                    )}

                    {/* 新增里程碑 */}
                    <div className="flex items-center gap-1.5">
                      <input
                        value={newMsTitle}
                        onChange={(e) => setNewMsTitle(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addMilestone(m) } }}
                        placeholder={t('新里程碑标题，回车或点添加…', 'New milestone title, Enter to add…')}
                        className="flex-1 px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none"
                        style={{ background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
                      <button
                        onClick={() => addMilestone(m)}
                        disabled={busy !== '' || !newMsTitle.trim()}
                        className="px-2.5 py-1.5 rounded-lg text-[11px] disabled:opacity-40 shrink-0"
                        style={{ color: c.textSecondary, border: `1px solid ${c.borderLight}` }}>
                        {t('添加', 'Add')}
                      </button>
                    </div>

                    {/* 手动推进（advance）：评估者就是看面板的你 */}
                    {m.status === 'active' && (
                      <div className="rounded-lg px-3 py-2 space-y-1.5" style={{ background: c.surfaceCard, border: `1px solid ${c.borderLight}` }}>
                        <div className="text-[11px] font-medium" style={{ color: c.textHead }}>{t('推进一轮（手动评估）', 'Advance one round (manual evaluation)')}</div>
                        <div className="text-[10.5px] leading-relaxed" style={{ color: c.textTertiary }}>
                          {t('你就是本轮的评估器：说明本轮进展或卡点（可选），勾选是否达成。状态机会据此决定继续、暂停、完成或失败。', 'You are the evaluator: describe this round (optional), tick if the goal is achieved. The state machine decides continue / pause / complete / fail.')}
                        </div>
                        <textarea
                          rows={2}
                          value={advNote}
                          onChange={(e) => setAdvNote(e.target.value)}
                          placeholder={t('评估说明：本轮做到了什么 / 卡在哪里…', 'What was done this round / what is blocked…')}
                          className="w-full px-2.5 py-1.5 rounded-lg text-[11.5px] outline-none resize-none"
                          style={{ background: c.surfaceInput, border: `1px solid ${c.borderLight}`, color: c.text }} />
                        <div className="flex items-center gap-3 flex-wrap">
                          <label className="flex items-center gap-1.5 text-[11px] cursor-pointer select-none" style={{ color: c.textSecondary }}>
                            <input type="checkbox" checked={advDone} onChange={(e) => setAdvDone(e.target.checked)} />
                            {t('目标已达成', 'Goal achieved')}
                          </label>
                          <span className="flex-1" />
                          <button
                            onClick={() => runAdvance(m)}
                            disabled={busy !== ''}
                            className="px-3 py-1 rounded-lg text-[11px] font-medium disabled:opacity-40"
                            style={{ background: c.accent, color: c.accentText }}>
                            {busy === `${m.id}:advance` ? t('推进中…', 'Advancing…') : t('确认推进', 'Confirm advance')}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* advance 结果：nextDirective / reason 原样展示 */}
                    {advResult && advResult.missionId === m.id && (
                      <div className="rounded-lg px-3 py-2" style={{ background: c.surfaceCard, border: `1px solid ${c.borderLight}` }}>
                        <div className="flex items-center gap-1.5 text-[11px] font-medium" style={{ color: advResult.plan.shouldContinue ? '#f59e0b' : c.textSecondary }}>
                          <span className="w-1.5 h-1.5 rounded-full" style={{ background: advResult.plan.shouldContinue ? '#f59e0b' : c.textMuted }} />
                          {advResult.plan.shouldContinue ? t('继续推进', 'Continue') : t('停止推进', 'Stop')}
                          <span className="font-normal" style={{ color: c.textTertiary }}>{advResult.plan.reason}</span>
                        </div>
                        {advResult.plan.nextDirective && (
                          <div className="mt-1.5 text-[10.5px] whitespace-pre-wrap leading-relaxed font-mono" style={{ color: c.textTertiary }}>
                            {advResult.plan.nextDirective}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      {/* 底注：说明自动续跑通道与手动推进的关系 */}
      {items.length > 0 && (
        <div className="px-5 py-2 border-t text-[10px] shrink-0" style={{ borderColor: c.borderLight, color: c.textMuted }}>
          {t(
            'Super 内核每轮会话会自动注入任务上下文与续跑指令；这里的「推进一轮」是人工接管的评估入口。',
            'The Super kernel injects mission context and resume directives automatically; manual advance here is the human-in-the-loop entry.'
          )}
        </div>
      )}
    </div>
  )
}
