/**
 * 迅驰引擎运行时（Centrino Engine, Beta）。
 *
 * 只做一件事：在「界面正在动」的窗口期给 <html> 挂 data-turbo-active="1"，
 * 静止 150ms 后摘掉。CSS 侧据此在活动期暂关最贵的实时模糊（backdrop-filter），
 * 静止即恢复完整玻璃——观感基本不变，滚动/动画/流式时流畅度大幅提升。
 *
 * 活动信号：用户滚动/滚轮/触摸、工具起草事件(chat-tool-draft)、
 * 流式 chunk（useChat 的 scheduleFlush 直接调 markTurboActive）。
 * 空闲去抖，自身开销极低（几个 passive 监听 + 一个 timer）。
 */
import { loadTurbo } from '../store/turbo'

const ACTIVE_ATTR = 'data-turbo-active'
const IDLE_MS = 150

let started = false
let idleTimer: ReturnType<typeof setTimeout> | null = null
let offFns: Array<() => void> = []

/** 迅驰引擎是否正处于活动期（供 useChat 节流等读取） */
export function isTurboActive(): boolean {
  return document.documentElement.getAttribute(ACTIVE_ATTR) === '1'
}

/** 迅驰引擎是否已开启 */
export function isTurboOn(): boolean {
  return loadTurbo() || document.documentElement.getAttribute('data-turbo') === '1'
}

/** 主动标记一次活动（流式 chunk 等 JS 侧事件调用，避免新增全局事件） */
export function markTurboActive(): void {
  markActive()
}

function markActive(): void {
  if (!isTurboOn()) return
  document.documentElement.setAttribute(ACTIVE_ATTR, '1')
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    document.documentElement.removeAttribute(ACTIVE_ATTR)
    idleTimer = null
  }, IDLE_MS)
}

/**
 * 启动引擎（App 挂载时调一次，重复调用无副作用）。
 * 返回清理函数（卸载时移除所有监听）。
 */
export function startTurboEngine(): () => void {
  if (started) return () => {}
  started = true
  const root = document.documentElement
  const add = (target: EventTarget, type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
    target.addEventListener(type, fn, opts)
    offFns.push(() => target.removeEventListener(type, fn, opts))
  }
  // passive 滚动监听，不阻塞主线程
  add(window, 'scroll', markActive, { passive: true } as AddEventListenerOptions)
  add(window, 'wheel', markActive, { passive: true } as AddEventListenerOptions)
  add(window, 'touchstart', markActive, { passive: true } as AddEventListenerOptions)
  add(window, 'chat-tool-draft', markActive)
  add(window, 'turbo-changed', () => {
    if (!isTurboOn()) { if (idleTimer) clearTimeout(idleTimer); idleTimer = null; root.removeAttribute(ACTIVE_ATTR) }
  })
  return () => {
    for (const off of offFns) off()
    offFns = []
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
    root.removeAttribute(ACTIVE_ATTR)
    started = false
  }
}
