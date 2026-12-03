#!/usr/bin/env node
/**
 * verify.mjs — 契约与完整性校验(CI 与本地跑,零依赖)
 *
 * 守护四件事:
 *   1. builtin-tools.json — 工具 schema 单一来源的结构合法（并与后端注册表一致）
 *   2. guidance/rules.json — 约束知识库结构合法,无重复 id
 *   3. 品牌/版本单一来源 — package.json 与关键引用一致
 *   4. 免 key 源常量 — llm-proxy 的哨兵与网关地址未被误改
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let failed = 0
const ok = (m) => console.log(`  ✓ ${m}`)
const bad = (m) => { console.error(`  ✗ ${m}`); failed++ }
const section = (m) => console.log(`\n■ ${m}`)

// ─── 1. builtin-tools.json ───
section('工具 schema(src/shared/builtin-tools.json)')
try {
  const tools = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/builtin-tools.json'), 'utf-8'))
  if (!Array.isArray(tools) || tools.length < 35) bad(`工具数异常: ${tools?.length}`)
  else ok(`${tools.length} 个工具`)
  const ids = new Set()
  for (const t of tools) {
    if (!t.name) bad('存在无 name 的工具')
    if (ids.has(t.name)) bad(`重复工具: ${t.name}`)
    ids.add(t.name)
    if (!t.description) bad(`${t.name}: 缺 description`)
    if (t.parameters?.type !== 'object') bad(`${t.name}: parameters.type != object`)
  }
  for (const need of ['shell', 'write_file', 'consult_guidance', 'dispatch_subagents', 'web_search']) {
    if (!ids.has(need)) bad(`缺少关键工具: ${need}`)
  }
  for (const need of ['shell_output', 'shell_kill', 'shell_list']) {
    if (!ids.has(need)) bad(`后台 shell 工具缺失: ${need}`)
  }
  if (!ids.has('consult_guidance')) bad('约束知识库工具 consult_guidance 缺失')
  else ok('consult_guidance 在列')

  // schema 声明的工具必须在后端可调 —— 否则「模型看得到但一调就报未知工具」，
  // 表现为反复失败且用户看不出原因。反向差异（后端有但 schema 未声明）是
  // 设计选择，列在白名单里说明理由，新增此类差异会被拦下要求补说明。
  //
  // 后端注册表分两处：var TOOLS = {...} 与紧随其后的显式键值行
  try {
    const serve = fs.readFileSync(path.join(ROOT, 'src/server/serve.ts'), 'utf-8')
    const blocks = [...serve.matchAll(/var TOOLS = \{([\s\S]*?)\n\}/g)].map(m => m[1])
    if (!blocks.length) bad('找不到 TOOLS 注册表（结构变更需同步本校验）')
    else {
      const registered = new Set()
      for (const b of blocks) {
        for (const tok of b.split(/[,\n]/)) {
          const t = tok.replace(/\/\/.*/, '').trim()
          const kv = t.match(/^([a-z_][a-z0-9_]*)\s*:/)   // 形如 save_knowledge: toolSaveKnowledge
          if (kv) registered.add(kv[1])
          else if (/^[a-z_][a-z0-9_]*$/.test(t)) registered.add(t)  // 简写形式
        }
      }
      const notCallable = [...ids].filter(n => !registered.has(n))
      // 客户端工具由前端处理（如 dispatch_subagents 派子代理），本就不该在
      // 后端注册。清单从 stream.ts 的 CLIENT_TOOLS 解析，避免在这里再抄一份
      let clientTools = new Set()
      try {
        const streamSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/engine/stream.ts'), 'utf-8')
        const cm = streamSrc.match(/const CLIENT_TOOLS = new Set\(\[([\s\S]*?)\]\)/)
        if (cm) clientTools = new Set([...cm[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map(m => m[1] || m[2]))
      } catch { /* 解析不到时按空集处理，下面的检查仍会拦住真正的遗漏 */ }
      const trulyMissing = notCallable.filter(n => !clientTools.has(n))
      if (trulyMissing.length) bad(`schema 声明但后端未注册（模型调不动）: ${trulyMissing.join(', ')}`)
      else ok(`schema 的 ${ids.size} 个工具均可调（后端 ${ids.size - clientTools.size} + 客户端 ${clientTools.size}）`)
      // 后端有、schema 未声明：需在此登记理由，否则视为遗漏
      const INTENTIONALLY_HIDDEN = {
        screenshot: '主对话靠全局截图快捷键取屏，不让模型自主截屏（隐私边界）；手机远程端点仍可调',
      }
      const undeclared = [...registered].filter(n => !ids.has(n) && !(n in INTENTIONALLY_HIDDEN))
      if (undeclared.length) bad(`后端已注册但 schema 未声明且无说明: ${undeclared.join(', ')}`)
      else ok(`未暴露给模型的工具均有说明（${Object.keys(INTENTIONALLY_HIDDEN).length} 个）`)
    }
  } catch (e) { bad(`TOOLS 注册表比对失败: ${e.message}`) }
} catch (e) { bad(`解析失败: ${e.message}`) }

