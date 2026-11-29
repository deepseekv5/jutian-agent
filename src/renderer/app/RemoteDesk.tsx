/**
 * RemoteDesk —— 网页端远程桌面（v18.9.0）。
 *
 * noVNC (RFB) 直连本机 serve 的 WS 桥：`/api/devices/vnc` 由 serve.cjs 把
 * WebSocket 双向桥接到主机的 VNC 服务（macOS 屏幕共享 5900 / Windows 侧引导
 * 安装 VNC server）。配合 Cloudflare 免费隧道即可在任意浏览器上远程控制
 * 装有巨天 agent 的这台电脑（隧道透传 WebSocket）。
 *
 * 路由：`#/remote-desk`（App.tsx hash 分支，全屏页不走 tab 系统）。
 */
import { useEffect, useRef, useState, useCallback } from 'react'
import RFB from '@novnc/novnc'
import { storedUiToken } from '../api'

type ConnState = 'connecting' | 'connected' | 'disconnected' | 'failed'

export default function RemoteDesk() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const rfbRef = useRef<any>(null)
  const [state, setState] = useState<ConnState>('connecting')
  const [scale, setScale] = useState(true)
  const [notice, setNotice] = useState('')

  const wsUrl = (() => {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://'
    const token = storedUiToken()
    return proto + location.host + '/api/devices/vnc' + (token ? `?t=${encodeURIComponent(token)}` : '')
  })()

  const connect = useCallback(() => {
    const container = hostRef.current
    if (!container) return
    setNotice('')
    setState('connecting')
    try {
      const rfb = new RFB(container, wsUrl, {
        shared: true,
        // 凭据走 URL token 已过 serve 门卫；VNC 认证（macOS 屏幕共享密码）由 RFB 弹窗处理
      })
      rfbRef.current = rfb
      rfb.scaleViewport = scale
      rfb.resizeSession = false
      rfb.background = 'transparent'
      rfb.addEventListener('connect', () => setState('connected'))
      rfb.addEventListener('disconnect', (e: any) => {
        setState('disconnected')
        const reason = e?.detail?.clean ? '已断开' : '连接中断：' + String(e?.detail?.reason || '未知原因')
        setNotice(reason)
      })
      rfb.addEventListener('credentialsrequired', () => {
        const pass = window.prompt('请输入主机的 VNC 密码（macOS：系统设置 → 通用 → 共享 → 屏幕共享里设置的密码）')
        if (pass) rfb.sendCredentials({ password: pass })
      })
      rfb.addEventListener('securityfailure', (e: any) => {
        setState('failed')
        setNotice('VNC 认证失败：' + String(e?.detail?.reason || '密码或加密类型不匹配'))
      })
    } catch (e) {
      setState('failed')
      setNotice('连接失败：' + String((e as Error)?.message || e))
    }
  }, [wsUrl, scale])

  useEffect(() => {
    connect()
    return () => { try { rfbRef.current?.disconnect() } catch {} rfbRef.current = null }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => { if (rfbRef.current) { try { rfbRef.current.scaleViewport = scale } catch {} } }, [scale])

  const btn = (label: string, onClick: () => void, primary?: boolean) => (
    <button onClick={onClick}
      className="h-8 px-3 rounded-lg text-[12px] font-medium transition-colors"
      style={primary ? { background: 'var(--jt-ink)', color: 'var(--jt-paper)' } : { border: '1px solid rgba(255,255,255,.16)', color: 'rgba(255,255,255,.8)' }}>
      {label}
    </button>
  )

  return (
    <div className="fixed inset-0 flex flex-col" style={{ background: '#0b0b0d', color: 'rgba(255,255,255,.85)' }}>
      <div className="h-11 shrink-0 flex items-center gap-2 px-3" style={{ borderBottom: '1px solid rgba(255,255,255,.1)' }}>
        <span className="text-[12.5px] font-medium">远程桌面</span>
        <span className="text-[11px] px-2 py-0.5 rounded-full font-mono" style={{ background: 'rgba(255,255,255,.08)' }}>
          {state === 'connected' ? '已连接' : state === 'connecting' ? '连接中…' : state === 'failed' ? '失败' : '已断开'}
        </span>
        <div className="flex-1" />
        <button onClick={() => setScale(v => !v)} className="h-8 px-3 rounded-lg text-[12px]" style={{ border: '1px solid rgba(255,255,255,.16)' }}>
          {scale ? '实际像素' : '自适应缩放'}
        </button>
        {btn('重连', () => { try { rfbRef.current?.disconnect() } catch {}; setTimeout(connect, 200) })}
        {btn('退出', () => { history.replaceState(null, '', location.pathname + location.search); window.dispatchEvent(new Event('hashchange')) })}
      </div>
      <div className="flex-1 relative min-h-0" style={{ background: '#000' }}>
        <div ref={hostRef} className="absolute inset-0" />
        {state !== 'connected' && (
          <div className="absolute inset-0 grid place-items-center px-6">
            <div className="max-w-[460px] text-center space-y-3">
              <div className="text-[15px] font-medium">{state === 'connecting' ? '正在建立连接…' : notice || '未连接'}</div>
              {state !== 'connecting' && (
                <div className="text-[12px] leading-relaxed text-left rounded-xl p-3" style={{ background: 'rgba(255,255,255,.06)' }}>
                  <div className="font-medium mb-1.5">排查清单：</div>
                  <ol className="list-decimal ml-4 space-y-1.5">
                    <li>主机开启屏幕共享：macOS「系统设置 → 通用 → 共享 → 屏幕共享」（VNC 端口 5900）</li>
                    <li>Windows 主机：安装 TigerVNC Server 或同类 VNC 服务</li>
                    <li>若弹出认证框，输入主机屏幕共享里设置的 VNC 密码</li>
                    <li>通过隧道访问时确认主机端已启动云隧道（面板「云隧道」区块）</li>
                  </ol>
                </div>
              )}
              {state !== 'connecting' && btn('重试连接', connect, true)}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
