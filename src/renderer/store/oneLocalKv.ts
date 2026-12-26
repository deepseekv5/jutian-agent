/**
 * jtagent one — localStorage 白名单同步桥（v19.3.0）
 *
 * 后端同步引擎管 DB 与文件；界面偏好（液态玻璃、片段、自定义提供商等）存在
 * localStorage，由本桥在登录 jtagent one 后与后端 localkv 域双向同步：
 *   - 本地变化 → POST /api/jtagent-one/localkv（后端 markDirty 触发合并）
 *   - 云端合并结果 → GET 后写回 localStorage，并派发对应刷新事件
 */
import { fetchCompat } from '../api'

/** 参与同步的 localStorage 键（白名单；其余键保持本机） */
const SYNC_KEYS = [
  'visual-settings', 'snippets', 'lyclaw_custom_providers', 'lyclaw_quick_commands',
  'lyclaw_font_size', 'lyclaw_editor_font', 'lyclaw_chat_mode', 'lyclaw_chat_wide',
  'lyclaw_thinking', 'lyclaw_session_colors', 'lyclaw_starred', 'harness-disabled-tools',
  'lyclaw_kb_on', 'lyclaw_side_panel_tab', 'lyclaw_side_panel', 'lyclaw_rail_nav', 'lyclaw_rail_pins',
]

function collectLocal(): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    for (const k of SYNC_KEYS) {
      const v = localStorage.getItem(k)
      if (v !== null) out[k] = v
    }
  } catch { /* ignore */ }
  return out
}

let lastPosted = ''
let timer: ReturnType<typeof setInterval> | null = null

async function tick(): Promise<void> {
  try {
    const sr = await fetchCompat('/api/jtagent-one/status')
    const st = await sr.json()
    if (!st || !st.loggedIn || !st.hasAccount || st.autoSync === false) return

    // 1) 本地变化 → 推给后端
    const local = collectLocal()
    const sig = JSON.stringify(local)
    if (sig !== lastPosted) {
      lastPosted = sig
      await fetchCompat('/api/jtagent-one/localkv', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kv: local }),
      }).catch(() => {})
    }

    // 2) 云端合并结果 → 写回 localStorage
    const r = await fetchCompat('/api/jtagent-one/localkv')
    const j = await r.json()
    const remote: Record<string, string> = (j && j.v) || {}
    let applied = 0
    for (const [k, v] of Object.entries(remote)) {
      try {
        if (localStorage.getItem(k) !== v) { localStorage.setItem(k, v); applied++ }
      } catch { /* ignore */ }
    }
    if (applied > 0) {
      try { window.dispatchEvent(new Event('visual-changed')) } catch { /* ignore */ }
      try { window.dispatchEvent(new Event('snippets-updated')) } catch { /* ignore */ }
      try { window.dispatchEvent(new CustomEvent('jtagent-one-kv-applied', { detail: { applied } })) } catch { /* ignore */ }
    }
  } catch { /* 后端不可用 / 未登录时静默 */ }
}

/** 启动桥（App 挂载时调一次），返回清理函数 */
export function startOneLocalKvBridge(): () => void {
  if (timer) return () => {}
  // 启动稍晚一点，避免和首屏渲染抢主线程
  const first = setTimeout(() => { void tick() }, 8000)
  timer = setInterval(() => { void tick() }, 30000)
  return () => {
    clearTimeout(first)
    if (timer) { clearInterval(timer); timer = null }
  }
}