// ─── 2. guidance/rules.json ───
section('约束知识库(src/shared/guidance/rules.json)')
try {
  const g = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/guidance/rules.json'), 'utf-8'))
  if (!Array.isArray(g.domains) || g.domains.length < 8) bad(`领域数异常: ${g.domains?.length}`)
  else ok(`${g.domains.length} 个领域`)
  const ruleIds = new Set()
  let count = 0
  for (const d of g.domains) {
    if (!d.id || !d.title) bad(`领域缺 id/title`)
    for (const r of d.rules || []) {
      count++
      if (ruleIds.has(r.id)) bad(`重复规则 id: ${r.id}`)
      ruleIds.add(r.id)
      if (!['hard', 'soft'].includes(r.level)) bad(`${r.id}: level 非法(${r.level})`)
      if (!r.rule || r.rule.length < 10) bad(`${r.id}: rule 过短或缺失`)
    }
  }
  if (count < 35) bad(`规则总数异常: ${count}`)
  else ok(`${count} 条规则,无重复 id`)
  const core = g.domains.find((d) => d.id === 'core')
  if (!core || (core.rules || []).length < 5) bad('core 铁律不足 5 条(主提示词注入依赖)')
  else ok('core 铁律齐备')
} catch (e) { bad(`解析失败: ${e.message}`) }

// ─── 3. 版本/品牌单一来源 ───
section('版本与品牌(package.json)')
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8'))
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) bad(`版本号非法: ${pkg.version}`)
  else ok(`v${pkg.version}`)
  if (pkg.license !== 'MIT') bad('license 非 MIT')
  else ok('MIT')
  if (!pkg.scripts?.check) bad('缺少 check 脚本(tsc 门禁)')
  else ok('check 脚本在列')
} catch (e) { bad(`解析失败: ${e.message}`) }

// ─── 4. 免 key 网关常量(llm-proxy)───
section('免 key 网关常量(serve.cjs 源)')
try {
  const serveSrc = fs.readFileSync(path.join(ROOT, 'src/server/serve.ts'), 'utf-8')
  if (serveSrc.includes('apiKey === "free"')) ok('free 哨兵在列(免鉴权网关)')
  else bad('free 哨兵丢失 — Kilo/Pollinations 免 key 链路会 401')
  if (serveSrc.includes('/openai$/.test(targetBase)')) ok('Pollinations /openai 端点特判在列')
  else bad('Pollinations /openai 特判丢失')
  if (serveSrc.includes('kilo_api_key')) ok('Kilo 账户密钥(kilo_api_key)解析在列')
  else bad('kilo_api_key 解析丢失 — 付费档无法鉴权')
  if (/openrouter\/free/.test(serveSrc)) ok('默认免费模型 openrouter/free 排序在列')
  else bad('openrouter/free 默认排序丢失')
} catch (e) { bad(`读取失败: ${e.message}`) }

