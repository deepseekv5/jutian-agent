/**
 * 迅驰引擎（Centrino Engine, Beta）——全局性能模式的持久化开关。
 *
 * 单一开关源：<html data-turbo="1">。CSS 与 JS 都读这个 attribute，
 * 一处写入、全局联动，不搞分散状态。默认关闭（Beta，用户主动开启）。
 *
 * 复刻 visual.ts 的 saveVisualSettings 模式：localStorage 持久化 +
 * 同步写 dataset + 派发 turbo-changed 事件（主界面/各处 effect 订阅实时生效）。
 */
const KEY = 'turbo-engine'

/** 迅驰引擎是否开启（默认关闭，Beta 需用户主动开启） */
export function loadTurbo(): boolean {
  try { return localStorage.getItem(KEY) === '1' } catch { return false }
}

/** 开启/关闭迅驰引擎，同步 dataset 并广播 */
export function saveTurbo(on: boolean): void {
  try {
    if (on) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch { /* 隐私模式下 localStorage 不可写，忽略 */ }
  applyTurboDataset(on)
  window.dispatchEvent(new Event('turbo-changed'))
}

/** 把开关状态写到 <html>（App 启动时、设置变更时都调它） */
export function applyTurboDataset(on: boolean): void {
  const root = document.documentElement
  if (on) root.setAttribute('data-turbo', '1')
  else {
    root.removeAttribute('data-turbo')
    root.removeAttribute('data-turbo-active')
  }
}
