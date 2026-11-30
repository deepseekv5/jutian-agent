/**
 * fetch 鉴权兜底（v18.9.5）——全平台全系统一致性修复。
 *
 * 背景：桌面端靠 Electron webRequest 给每个请求注入 X-App-Token，所以很多
 * 面板/快捷操作用了原生 fetch('/api/...')；但手机/另一台电脑靠 localStorage
 * 的配对 token（jt_ui），webRequest 不存在——这些裸调用全部 401，表现为
 * 「其他设备上偶尔报错」（切内核、全局搜索、扩展、欢迎页统计等）。
 *
 * 方案：在 renderer 入口对**同源 /api/ 请求**做全局兜底——若请求没有显式
 * 鉴权头且本地有配对 token，就补 X-App-Token + X-Remote-Token。 Electron 下
 * storedUiToken() 恒返回空（零影响，仍走 webRequest）；外部 URL / 非 API
 * 请求完全不碰。调用方显式传的头优先，绝不覆盖。
 */
import { storedUiToken, UI_TOKEN_STORAGE_KEY } from '../api'

export function installFetchAuthFallback(): void {
  if (typeof window === 'undefined' || (window as any).__jtFetchAuthPatched) return
  ;(window as any).__jtFetchAuthPatched = true
  const native = window.fetch.bind(window)
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    try {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
      const isSameOriginApi = /^\/api\//.test(url) || (typeof location !== 'undefined' && url.startsWith(location.origin + '/api/'))
      if (!isSameOriginApi) return native(input, init)
      const token = storedUiToken()
      if (!token) return native(input, init)
      const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined))
      if (!headers.has('X-App-Token') && !headers.has('x-app-token')) headers.set('X-App-Token', token)
      if (!headers.has('X-Remote-Token') && !headers.has('x-remote-token')) headers.set('X-Remote-Token', token)
      return native(input, { ...(init || {}), headers })
    } catch {
      return native(input, init)
    }
  }
  // 便于排查：暴露 token 键名（不暴露值）
  ;(window as any).__jtUiTokenKey = UI_TOKEN_STORAGE_KEY
}