// ─── 5. AI 角色聊天合规契约 ───
// 依据《人工智能拟人化互动服务管理暂行办法》(五部门令第21号,2026-07-15 施行)
// 与《人工智能生成合成内容标识办法》(2025-09-01 施行)。
// 这些是法定义务的落地实现，删除即违规，故纳入门禁。
section('AI 角色合规契约(拟人化办法 / 标识办法)')
try {
  const safety = fs.readFileSync(path.join(ROOT, 'src/shared/personaSafety.ts'), 'utf-8')
  const personas = fs.readFileSync(path.join(ROOT, 'src/shared/personas.ts'), 'utf-8')
  const chat = fs.readFileSync(path.join(ROOT, 'src/shared/personaChat.ts'), 'utf-8')

  // 第十八条 + 标识办法第四条：AI 身份提示与逐条标识
  if (safety.includes('AI_LABEL')) ok('AI 生成标识常量在列')
  else bad('AI_LABEL 丢失 — 缺少逐条生成标识(标识办法第四条)')
  if (safety.includes('EXPORT_LABEL_HEADER')) ok('导出显式标识在列(标识办法第四条第二款)')
  else bad('导出标识丢失 — 导出文件须含显式标识')

  // 第十三条：极端情境识别与干预
  if (/export function detectCrisis/.test(safety)) ok('危机情境识别函数在列')
  else bad('detectCrisis 丢失 — 第十三条强制干预失效')
  if (safety.includes('12356')) ok('危机干预含援助热线')
  else bad('危机干预未给出求助渠道')

  // 第十九条：不得阻碍用户退出
  if (safety.includes('EXIT_REPLY') && /export function detectExitIntent/.test(safety)) ok('退出识别与不挽留回复在列')
  else bad('退出处理丢失 — 第十九条禁止阻碍退出')

  // 第十四条：未成年人模式与虚拟亲密关系硬禁止
  if (safety.includes('MINOR_NOTICE')) ok('未成年人告知在列(虚拟亲密关系禁止)')
  else bad('未成年人告知丢失')

  // 第十六条：敏感交互数据不得用于训练
  if (safety.includes('NO_TRAINING_NOTICE')) ok('不用于训练承诺在列')
  else bad('缺少不用于训练的声明(拟人化办法第十六条)')

  // 角色边界：预置角色不得声称真人
  if (/不(?:是|对应)真人|非真人/.test(personas)) ok('预置角色非真人声明在列')
  else bad('预置角色缺少非真人声明')
  if (personas.includes('PRESET_PERSONAS') && personas.includes('ANTI_DEPENDENCY_RULES')) ok('预置角色与反依赖红线在列')
  else bad('反依赖红线丢失 — 第八条(五)诱导情感依赖')
  if (/2026-07-15/.test(personas) || /令第21号/.test(personas)) ok('合规依据标注令第21号')
  else bad('免责声明缺少令第21号依据')

  // 免费优先：未配置模型时回落免 key 网关
  if (chat.includes('FREE_FALLBACKS')) ok('免费模型回落配置在列(零配置可用)')
  else bad('免费回落丢失 — 未配置模型将无法对话')
} catch (e) { bad(`读取失败: ${e.message}`) }

// ─── 6. 官网协议页与 legal.ts 同源 ───
// docs/legal.html 由 scripts/gen-legal-site.mjs 从 src/shared/legal.ts 生成。
// 改了协议却忘了重跑生成器，官网就会与软件内文本不一致（协议页声称"同一文本"）。
// 这里比对版本号，漂移即拦下。
section('官网协议页同源(docs/legal.html)')
try {
  const legalSrc = fs.readFileSync(path.join(ROOT, 'src/shared/legal.ts'), 'utf-8')
  const ver = (legalSrc.match(/LEGAL_VERSION\s*=\s*['"]([^'"]+)['"]/) || [])[1]
  if (!ver) bad('legal.ts 未找到 LEGAL_VERSION')
  else {
    const site = fs.readFileSync(path.join(ROOT, 'docs/legal.html'), 'utf-8')
    if (site.includes(ver)) ok(`docs/legal.html 版本一致(${ver})`)
    else bad(`docs/legal.html 版本与 legal.ts(${ver}) 不一致 — 请运行 node scripts/gen-legal-site.mjs`)
    if (/href="legal\.html"[^>]*>用户协议/.test(site)) ok('协议页自含入口链接')
    else bad('legal.html 页脚缺少协议入口链接')
  }
} catch (e) { bad(`读取失败: ${e.message}`) }

