/**
 * vendor-markdown 三件套懒加载（v18.9.15）
 *
 * react-markdown + remark-gfm + rehype-highlight 同属 vite manualChunks 的
 * vendor-markdown（342KB / 104KB gzip）。首屏静态链上只要有一个静态 import，
 * index.html 就会 modulepreload 整包——而首屏（工作台 / 会话列表）根本不渲染
 * 任何 markdown。这里做模块级单例动态导入 + 订阅广播：首帧以纯文本兜底，
 * 导入完成后各订阅组件自动补渲染为富文本（本地 ~15ms，几乎无感）。
 *
 * 只有入口静态链上的文件（MessageBubble / ChatSidePanel / ChatHome）需要走这里；
 * lazy 面板内的静态引用随面板 chunk 按需加载，不占首屏，保持原样。
 */
import { useEffect, useState } from 'react'

export type MdMods = {
  ReactMarkdown: typeof import('react-markdown').default
  remarkGfm: typeof import('remark-gfm').default
  rehypeHighlight: typeof import('rehype-highlight').default
}

let mods: MdMods | null = null
let loading: Promise<void> | null = null
const listeners = new Set<(m: MdMods | null) => void>()

export function loadMdMods(cb: (m: MdMods | null) => void): void {
  if (mods) { cb(mods); return }
  listeners.add(cb)
  if (!loading) {
    loading = Promise.all([
      import('react-markdown'),
      import('remark-gfm'),
      import('rehype-highlight'),
    ]).then(([rm, gfm, hl]) => {
      mods = { ReactMarkdown: rm.default, remarkGfm: gfm.default, rehypeHighlight: hl.default }
      listeners.forEach(f => f(mods))
      listeners.clear()
    }).catch((e) => {
      // 失败允许下次挂载重试（loading 置空）；当前帧以纯文本兜底
      loading = null
      console.error('[md] react-markdown 三件套加载失败:', e)
      listeners.forEach(f => f(null))
      listeners.clear()
    })
  }
}

/** 组件内订阅：已加载则同步返回；否则后台加载完成后 setState 触发补渲染 */
export function useMdMods(): MdMods | null {
  const [m, setM] = useState<MdMods | null>(mods)
  useEffect(() => {
    if (m) return
    let alive = true
    loadMdMods(mod => { if (alive) setM(mod) })
    return () => { alive = false }
  }, [m])
  return m
}
