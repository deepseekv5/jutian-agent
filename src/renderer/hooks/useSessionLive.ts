/**
 * useSessionLive —— 跨设备对话接力（v18.9.0）。
 *
 * 同一会话的多端（桌面 + 手机/另一台电脑）实时跟随：任一端发起生成，
 * 服务端把流式事件 fan-out 给该会话的所有订阅者，其余端以「跟随模式」
 * 实时看到进度（正文/思考/工具卡），生成结束后自动拉取持久化结果。
 *
 * 服务端契约（serve.ts /api/sessions/:id/live，SSE）：
 *   { type:'live-start', sid }            开始一轮生成
 *   { type:'live-delta', sid, delta }     正文增量
 *   { type:'live-thinking', sid, delta }  思考增量
 *   { type:'live-tool', sid, toolCall }   工具卡开始/更新（含 status）
 *   { type:'live-end', sid }              生成结束（跟随端据此 re-fetch）
 *   { type:'ping' }                       保活
 *
 * 本端自己发起（selfStreaming）时忽略渲染事件——发起端走 useChat 本地
 * 流式渲染，跟随缓冲只是保底不显示。
 */
import { useEffect, useRef, useState, useCallback } from 'react'
import { storedUiToken } from '../api'

export interface LiveFollowState {
  /** 对端正在生成 */
  active: boolean
  /** 累积正文（50ms 节流刷新） */
  content: string
  /** 累积思考 */
  thinking: string
  /** 工具卡（跟随显示，与发起端同形） */
  toolCalls: any[]
  /** live-end 发生次数——上层据此 re-fetch 持久化消息 */
  endTick: number
}

export function useSessionLive(sessionId: string | undefined, selfStreaming: boolean): LiveFollowState {
  const [active, setActive] = useState(false)
  const [content, setContent] = useState('')
  const [thinking, setThinking] = useState('')
  const [toolCalls, setToolCalls] = useState<any[]>([])
  const [endTick, setEndTick] = useState(0)
  const bufRef = useRef({ content: '', thinking: '' })
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const selfRef = useRef(selfStreaming)
  selfRef.current = selfStreaming

  const flush = useCallback(() => {
    setContent(bufRef.current.content)
    setThinking(bufRef.current.thinking)
  }, [])

  const scheduleFlush = useCallback(() => {
    if (flushTimer.current) return
    flushTimer.current = setTimeout(() => { flushTimer.current = null; flush() }, 50)
  }, [flush])

  useEffect(() => {
    if (!sessionId) { setActive(false); return }
    const token = storedUiToken()
    const url = `/api/sessions/${encodeURIComponent(sessionId)}/live` + (token ? `?t=${encodeURIComponent(token)}` : '')
    let es: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let closed = false

    const connect = () => {
      if (closed) return
      try { es = new EventSource(url) } catch { return }
      es.onmessage = (ev) => {
        let d: any = null
        try { d = JSON.parse(ev.data) } catch { return }
        if (!d || typeof d !== 'object') return
        if (d.sid && d.sid !== sessionId) return
        switch (d.type) {
          case 'live-start':
            setActive(true)
            bufRef.current = { content: '', thinking: '' }
            setToolCalls([])
            setContent(''); setThinking('')
            break
          case 'live-delta':
            if (selfRef.current) return
            bufRef.current.content += String(d.delta || '')
            scheduleFlush()
            break
          case 'live-thinking':
            if (selfRef.current) return
            bufRef.current.thinking += String(d.delta || '')
            scheduleFlush()
            break
          case 'live-tool':
            if (selfRef.current) return
            setToolCalls(prev => {
              const tc = d.toolCall || {}
              const i = prev.findIndex(x => x.id === tc.id)
              if (i >= 0) { const next = [...prev]; next[i] = { ...next[i], ...tc }; return next }
              return [...prev, { ...tc, status: tc.status || 'running' }]
            })
            break
          case 'live-end':
            setActive(false)
            if (!selfRef.current) setEndTick(v => v + 1)
            break
          case 'sessions-changed':
            window.dispatchEvent(new CustomEvent('chat-sessions-changed', { detail: { sessionId } }))
            break
          default:
            break
        }
      }
      es.onerror = () => {
        // 断线退避重连（跟随端是长连接，serve 重启/网络抖动后自愈）
        if (closed) return
        try { es?.close() } catch {}
        es = null
        setActive(false)
        if (!retry) retry = setTimeout(() => { retry = null; connect() }, 4000)
      }
    }
    connect()

    return () => {
      closed = true
      if (retry) { clearTimeout(retry); retry = null }
      if (flushTimer.current) { clearTimeout(flushTimer.current); flushTimer.current = null }
      try { es?.close() } catch {}
    }
  }, [sessionId, scheduleFlush])

  return { active, content, thinking, toolCalls, endTick }
}
