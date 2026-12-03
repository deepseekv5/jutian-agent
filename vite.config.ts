import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * ly-next 架构 — 前端构建配置
 * 单一后端：serve.cjs（端口 3211）。开发时 /api 全部代理到后端，前端不再内嵌任何服务逻辑。
 */
import fs from 'node:fs'
import { execSync as _exec } from 'node:child_process'
// 守卫（v14.47.0）：根 index.html 若被构建产物副本污染（历史踩坑：
// 静默打包陈旧代码 + CPU 88% 假性故障），自动恢复并放行
if (fs.existsSync('index.html') && fs.readFileSync('index.html', 'utf8').includes('/assets/index-')) {
  console.warn('[vite-guard] 根 index.html 被产物污染——已自动从 git 恢复')
  try { _exec('git checkout -- index.html'); console.warn('[vite-guard] 已恢复') } catch { /* 恢复失败交由构建继续 */ }
}
export default defineConfig({
  root: '.',
  plugins: [react()],
  server: {
    port: 5173,
    allowedHosts: ['bore.pub', '.trycloudflare.com', '.localhost'],
    proxy: {
      '/api': {
        target: 'http://localhost:3211',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    // v18.9.0：es2022——noVNC（core/rfb.js）源码含顶层 await，默认 target(chrome87)
    // 编不过；运行环境是 Electron 33 (Chromium 130) 与近三年浏览器，es2022 全覆盖
    target: 'es2022',
    // 关掉 sourcemap：体积减半，出错时看 dev 环境即可
    sourcemap: false,
    minify: 'esbuild',
    chunkSizeWarningLimit: 500,
    rollupOptions: {
      output: {
        // 大依赖分块，改善首屏加载
        // 注意：只对【静态依赖】做 manualChunks。pptxgenjs 已是动态 import，
        // 若强行分组会把它和 rollup 的 preload 助手挤进同一 chunk，
        // 导致主 chunk 启动时被静态拖走（首屏白下 365KB）。
        // v18.9.15：对象数组形式改函数形式——实测数组形式没罩住
        // react/cjs/react.production.min.js 与 react/jsx-runtime（它们是 react
        // 包入口 require 的【子模块】，不是包名直接命中的入口），react 主体被
        // 挤进 vendor-markdown：入口从 markdown chunk 引 React/jsx，index.html
        // 被迫 modulepreload 整包 markdown（342KB/104KB gz），首屏拆不掉。
        // 函数形式按完整 module id 判定，react 全家强制归 vendor-react。
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return
          const parts = id.split(/[\\/]/)
          const nmIdx = parts.lastIndexOf('node_modules')
          if (nmIdx < 0) return
          let pkg = parts[nmIdx + 1] || ''
          if (pkg.startsWith('@')) pkg = `${pkg}/${parts[nmIdx + 2] || ''}`
          // react 运行时全家（含 cjs 实体、jsx-runtime、scheduler）——首屏必需，
          // 必须与 react-dom 同 chunk，绝不能漏进 vendor-markdown
          if (pkg === 'react' || pkg === 'react-dom' || pkg === 'scheduler') return 'vendor-react'
          // markdown 三件套（其传递依赖由 rollup 自动跟随 importer 归入本 chunk）
          if (pkg === 'react-markdown' || pkg === 'remark-gfm' || pkg === 'rehype-highlight') return 'vendor-markdown'
          if (pkg.startsWith('@codemirror/') || pkg === '@lezer/highlight') return 'vendor-codemirror'
        },
      },
    },
  },
})
