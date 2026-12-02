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

type ConnState = 'precheck' | 'unpaired' | 'vnc-off' | 'need-password' | 'connecting' | 'connected' | 'disconnected' | 'failed'

export default function RemoteDesk() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const rfbRef = useRef<any>(null)
  // 重连定时器句柄：双击「重连」只保留最后一个 connect（配合 doConnect 断旧，双保险）
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [state, setState] = useState<ConnState>('precheck')
  const [scale, setScale] = useState(true)
  const [notice, setNotice] = useState('')
  const [vncPassword, setVncPassword] = useState('')
  const [pwdBusy, setPwdBusy] = useState(false)

  const wsUrl = (() => {
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://'
    const token = storedUiToken()
    return proto + location.host + '/api/devices/vnc' + (token ? `?t=${encodeURIComponent(token)}` : '')
  })()

  const pairHref = (() => {
    // 未配对时的引导：跳配对页并带回跳（host/port 缺省取当前来源）
    const token = storedUiToken()
    if (token) return ''
    const next = encodeURIComponent('#/remote-desk')
    return `${location.origin}${location.pathname}#/pair?host=${encodeURIComponent(location.hostname)}&port=${encodeURIComponent(location.port)}&next=${next}`
  })()

  /** 请求鉴权查询串：远程浏览器带配对 token；桌面 Electron 由 webRequest 注入（返回空） */
  const qs = useCallback(() => {
    const token = storedUiToken()
    return token ? `?t=${encodeURIComponent(token)}` : ''
  }, [])

  const connect = useCallback(() => {
    const container = hostRef.current
    if (!container) return
    setNotice('')
    // v18.9.2 预检三态：先探测 vnc/status——401=未配对（引导配对）、open=false=
    // 主机 VNC 未开（引导开启/一键配置）、open=true 才连 WS。避免盲连得到
    // 无差别的 1006。
    setState('connecting')
    void (async () => {
      // v18.9.3：只有预检明确返回 open=true 才连 WS——401/异常一律不盲连
      // （此前 catch 吞异常后无条件 doConnect，导致未配对时 noVNC 被构造两次 + 1006）
      try {
        const pr = await fetch(`/api/devices/vnc/status${qs()}`)
        if (pr.status === 401) { setState('unpaired'); setNotice(''); return }
        if (!pr.ok) { setState('failed'); setNotice('预检失败：HTTP ' + pr.status); return }
        const d = await pr.json().catch(() => null)
        if (!d?.open) { setState('vnc-off'); setNotice(''); return }
        doConnect()
        return
      } catch (e) {
        setState('failed')
        setNotice('预检异常：' + String((e as Error)?.message || e))
        return
      }
    })()

    function doConnect() {
    try {
      const target = hostRef.current
      if (!target) return
      // v18.9.14：防双实例——快速双击「重连」会排两个 setTimeout(connect)，
      // 各自 new RFB 且 rfbRef 只记最后一个，先建的实例泄漏在 container 上
      // （双画面/双 WS 并存）。新建前必断旧。
      try { rfbRef.current?.disconnect() } catch {}
      rfbRef.current = null
      const rfb = new RFB(target, wsUrl, {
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
        // v18.9.5：不用 window.prompt——手机浏览器多会屏蔽/弱化原生 prompt。
        // 改应用内输入态（renderVncPassword 表单），桌面也可用。
        setState('need-password')
        setNotice('')
      })
      rfb.addEventListener('securityfailure', (e: any) => {
        setState('failed')
        setNotice('VNC 认证失败：' + String(e?.detail?.reason || '密码或加密类型不匹配'))
      })
    } catch (e) {
      setState('failed')
      setNotice('连接失败：' + String((e as Error)?.message || e))
    }
    }
  }, [wsUrl, scale, qs])

  useEffect(() => {
    connect()
    return () => {
      if (reconnectTimerRef.current) { clearTimeout(reconnectTimerRef.current); reconnectTimerRef.current = null }
      try { rfbRef.current?.disconnect() } catch {}
      rfbRef.current = null
    }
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
          {state === 'connected' ? '已连接' : state === 'need-password' ? '等待密码' : state === 'vnc-off' ? 'VNC 未开' : state === 'unpaired' ? '未配对' : state === 'connecting' ? '连接中…' : state === 'failed' ? '失败' : '已断开'}
        </span>
        <div className="flex-1" />
        <button onClick={() => setScale(v => !v)} className="h-8 px-3 rounded-lg text-[12px]" style={{ border: '1px solid rgba(255,255,255,.16)' }}>
          {scale ? '实际像素' : '自适应缩放'}
        </button>
        {state !== 'unpaired' && btn('重连', () => {
          try { rfbRef.current?.disconnect() } catch {}
          if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current)
          reconnectTimerRef.current = setTimeout(connect, 200)
        })}
        {btn('退出', () => { history.replaceState(null, '', location.pathname + location.search); window.dispatchEvent(new Event('hashchange')) })}
      </div>
      <div className="flex-1 relative min-h-0" style={{ background: '#000' }}>
        <div ref={hostRef} className="absolute inset-0" />
        {state !== 'connected' && (
          <div className="absolute inset-0 grid place-items-center px-6">
            <div className="max-w-[460px] text-center space-y-3">
              {/* 未配对：引导先配对（v18.9.2）——比裸 401/1006 有明确出路 */}
              {state === 'unpaired' && (
                <>
                  <div className="text-[15px] font-medium">这台设备还没有与主机配对</div>
                  <div className="text-[12px] leading-relaxed" style={{ color: 'rgba(255,255,255,.6)' }}>
                    配对一次即可长期使用（远程桌面/终端/文件/全部功能）。
                  </div>
                  {pairHref
                    ? <a href={pairHref}>{btn('前往配对', () => { location.href = pairHref }, true)}</a>
                    : <div className="text-[12px]" style={{ color: 'rgba(255,255,255,.6)' }}>请在桌面端「多设备互联」面板生成配对码，并访问 <code>#/pair?host={location.hostname}&port={location.port}</code></div>}
                </>
              )}
              {/* VNC 密码（v18.9.5）：应用内输入，替代手机浏览器会屏蔽的原生 prompt */}
              {state === 'need-password' && (
                <>
                  <div className="text-[15px] font-medium">输入 VNC 密码</div>
                  <div className="text-[12px]" style={{ color: 'rgba(255,255,255,.6)' }}>
                    即主机「一键配置 VNC」时设置的密码（macOS 屏幕共享密码）
                  </div>
                  <div className="flex gap-2 justify-center mt-1">
                    <input type="password" value={vncPassword}
                      onChange={e => setVncPassword(e.target.value)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' && vncPassword && !pwdBusy) {
                          setPwdBusy(true)
                          try { rfbRef.current?.sendCredentials({ password: vncPassword }) } catch {}
                          setPwdBusy(false)
                        }
                      }}
                      placeholder="VNC 密码" autoFocus
                      className="px-3 py-2 rounded-lg text-[13px] outline-none"
                      style={{ background: 'rgba(255,255,255,.1)', border: '1px solid rgba(255,255,255,.2)', color: '#fff', width: 200 }} />
                    <button disabled={!vncPassword || pwdBusy} onClick={() => {
                      setPwdBusy(true)
                      try { rfbRef.current?.sendCredentials({ password: vncPassword }) } catch {}
                      setPwdBusy(false)
                    }} className="px-4 rounded-lg text-[12px] font-medium"
                      style={{ background: vncPassword ? '#2997ff' : 'rgba(255,255,255,.15)', color: '#fff' }}>
                      连接
                    </button>
                  </div>
                </>
              )}
              {/* VNC 未开：明确引导（v18.9.2） */}
              {state === 'vnc-off' && (
                <>
                  <div className="text-[15px] font-medium">主机 VNC 服务未开启（端口 5900）</div>
                  <div className="text-[12px] leading-relaxed text-left rounded-xl p-3" style={{ background: 'rgba(255,255,255,.06)' }}>
                    <div className="font-medium mb-1.5">开启方式：</div>
                    <ol className="list-decimal ml-4 space-y-1.5">
                      <li>macOS：在主机「多设备互联」面板点「一键配置 VNC」（输入管理密码自动完成）</li>
                      <li>macOS 手动：系统设置 → 通用 → 共享 → 屏幕共享</li>
                      <li>Windows 主机：安装 TigerVNC Server</li>
                    </ol>
                  </div>
                </>
              )}
              {/* 其他非就绪态：原文案。v18.9.9：必须排除 need-password——
                  否则密码输入卡与「未连接+排查清单」同时渲染（实测 bug）。 */}
              {state !== 'unpaired' && state !== 'vnc-off' && state !== 'need-password' && (
                <>
                  <div className="text-[15px] font-medium">{state === 'connecting' || state === 'precheck' ? '正在建立连接…' : notice || '未连接'}</div>
                  {state !== 'connecting' && state !== 'precheck' && (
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
                  {state !== 'connecting' && state !== 'precheck' && btn('重试连接', connect, true)}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