// ─── 7. Agent 执行质量契约 ───
// 这些是「体感类」优化的承重结构：打点、重试、截断策略、循环防护。
// 模块被删或接线被摘掉，功能会静默退化（无报错、只是变慢变笨），
// 发布前用静态检查钉住。
section('Agent 执行质量契约')
try {
  const retrySrc = fs.readFileSync(path.join(ROOT, 'src/shared/retry.ts'), 'utf-8')
  if (retrySrc.includes('shouldRetryHttp') && retrySrc.includes('fetchWithRetry')) ok('重试策略模块在列(退避 + Retry-After)')
  else bad('shared/retry.ts 缺少 shouldRetryHttp / fetchWithRetry')

  const streamSrc = fs.readFileSync(path.join(ROOT, 'src/renderer/engine/stream.ts'), 'utf-8')
  if (streamSrc.includes('shouldRetryHttp') && streamSrc.includes('MAX_ATTEMPTS')) ok('主对话接入重试循环')
  else bad('stream.ts 未接入重试策略 — 429/5xx 会直接失败')
  if (streamSrc.includes('TAIL_KEEP_TOOLS')) ok('命令类输出保头+保尾(错误堆栈不丢)')
  else bad('clampToolResult 丢失尾部保留策略')
  if (streamSrc.includes('createAgentPerf') && streamSrc.includes('/api/perf-log')) ok('性能打点上报在列')
  else bad('agent 性能打点未接线')

  const personaSrc = fs.readFileSync(path.join(ROOT, 'src/shared/personaChat.ts'), 'utf-8')
  if (personaSrc.includes('fetchWithRetry')) ok('角色聊天接入统一重试')
  else bad('personaChat 未接入重试 — 角色聊天遇 429 会直接失败')

  const guardSrc = fs.readFileSync(path.join(ROOT, 'src/shared/toolLoopGuard.ts'), 'utf-8')
  if (guardSrc.includes('HARD_REPEAT_THRESHOLD') && guardSrc.includes('CONSECUTIVE_FAIL_THRESHOLD')) ok('循环防护软硬两级 + 连续失败计数在列')
  else bad('toolLoopGuard 阈值缺失')
} catch (e) { bad(`读取失败: ${e.message}`) }

// ─── 8. v14 能力契约（远程 MCP / cron / 导出 / 定时任务）───
// 这四项都是「接线型」能力：模块存在但没接进入口时功能静默失效，
// 发布前用静态检查钉住调用点。
section('v14 能力契约')
try {
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'src/shared/mcp.cjs'), 'utf-8')
  for (const [name, needle] of [
    ['Streamable HTTP 传输', 'class McpHttpClient'],
    ['旧版 SSE 传输', 'class McpSseClient'],
    ['服务级权限判定', 'function checkPermission'],
    ['连通性测试', 'async function testServer'],
  ]) {
    if (mcpSrc.includes(needle)) ok(name + '在列')
    else bad(name + '缺失')
  }
  const serveSrc = fs.readFileSync(path.join(ROOT, 'src/server/serve.ts'), 'utf-8')
  if (serveSrc.includes('/api/mcp/test')) ok('MCP 测试端点已接')
  else bad('MCP 测试端点未接')
  if (serveSrc.includes('CRON_MOD') && serveSrc.includes('computeNextRun')) ok('cron 解析与 nextRun 计算在列')
  else bad('cron/nextRun 未接线 — 定时任务将永不触发')
  if (serveSrc.includes('runTaskAgent') && serveSrc.includes('executeToolCore')) ok('定时任务 agent 模式复用工具执行核心')
  else bad('定时任务 agent 模式未接线')
  if (serveSrc.includes('scheduled-tasks') && serveSrc.includes('isRun')) ok('任务立即执行端点已接')
  else bad('任务立即执行端点缺失')

  const loopSrc = fs.readFileSync(path.join(ROOT, 'src/shared/agentLoop.ts'), 'utf-8')
  if (loopSrc.includes('runAgentLoop') && loopSrc.includes('NeedsClientError')) ok('Agent 主循环在 shared（服务端/渲染层共用）')
  else bad('shared/agentLoop.ts 缺失或结构被改')
  if (serveSrc.includes('/api/agent/run') && serveSrc.includes('AGENT_LOOP')) ok('服务端 agent 端点已接')
  else bad('服务端 agent 端点未接 — 内核迁移失效')
  const srvStream = fs.readFileSync(path.join(ROOT, 'src/renderer/engine/serverStream.ts'), 'utf-8')
  if (srvStream.includes('streamChatViaServer') && srvStream.includes('needs_client')) ok('渲染层服务端循环客户端在列')
  else bad('serverStream 客户端缺失')

  const exportSrc = fs.readFileSync(path.join(ROOT, 'src/shared/exportHtml.ts'), 'utf-8')
  if (exportSrc.includes('markdownToHtml') && exportSrc.includes('@media print')) ok('HTML/PDF 导出模块在列')
  else bad('导出模块缺失')
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.cjs'), 'utf-8')
  if (mainSrc.includes("'export-pdf'") && mainSrc.includes('printToPDF')) ok('桌面端 PDF 落盘在列')
  else bad('Electron printToPDF 未接')

  const presetsSrc = fs.readFileSync(path.join(ROOT, 'src/shared/mcpPresets.ts'), 'utf-8')
  if (presetsSrc.includes('MCP_PRESETS') && presetsSrc.includes('buildPresetServer')) ok('MCP 推荐服务预设在列')
  else bad('MCP 预设缺失')
} catch (e) { bad(`读取失败: ${e.message}`) }


