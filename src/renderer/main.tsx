import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './app/App'
import { LanguageProvider } from './hooks/useLanguage'
import { installFetchAuthFallback } from './app/fetchAuthFallback'
import './index.css'
// 液态玻璃主题层（v18.5.0）：全局可开关，覆盖所有标签页的按钮/输入/卡片
import './assets/liquid-glass.css'
import './types'

// v18.9.5：最早安装同源 API 的 token 兜底——让所有裸 fetch('/api/*') 在
// 手机/另一台电脑上也带配对 token（桌面 Electron 零影响，见模块注释）
installFetchAuthFallback()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <LanguageProvider>
      <App />
    </LanguageProvider>
  </React.StrictMode>
)
