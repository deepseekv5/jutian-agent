import { useEffect, useState } from 'react'
import { useTheme } from '../hooks/useTheme'
import { useLanguage } from '../hooks/useLanguage'
import { APP_VERSION } from '../brand'
import { isMac as platformIsMac } from '../utils/platform'

export type PageType = 'chat' | 'files' | 'terminal' | 'ppt' | 'outputs' | 'skills' | 'code' | 'memory' | 'tasks' | 'qqbot' | 'settings' | 'about' | 'call' | 'kb' | 'diary' | 'employees' | 'employee' | 'group' | 'plugins' | 'newtab' | 'freemodels' | 'persona' | 'legal' | 'research' | 'templates' | 'workflow' | 'snippets' | 'usage' | 'diagnostics' | 'shortcuts' | 'export' | 'backup' | 'todos' | 'compare' | 'extensions' | 'harness' | 'missions' | 'devices' | 'boxplay' | `ext:${string}` | 'docs' | 'gongwen'

export interface WorkTab {
  id: string
  type: PageType
  title: string
  sessionId?: string
  /** employee/group 标签指向的员工或群组 id */
  refId?: string
  /** 覆盖默认图标（员工/群组用专属 svg path） */
  iconPath?: string
}

export const PAGE_META: Record<string, { label: string; labelEn?: string; icon: string }> = {
  boxplay: { label: 'BoxPlay', labelEn: 'BoxPlay', icon: 'M4 5h16v14H4z M4 9h16 M9 9v10' },
  gongwen: { label: '公文写作台', labelEn: 'Official Doc Desk', icon: 'M6 2h9l5 5v15H6V2zm8 1.5V8h4.5M9 12h8M9 15.5h8M9 19h5' },
  chat: { label: '对话', labelEn: 'Chat', icon: 'M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z' },
  files: { label: '文件', labelEn: 'Files', icon: 'M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z' },
  terminal: { label: '终端', labelEn: 'Terminal', icon: 'M8 9l3 3-3 3m5 0h3M4 6a2 2 0 012-2h12a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V6z' },
  ppt: { label: 'PPT', labelEn: 'PPT', icon: 'M3.75 3v11.25A2.25 2.25 0 006 16.5h2.25M3.75 3h-1.5m1.5 0h16.5m0 0h1.5m-1.5 0v11.25A2.25 2.25 0 0118 16.5h-2.25m-7.5 0h7.5m-7.5 0l-1 3m8.5-3l1 3m0 0l.5 1.5m-.5-1.5h-9.5m0 0l-.5 1.5' },
  outputs: { label: '产出', labelEn: 'Outputs', icon: 'M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10' },
  skills: { label: 'Skills', labelEn: 'Skills', icon: 'M11 4a2 2 0 114 0v1a1 1 0 001 1h3a1 1 0 011 1v3a1 1 0 01-1 1h-1a2 2 0 100 4h1a1 1 0 011 1v3a1 1 0 01-1 1h-3a1 1 0 01-1-1v-1a2 2 0 10-4 0v1a1 1 0 01-1 1H7a1 1 0 01-1-1v-3a1 1 0 00-1-1H4a2 2 0 110-4h1a1 1 0 001-1V7a1 1 0 011-1h3a1 1 0 001-1V4z' },
  code: { label: 'Code', labelEn: 'Code', icon: 'M14.25 9.75L16.5 12l-2.25 2.25m-4.5 0L7.5 12l2.25-2.25M6 20.25h12A2.25 2.25 0 0020.25 18V6A2.25 2.25 0 0018 3.75H6A2.25 2.25 0 003.75 6v12A2.25 2.25 0 006 20.25z' },
  memory: { label: '记忆', labelEn: 'Memory', icon: 'M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z' },
  workflow: { label: '工作流', labelEn: 'Workflows', icon: 'M4 6h16M4 12h10M4 18h7' },
  tasks: { label: '任务', labelEn: 'Tasks', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4' },
  qqbot: { label: 'QQ', labelEn: 'QQ', icon: 'M21 11.5a8.38 8.38 0 01-.9 3.8 8.5 8.5 0 01-7.6 4.7 8.38 8.38 0 01-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 01-.9-3.8 8.5 8.5 0 014.7-7.6 8.38 8.38 0 013.8-.9h.5a8.48 8.48 0 018 8v.5z' },
  settings: { label: '设置', labelEn: 'Settings', icon: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z' },
  about: { label: '关于', labelEn: 'About', icon: 'M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z' },
  call: { label: '通话', labelEn: 'Call', icon: 'M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2a1 1 0 011.11-.21 11.36 11.36 0 003.57.57 1 1 0 011 1V20a1 1 0 01-1 1A17 17 0 013 4a1 1 0 011-1h3.5a1 1 0 011 1 11.36 11.36 0 00.57 3.57 1 1 0 01-.21 1.11z' },
  kb: { label: '知识库', labelEn: 'Knowledge', icon: 'M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10M4 7v10l8 4' },
  diary: { label: '日记', labelEn: 'Diary', icon: 'M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253' },
  employees: { label: '集群', labelEn: 'Swarm', icon: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0zm6 3a2 2 0 11-4 0 2 2 0 014 0zM7 10a2 2 0 11-4 0 2 2 0 014 0z' },
  plugins: { label: '插件', labelEn: 'Plugins', icon: 'M12 2l2.4 4.8 5.3.8-3.8 3.7.9 5.3-4.8-2.5-4.8 2.5.9-5.3L4.3 7.6l5.3-.8z' },
  employee: { label: '员工对话', labelEn: 'Employee', icon: 'M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z' },
  group: { label: '群组', labelEn: 'Group', icon: 'M18 18.72a9.094 9.094 0 003.741-.479 3 3 0 00-4.682-2.72m.94 3.198l.001.031c0 .225-.012.447-.037.666A11.944 11.944 0 0112 21c-2.17 0-4.207-.576-5.963-1.584A6.062 6.062 0 016 18.719m12 0a5.971 5.971 0 00-.941-3.197m0 0A5.995 5.995 0 0012 12.75a5.995 5.995 0 00-5.058 2.772m0 0a3 3 0 00-4.681 2.72 8.986 8.986 0 003.74.477m.94-3.197a5.971 5.971 0 00-.94 3.197M15 6.75a3 3 0 11-6 0 3 3 0 016 0zm6 3a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0zm-13.5 0a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0z' },
  legal: { label: '协议', labelEn: 'Legal', icon: 'M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253' },
  persona: { label: 'AI 角色', labelEn: 'AI Roles', icon: 'M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z' },
  research: { label: '调研', labelEn: 'Research', icon: 'M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z' },
  templates: { label: '模板库', labelEn: 'Templates', icon: 'M4 5a2 2 0 012-2h3l2 2h7a2 2 0 012 2v12a2 2 0 01-2 2H6a2 2 0 01-2-2V5z' },
  snippets: { label: '片段库', labelEn: 'Snippets', icon: 'M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4' },
  usage: { label: '用量', labelEn: 'Usage', icon: 'M3 3v18h18M7 14l4-4 3 3 4-6' },
  diagnostics: { label: '诊断', labelEn: 'Diagnostics', icon: 'M9 12h6m-3-3v6m-7 4h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z' },
  shortcuts: { label: '快捷键', labelEn: 'Shortcuts', icon: 'M3 6a2 2 0 012-2h14a2 2 0 012 2v12a2 2 0 01-2 2H5a2 2 0 01-2-2V6zm4 4h.01M11 10h.01M15 10h.01M7 14h10' },
  export: { label: '导出', labelEn: 'Export', icon: 'M12 10v6m0 0l-3-3m3 3l3-3M3 17V7a2 2 0 012-2h6l2 2h6a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2z' },
  backup: { label: '备份', labelEn: 'Backup', icon: 'M7 16a4 4 0 01-.88-7.9A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v8' },
  todos: { label: '待办', labelEn: 'Todos', icon: 'M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4' },
  missions: { label: '长任务', labelEn: 'Missions', icon: 'M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-6 0a3 3 0 11-6 0 3 3 0 016 0zm-3 0h.01' },
  devices: { label: '多设备', labelEn: 'Devices', icon: 'M3 5h11v8H3V5zm5.5 8v2.5M6 15.5h5M16.5 4.5h4.5a1 1 0 011 1v13a1 1 0 01-1 1h-4.5a1 1 0 01-1-1v-13a1 1 0 011-1z' },
  compare: { label: '模型对比', labelEn: 'Compare', icon: 'M9 5H7a2 2 0 00-2 2v10a2 2 0 002 2h2m8-14h2a2 2 0 012 2v10a2 2 0 01-2 2h-2m-6-6h6' },
  newtab: { label: '新建标签页', labelEn: 'New Tab', icon: 'M12 4v16m8-8H4' },
  freemodels: { label: '免费模型', labelEn: 'Free AI', icon: 'M12 3l1.9 5.6L20 10l-5.1 2.4L16 18l-4-3-4 3 1.1-5.6L4 10l6.1-1.4L12 3z' },
  docs: { label: '使用文档', labelEn: 'Docs', icon: 'M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253' },
  extensions: { label: '扩展', labelEn: 'Extensions', icon: 'M4 5a2 2 0 012-2h4l2 2h6a2 2 0 012 2v3H4V5zm0 5h16v9a2 2 0 01-2 2H6a2 2 0 01-2-2v-9z' },
  harness: { label: 'Harness', labelEn: 'Harness', icon: 'M4 4h6v6H4V4zm10 0h6v6h-6V4zM4 14h6v6H4v-6zm10 0h6v6h-6v-6z' },
}

/** 扩展页缺省图标：拼图 SVG 路径（emoji 不是合法 path data，渲染为空白） */
const EXT_FALLBACK_ICON = 'M10.5 3.5a1.75 1.75 0 013.5 0V5H18a1 1 0 011 1v4h-1.5a1.75 1.75 0 000 3.5H19V18a1 1 0 01-1 1h-4v-1.5a1.75 1.75 0 00-3.5 0V19H6a1 1 0 01-1-1v-4H3.5a1.75 1.75 0 000-3.5H5V6a1 1 0 011-1h4.5V3.5z'

/** 动态注册扩展页面（v14.11）：渲染层拉到 active 扩展后写入 PAGE_META，
 *  TabBar/NewTabPage/FestivalHome 的所有 PAGE_META[...] 索引点自动兼容。
 *  扩展自带的 icon 可能是 emoji/文字——不是合法 SVG path data 就回退到拼图图标。 */
export function registerExtMeta(type: string, label: string, icon?: string) {
  const valid = !!icon && /^[MmHhVvLlCcSsQqTtAaZz0-9,.\s-]+$/.test(icon) && /[MmHhVvLlCcSsQqTtAaZz]/.test(icon)
  PAGE_META[type] = { label, labelEn: label, icon: valid ? icon! : EXT_FALLBACK_ICON }
}
export function unregisterExtMeta(type: string) { delete PAGE_META[type] }
export function getAllExtMetaKeys(): string[] { return Object.keys(PAGE_META).filter(k => k.startsWith('ext:')) }

// 单实例标签：重复点击聚焦已开的那个，不再堆积副本。
// v18.9.15 补漏：devices（实测连点 4 次堆出 4 个多设备标签）与一批无
// per-instance 上下文的纯功能面板——它们与 ppt/settings 同性质，多开无意义。
// files/terminal 刻意不在此列（多文件视图/多 shell 有真实多开场景）。
export const SINGLE_INSTANCE: PageType[] = ['ppt', 'outputs', 'skills', 'code', 'extensions', 'harness', 'memory', 'tasks', 'qqbot', 'settings', 'about', 'call', 'kb', 'diary', 'employees', 'plugins', 'newtab', 'freemodels', 'persona', 'legal', 'research', 'docs', 'gongwen', 'devices', 'boxplay', 'templates', 'workflow', 'snippets', 'usage', 'diagnostics', 'shortcuts', 'export', 'backup', 'todos', 'compare', 'missions']

interface Props {
  tabs: WorkTab[]
  activeTabId: string
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onOpenType: (type: PageType) => void
  toolServerOk: boolean | null
  onOpenSettings: () => void
  onOpenWorkDir?: () => void
  workingSessionIds?: Set<string>
  /** 手机布局：显示菜单按钮（打开会话抽屉），并收紧内边距 */
  isMobile?: boolean
  onToggleSidebar?: () => void
}

export default function TabBar({ tabs, activeTabId, onSelect, onClose, onOpenType, toolServerOk, onOpenSettings, onOpenWorkDir, workingSessionIds, isMobile, onToggleSidebar }: Props) {
  const { c } = useTheme()
  const { lang } = useLanguage()
  const isMac = platformIsMac()
  // 氛围模式状态（App.tsx 渲染光晕层，此处只维护开关）
  const [ambient, setAmbient] = useState(() => localStorage.getItem('lyclaw_ambient') === '1')
  useEffect(() => {
    const h = () => setAmbient(localStorage.getItem('lyclaw_ambient') === '1')
    window.addEventListener('ambient-changed', h)
    return () => window.removeEventListener('ambient-changed', h)
  }, [])
  // v18.9.15：激活的标签滚入视野——标签多时新开的 tab 常被挤出可视区
  // （实测堆积后连「+新建标签页」都点不到），切换/新开后自动跟上。
  useEffect(() => {
    const el = document.querySelector('.tab-strip [data-active="1"]')
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeTabId, tabs.length])
  return (
    <div className="jt-in-top h-10 flex items-center shrink-0 border-b px-2 gap-1 glass titlebar-drag" style={{ borderColor: c.border, paddingLeft: isMac && !isMobile ? 14 : 8 }}>
      {/* 手机：会话抽屉入口 */}
      {isMobile && (
        <button onClick={onToggleSidebar}
          className="w-8 h-8 shrink-0 rounded-lg flex items-center justify-center titlebar-nodrag"
          style={{ color: c.textSecondary }} aria-label="会话列表">
          <svg className="w-4.5 h-4.5" width="18" height="18" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
      )}
      {/* 标签条：窄屏横向滚动（隐藏滚动条） */}
      <div className="tab-strip flex-1 flex items-center gap-1 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
        {tabs.map(tab => {
          const active = tab.id === activeTabId
          const meta = PAGE_META[tab.type] || { label: "扩展", icon: EXT_FALLBACK_ICON }
          const isWorking = !!(tab.sessionId && workingSessionIds?.has(tab.sessionId))
          return (
            <div key={tab.id}
              onClick={() => onSelect(tab.id)}
              onMouseDown={e => { if (e.button === 1) { e.preventDefault(); onClose(tab.id) } }}
              onAuxClick={e => { if (e.button === 1) { e.preventDefault(); onClose(tab.id) } }}
              data-active={active ? '1' : undefined}
              title={`${tab.title}${tabs.length > 1 ? '（中键关闭）' : ''}`}
              className="group relative flex items-center gap-2 px-2.5 h-7 rounded-lg cursor-pointer transition-colors shrink-0 max-w-[148px] titlebar-nodrag"
              style={{
                background: active ? c.surfaceActive : 'transparent',
                color: active ? c.textHead : c.textTertiary,
              }}
              onMouseEnter={e => { if (!active) e.currentTarget.style.background = c.surfaceHover }}
              onMouseLeave={e => { if (!active) e.currentTarget.style.background = 'transparent' }}>
              {isWorking ? (
                <svg className="w-3.5 h-3.5 shrink-0 animate-spin" viewBox="0 0 24 24" fill="none" style={{ color: c.accent }}>
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-90" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
              ) : (
                <svg className="w-3.5 h-3.5 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
                  <path strokeLinecap="round" strokeLinejoin="round" d={tab.iconPath || meta.icon} />
                </svg>
              )}
              <span className="text-[12px] font-normal truncate">{lang === 'en' && !tab.sessionId && !tab.refId && meta.labelEn ? meta.labelEn : tab.title}</span>
              {active && <span className="absolute left-2.5 right-2.5 -bottom-[5px] h-[2px] rounded-full" style={{ background: c.accent }} />}
              {tabs.length > 1 && (
                <button
                  onClick={e => { e.stopPropagation(); onClose(tab.id) }}
                  className="w-4 h-4 rounded flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity shrink-0"
                  style={{ color: c.textTertiary }}
                  onMouseEnter={e => { e.currentTarget.style.background = c.surfaceHover }}
                  onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}>
                  <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              )}
            </div>
          )
        })}

        <button
          onClick={() => onOpenType('newtab')}
          className="w-7 h-7 ml-0.5 rounded-lg flex items-center justify-center transition-colors shrink-0 titlebar-nodrag"
          style={{ color: c.textTertiary }}
          onMouseEnter={e => { e.currentTarget.style.background = c.surfaceHover }}
          onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}
          title="新建标签页" aria-label="新建标签页">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
          </svg>
        </button>
      </div>

      {/* 右侧状态区 */}
      <div className="flex items-center gap-1 shrink-0 titlebar-nodrag">

        {/* 版本芯片 */}
        {/* 氛围模式：全屏氛围光晕（再点一次关闭，Esc 也可退出） */}
        <button
          onClick={() => {
            const next = localStorage.getItem('lyclaw_ambient') !== '1'
            try { localStorage.setItem('lyclaw_ambient', next ? '1' : '0') } catch {}
            window.dispatchEvent(new Event('ambient-changed'))
          }}
          className="h-7 px-2 rounded-lg flex items-center gap-1 text-[11px] font-medium transition-colors jt-top-light"
          style={{ color: ambient ? c.accent : c.textTertiary, background: ambient ? `${c.accent}14` : 'transparent' }}
          onMouseEnter={e => { if (!ambient) e.currentTarget.style.background = c.surfaceHover }}
          onMouseLeave={e => { if (!ambient) e.currentTarget.style.background = 'transparent' }}
          title="氛围模式：全屏氛围光晕">
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
          </svg>
          氛围
        </button>

        {onOpenWorkDir && (
          <button onClick={onOpenWorkDir} className="btn-icon jt-top-light" title="打开工作目录" aria-label="打开工作目录">
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
            </svg>
          </button>
        )}
        <div className="flex items-center px-1" title={toolServerOk === null ? '连接中' : toolServerOk ? '服务在线' : '服务离线'}>
          <div className="w-2 h-2 rounded-full" style={{ background: toolServerOk === null ? c.toolWarn : toolServerOk ? c.toolOk : c.toolErr }} />
        </div>
        <button onClick={() => onOpenType('call')} className="btn-icon jt-top-light" title="语音通话（打电话模式）" aria-label="语音通话">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2a1 1 0 011.11-.21 11.36 11.36 0 003.57.57 1 1 0 011 1V20a1 1 0 01-1 1A17 17 0 013 4a1 1 0 011-1h3.5a1 1 0 011 1 11.36 11.36 0 00.57 3.57 1 1 0 01-.21 1.11z" />
          </svg>
        </button>
        <button onClick={onOpenSettings} className="btn-icon" title="设置" aria-label="设置">
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.6}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
        </button>
      </div>
    </div>
  )
}
