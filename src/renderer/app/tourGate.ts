/**
 * tourGate —— 新手引导的门槛判断（v18.7.0 从 OnboardingTour.tsx 拆出）
 *
 * App.tsx 此前 `import { shouldShowTour } from './OnboardingTour'`（具名静态导入）
 * 会把 OnboardingTour 组件整个并进首屏 chunk，让同文件里的
 * `lazy(() => import('./OnboardingTour'))` 形同虚设。
 * 把 3 个纯 localStorage 辅助函数独立成这个小模块：App 首屏只引这里，
 * 引导组件本体（163 行 + 步骤表）真正留在 lazy chunk 里。
 */
export const TOUR_KEY = 'lyclaw_tour_done'

export function shouldShowTour(): boolean {
  try { return localStorage.getItem(TOUR_KEY) !== '1' } catch { return false }
}

export function markTourDone(): void {
  try { localStorage.setItem(TOUR_KEY, '1') } catch {}
}
