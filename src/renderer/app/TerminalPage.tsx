/**
 * TerminalPage —— 网页端真终端（v18.9.1，最高等级交付）。
 *
 * xterm.js 全屏页：serve 端会话式 PTY（script 造伪 tty，零原生依赖）
 *   POST /api/terminal/session           创建会话
 *   GET  /api/terminal/:id/stream?offset SSE 增量输出（断线按 offset 补发）
 *   POST /api/terminal/:id/write         stdin（含 stty 尺寸同步）
 *   DELETE /api/terminal/:id             结束
 *
 * 路由：#/terminal（App.tsx hash 分支，全屏不走 tab 系统）。局域网/云隧道皆可连。
 */
import { useEffect, useRef, useState, useCallback } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { storedUiToken } from '../api'
import '@xterm/xterm/css/xterm.css'

type ConnState = 'connecting' | 'ready' | 'closed'

export default function TerminalPage() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const sessRef = useRef<{ id: string; offset: number; es: EventSource | null } | null>(null)
  const [state, setState] = useState<ConnState>('connecting')
  const [msg, setMsg] = useState('')
  // v18.9.15：挂载 effect（deps=[]）闭包里的 state 永远是首帧值——4 分钟保活
  // 心跳的 state==='ready' 条件恒假（心跳从未发出，服务端 30 分钟空闲必回收，
  // 客户端徽标却还显示「已连接」）；断线也永不回退状态；每个 chunk 还在重复
  // setState('ready')。用 ref 镜像最新值供闭包读取。
  const stateRef = useRef<ConnState>('connecting')
  useEffect(() => { stateRef.current = state }, [state])

  const qs = useCallback(() => {
    const token = storedUiToken()
    return token ? `?t=${encodeURIComponent(token)}` : ''
  }, [])

  useEffect(() => {
    const container = hostRef.current
    if (!container) return
    let disposed = false
    let es: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    let idleTimer: ReturnType<typeof setInterval> | null = null

    const term = new Terminal({
      fontSize: 13,
      fontFamily: '"SF Mono", Menlo, Consolas, monospace',
      cursorBlink: true,
      theme: {
        background: '#0b0b0d',
        foreground: '#d8d8d8',
        cursor: '#2997ff',
        selectionBackground: 'rgba(41,151,255,.3)',
      },
      scrollback: 5000,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    try { fit.fit() } catch {}
    termRef.current = term
    fitRef.current = fit
    term.onData((d) => {
      const s = sessRef.current
      if (s) {
        fetch(`/api/terminal/${s.id}/write${qs()}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: d }),
        }).catch(() => {})
      }
    })

    const onResize = () => {
      // v18.9.9：只做 xterm 自身布局适配。此前窗口 resize 时向 shell 写
      // `stty cols/rows`，但后端是管道式 sh（无真 PTY），stty 必然报
      // "stdin isn't a terminal" 并把错误打进终端输出污染视图（实测）。
      // 管道模式下 cols/rows 只是 xterm 的渲染网格，无需同步给 shell。
      try { fit.fit() } catch {}
    }
    window.addEventListener('resize', onResize)

    const write = (s: string) => { try { term.write(s) } catch {} }

    const setupSession = async () => {
      try {
        const r = await fetch(`/api/terminal/session${qs()}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
        const d = await r.json().catch(() => null)
        if (!r.ok || !d?.id) {
          if (!disposed) { setState('closed'); setMsg(String(d?.error || `创建终端失败（HTTP ${r.status}）`)) }
          return
        }
        // StrictMode 双挂载（或快速退出）：本 effect 的 cleanup 可能已先于 POST 返回执行。
        // 此时刚创建的远端会话无人认领——立即 DELETE，并且绝不写入 sessRef：
        // 否则会覆盖下一次挂载的会话，导致「输入发到 A、输出显示 B」的错乱。
        if (disposed) {
          fetch(`/api/terminal/${encodeURIComponent(String(d.id))}${qs()}`, { method: 'DELETE' }).catch(() => {})
          return
        }
        sessRef.current = { id: String(d.id), offset: 0, es: null }
        connectStream()
      } catch (e) {
        if (!disposed) { setState('closed'); setMsg(String((e as Error)?.message || e)) }
      }
    }

    const connectStream = () => {
      const s = sessRef.current
      if (!s || disposed) return
      setState('connecting')
      es = new EventSource(`/api/terminal/${encodeURIComponent(s.id)}/stream?offset=${s.offset}${qs() ? '&' + qs().slice(1) : ''}`)
      s.es = es
      es.onmessage = (ev) => {
        let d: any = null
        try { d = JSON.parse(ev.data) } catch { return }
        if (d.type === 'data') { s.offset = Number(d.offset) || s.offset; write(String(d.chunk || '')); if (stateRef.current !== 'ready') { setState('ready'); setMsg('') } }
        else if (d.type === 'exit') { setState('closed'); setMsg('会话已结束（shell 退出）'); try { es?.close() } catch {} }
      }
      es.onerror = () => {
        if (disposed) return
        try { es?.close() } catch {}
        if (stateRef.current === 'ready') setState('connecting')
        if (!retry) retry = setTimeout(() => { retry = null; connectStream() }, 3000)
      }
    }

    // PTY 尺寸初始化（首帧渲染后）
    setTimeout(() => onResize(), 300)
    // 空闲保活：每 4 分钟发一个零影响心跳（防 serve 空闲回收/代理断流）
    // v18.9.15：条件读 stateRef（原读冻结的 state 恒为首帧 connecting，心跳从未发出）
    idleTimer = setInterval(() => {
      const s = sessRef.current
      if (s && stateRef.current === 'ready') {
        fetch(`/api/terminal/${s.id}/write${qs()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: '' }) }).catch(() => {})
      }
    }, 240000)

    setupSession()

    return () => {
      disposed = true
      if (retry) { clearTimeout(retry); retry = null }
      if (idleTimer) { clearInterval(idleTimer); idleTimer = null }
      window.removeEventListener('resize', onResize)
      try { es?.close() } catch {}
      const s = sessRef.current
      if (s) { fetch(`/api/terminal/${s.id}${qs()}`, { method: 'DELETE' }).catch(() => {}) }
      try { term.dispose() } catch {}
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="fixed inset-0 flex flex-col" style={{ background: '#0b0b0d', color: 'rgba(255,255,255,.85)' }}>
      <div className="h-11 shrink-0 flex items-center gap-2 px-3" style={{ borderBottom: '1px solid rgba(255,255,255,.1)' }}>
        <span className="text-[12.5px] font-medium">远程终端</span>
        <span className="text-[11px] px-2 py-0.5 rounded-full font-mono" style={{ background: 'rgba(255,255,255,.08)' }}>
          {state === 'ready' ? '已连接' : state === 'connecting' ? '连接中…' : '已结束'}
        </span>
        <span className="flex-1" />
        {msg && <span className="text-[11px]" style={{ color: state === 'ready' ? 'rgba(255,255,255,.6)' : '#e5484d' }}>{msg}</span>}
        <button onClick={() => { history.replaceState(null, '', location.pathname + location.search); window.dispatchEvent(new Event('hashchange')) }}
          className="h-8 px-3 rounded-lg text-[12px]" style={{ border: '1px solid rgba(255,255,255,.16)' }}>退出</button>
      </div>
      <div ref={hostRef} className="flex-1 min-h-0 px-2 py-1" style={{ background: '#0b0b0d' }} />
      {state !== 'ready' && state !== 'connecting' && (
        <div className="absolute inset-0 grid place-items-center pointer-events-none">
          <div className="text-[13px]" style={{ color: 'rgba(255,255,255,.5)' }}>{msg || '终端已结束'}</div>
        </div>
      )}
    </div>
  )
}
