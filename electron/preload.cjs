const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  isElectron: true,

  // ─── 导出 PDF（v14）───
  exportPdf: (html, defaultName) => ipcRenderer.invoke('export-pdf', { html, defaultName }),

  // ─── 应用内自更新(v8.1)───
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateApply: (asarUrl) => ipcRenderer.invoke('update-apply', asarUrl),
  updateCancel: () => ipcRenderer.invoke('update-cancel'),
  updateRestart: () => ipcRenderer.invoke('update-restart'),
  quitApp: () => ipcRenderer.invoke('app-quit'),
  onUpdateReady: (callback) => ipcRenderer.on('update-ready', () => callback()),
  onUpdateProgress: (callback) => {
    ipcRenderer.on('update-progress', (_event, p) => callback(p))
  },

  // ─── 原生菜单动作（v16.6.0）：macOS 顶栏菜单（设置 Cmd+, / 新建对话 / 模式切换 / 命令面板）转发渲染层 ───
  // v18.7.0：返回退订函数（与 onStartCall/onScreenshot 同款约定），渲染层 effect 可正确清理，
  // 否则 React.StrictMode 双挂载会重复注册监听
  onMenuAction: (callback) => {
    const h = (_e, action) => callback(action)
    ipcRenderer.on('menu-action', h)
    return () => ipcRenderer.removeListener('menu-action', h)
  },

  // Loading page status listeners
  onStatus: (callback) => {
    ipcRenderer.on('status-update', (_event, msg) => callback(msg))
  },
  onReady: (callback) => {
    // 回调带上应用地址（含每次启动生成的访问令牌）
    ipcRenderer.on('ready', (_e, appUrl) => callback(appUrl || ''))
  },
  onError: (callback) => {
    ipcRenderer.on('error', (_event, msg) => callback(msg))
  },
  retry: () => {
    ipcRenderer.send('retry')
  },

  // File access API
  getFileAccess: () => ipcRenderer.invoke('get-file-access'),
  setFileAccess: (lock, dirs) => ipcRenderer.invoke('set-file-access', lock, dirs),
  setShellAccess: (enabled) => ipcRenderer.invoke('set-shell-access', enabled),
  revealPath: (dir) => ipcRenderer.invoke('reveal-path', dir),
  openFolderDialog: () => ipcRenderer.invoke('open-folder-dialog'),
  openFileDialog: () => ipcRenderer.invoke('open-file-dialog'),

  // Auto launch at login
  setAutoLaunch: (enabled) => ipcRenderer.invoke('set-auto-launch', enabled),
  getAutoLaunch: () => ipcRenderer.invoke('get-auto-launch'),

  onStartCall: (cb) => { const h = () => cb(); ipcRenderer.on('open-call-tab', h); return () => ipcRenderer.removeListener('open-call-tab', h) },
  // 托盘「新建对话」
  onTrayNewChat: (cb) => { const h = () => cb(); ipcRenderer.on('tray-new-chat', h); return () => ipcRenderer.removeListener('tray-new-chat', h) },
  onTrayOpen: (cb) => { const h = (e, page) => cb(page); ipcRenderer.on('tray-open', h); return () => ipcRenderer.removeListener('tray-open', h) },
  // 窗口置顶
  setAlwaysOnTop: (enabled) => ipcRenderer.invoke('set-always-on-top', enabled),
  getAlwaysOnTop: () => ipcRenderer.invoke('get-always-on-top'),
  captureScreen: () => ipcRenderer.invoke('capture-screen'),
  onScreenshot: (cb) => { const h = (_e, dataUrl) => cb(dataUrl); ipcRenderer.on('screenshot-captured', h); return () => ipcRenderer.removeListener('screenshot-captured', h) },

  // Browser overlay API
  onOpenBrowserOverlay: (callback) => {
    ipcRenderer.on('open-browser-overlay', (_event, url) => callback(url))
  },
  removeBrowserOverlayListener: () => {
    ipcRenderer.removeAllListeners('open-browser-overlay')
  },
})