// ─── 本机操作能力契约（v15.9.0）：防止「没有工具」式推诿回归 ───
section('本机操作能力契约')
try {
  const cap = fs.readFileSync(path.join(ROOT, 'src/shared/localCapabilities.ts'), 'utf-8')
  const chat = fs.readFileSync(path.join(ROOT, 'src/renderer/engine/chatPrompt.ts'), 'utf-8')
  const ultra = fs.readFileSync(path.join(ROOT, 'src/shared/ultra/prompts.ts'), 'utf-8')
  const tui = fs.readFileSync(path.join(ROOT, 'src/shared/jtcode-cli.mjs'), 'utf-8')
  const tools = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/shared/builtin-tools.json'), 'utf-8'))
  const op = tools.find(t => t.name === 'open_path')
  const sh = tools.find(t => t.name === 'shell')
  if (cap.includes('open_path') && cap.includes('open -a') && cap.includes('禁止推诿')) ok('LOCAL_CAPABILITIES 声明完整（URL / 启动应用 / 禁止说没工具）')
  else bad('LOCAL_CAPABILITIES 声明缺失关键句')
  if (chat.includes('LOCAL_CAPABILITIES')) ok('办公/编程主提示词已注入')
  else bad('chatPrompt 未注入 LOCAL_CAPABILITIES')
  if (ultra.includes('LOCAL_CAPABILITIES')) ok('JT Core Ultra 提示词族已注入')
  else bad('Ultra 提示词未注入')
  if (tui.includes('打开浏览器') && tui.includes('open -a')) ok('jtcode 命令行提示词已强化')
  else bad('jtcode 提示词缺少浏览器/应用启动说明')
  if (op && /URL|浏览器/.test(op.description) && sh && /启动应用|open -a/.test(sh.description)) ok('open_path / shell 工具描述已讲清本机能力')
  else bad('工具描述未讲清 URL/应用打开能力')
} catch (e) { bad(`读取失败: ${e.message}`) }

// ─── 构建产物新鲜度（v17.0.5）：防「改了 .ts 忘了 build:server」——
// grokBridge 实测踩过：esbuild 链中途失败/忘记重编，serve 加载旧 .cjs 行为错乱。
// 检查 serve.cjs 与全部 shared 旁加载产物的 mtime 是否晚于其 .ts 源文件。
section('构建产物新鲜度(serve.cjs / src/server+shared *.cjs)')
try {
  const pairs = [
    ['src/server/serve.ts', 'serve.cjs'],
  ]
  // v18.9.15：src/server 的旁加载产物同样要查——devicesHub.cjs 曾在 HEAD 里
  // 落后其 .ts 一整版（v18.9.14 特性只进了 .ts 没进 .cjs）：patch 走 copyDir(src/server)
  // 直接拷产物，忘 build:server 就把陈旧代码打进 asar；而 CI 的 check 先重编再验，
  // 门禁恒绿抓不到这个漂移。
  const serverDir = path.join(ROOT, 'src/server')
  for (const f of fs.readdirSync(serverDir)) {
    if (f.endsWith('.cjs')) pairs.push(['src/server/' + f.replace(/\.cjs$/, '.ts'), 'src/server/' + f])
  }
  const sharedDir = path.join(ROOT, 'src/shared')
  for (const f of fs.readdirSync(sharedDir)) {
    if (f.endsWith('.cjs')) pairs.push(['src/shared/' + f.replace(/\.cjs$/, '.ts'), 'src/shared/' + f])
  }
  for (const [tsFile, cjsFile] of pairs) {
    const tsPath = path.join(ROOT, tsFile)
    const cjsPath = path.join(ROOT, cjsFile)
    if (!fs.existsSync(tsPath)) continue // .cjs 无同名 .ts（如 builtin-tools.json 生成物）跳过
    if (!fs.existsSync(cjsPath)) { bad(`${cjsFile} 缺失——请运行 npm run build:server`); continue }
    const tsM = fs.statSync(tsPath).mtimeMs
    const cjsM = fs.statSync(cjsPath).mtimeMs
    if (cjsM + 1000 < tsM) bad(`${cjsFile} 落后于 ${tsFile} —— 请运行 npm run build:server`)
    else ok(`${cjsFile} 新鲜`)
  }
} catch (e) { bad(`新鲜度检查失败: ${e.message}`) }

console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败 ✗`)
process.exit(failed === 0 ? 0 : 1)
