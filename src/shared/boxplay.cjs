/**
 * boxplay.cjs — BoxPlay 平台集成（v19.2.0）
 *
 * 三件事，全部幂等、失败静默（不拖累主流程）：
 *  1. detectCli()      找到本机 boxplay CLI（~/.local/bin / homebrew / PATH）
 *  2. installSkills()  把 BoxPlay 共享 Skills（boxplay / boxplay-box3 /
 *                      boxplay-platform / boxplay-voxa）预装进应用技能库
 *                      ~/.lyclaw/skills，AI 的 list_skills / load_skill 直接可见
 *  3. status(dir)      并行查 CLI 版本、账号状态、项目 boxplay.json 概况，
 *                      供 BoxPlay 面板与诊断展示
 *
 * MCP 服务注册在 serve.ts 里做（需要 mcp.cjs 的 upsertServer 管理连接缓存），
 * 本模块只提供 CLI 路径与技能预装这两个纯文件能力。
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const cp = require('child_process')

const HOME = os.homedir()
const SKILL_SRC = path.join(HOME, '.agents', 'skills')
const SKILL_DEST = path.join(HOME, '.lyclaw', 'skills')

/** BoxPlay 官方四个 Skill：主流程 + Box3 地图 + 平台 SDK + Voxa 模型 */
const SKILL_NAMES = ['boxplay', 'boxplay-box3', 'boxplay-platform', 'boxplay-voxa']
const SKILL_DISPLAY = {
  boxplay: 'BoxPlay',
  'boxplay-box3': 'BoxPlay Box3',
  'boxplay-platform': 'BoxPlay Platform',
  'boxplay-voxa': 'BoxPlay Voxa',
}

/** 找 boxplay 可执行文件；找不到返回 '' */
function detectCli() {
  const cands = [
    process.env.BOXPLAY_BIN,
    path.join(HOME, '.local', 'bin', 'boxplay'),
    '/usr/local/bin/boxplay',
    '/opt/homebrew/bin/boxplay',
  ].filter(Boolean)
  for (const p of cands) {
    try { if (fs.existsSync(p)) return p } catch { /* ignore */ }
  }
  // 兜底：登录 shell 的 PATH 里找（GUI 启动的 App 自带 PATH 往往不含 ~/.local/bin）
  try {
    const shell = process.env.SHELL || '/bin/zsh'
    const out = cp.execFileSync(shell, ['-lc', 'command -v boxplay'], { timeout: 5000, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] })
    const p = String(out || '').trim().split('\n').pop()
    if (p && fs.existsSync(p)) return p
  } catch { /* ignore */ }
  return ''
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name)
    const d = path.join(dest, ent.name)
    if (ent.isDirectory()) copyDir(s, d)
    else if (ent.isFile()) fs.copyFileSync(s, d)
  }
}

/** 从 SKILL.md 的 YAML frontmatter 取 description（预装 skill.json 用） */
function readSkillMeta(dir) {
  try {
    const md = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8')
    const m = md.match(/^---[\s\S]*?^description:\s*(.+)$/m)
    const description = m ? m[1].trim().replace(/^["']|["']$/g, '') : ''
    const n = md.match(/^---[\s\S]*?^name:\s*(.+)$/m)
    return { name: n ? n[1].trim() : '', description }
  } catch { return { name: '', description: '' } }
}

/**
 * 预装 BoxPlay Skills 到应用技能库。
 * 已存在的不覆盖（用户可能自己改过）；源目录不存在则跳过。
 * @returns {{ installed: string[], skipped: string[], missing: string[], error?: string }}
 */
function installSkills() {
  const out = { installed: [], skipped: [], missing: [] }
  try {
    if (!fs.existsSync(SKILL_SRC)) { out.error = '未找到 ~/.agents/skills（先运行 boxplay setup）'; return out }
    fs.mkdirSync(SKILL_DEST, { recursive: true })
    for (const name of SKILL_NAMES) {
      const src = path.join(SKILL_SRC, name)
      const dest = path.join(SKILL_DEST, name)
      if (!fs.existsSync(src)) { out.missing.push(name); continue }
      if (fs.existsSync(dest)) { out.skipped.push(name); continue }
      copyDir(src, dest)
      // 应用技能库以 skill.json 为准；agent skill 只有 SKILL.md，补一份清单
      const meta = readSkillMeta(dest)
      try {
        fs.writeFileSync(path.join(dest, 'skill.json'), JSON.stringify({
          name,
          display_name: SKILL_DISPLAY[name] || name,
          version: '0.1.27',
          author: 'BoxPlay',
          description: meta.description || 'BoxPlay 官方技能',
          source: 'boxplay',
          installed_at: new Date().toISOString(),
        }, null, 2) + '\n')
      } catch { /* ignore */ }
      out.installed.push(name)
    }
  } catch (e) { out.error = e.message }
  return out
}

function execJson(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    try {
      cp.execFile(cmd, args, { timeout, encoding: 'utf-8', maxBuffer: 1024 * 1024 }, (err, stdout) => {
        if (err && !stdout) return resolve({ ok: false, error: String(err.message || err).slice(0, 200) })
        const text = String(stdout || '').trim()
        try { resolve({ ok: true, data: JSON.parse(text) }) } catch { resolve({ ok: true, text }) }
      })
    } catch (e) { resolve({ ok: false, error: e.message }) }
  })
}

/** 读项目概况：boxplay.json / package.json / workId / 构建产物 */
function readProject(dir) {
  const info = { dir, exists: false, hasBoxplayJson: false, hasPackageJson: false, name: '', workId: '', buildScript: '', hasDist: false, entry: '' }
  try {
    if (!dir || !fs.existsSync(dir)) return info
    info.exists = true
    const bp = path.join(dir, 'boxplay.json')
    if (fs.existsSync(bp)) {
      info.hasBoxplayJson = true
      try {
        const j = JSON.parse(fs.readFileSync(bp, 'utf-8'))
        info.name = String(j.name || '')
        info.workId = String(j.workId || '')
        info.entry = String(j.entry || '')
      } catch { /* ignore */ }
    }
    const pkg = path.join(dir, 'package.json')
    if (fs.existsSync(pkg)) {
      info.hasPackageJson = true
      try {
        const j = JSON.parse(fs.readFileSync(pkg, 'utf-8'))
        info.name = info.name || String(j.name || '')
        info.buildScript = String((j.scripts && (j.scripts.build || j.scripts['build:web'])) || '')
      } catch { /* ignore */ }
    }
    info.hasDist = ['dist', 'public', 'build'].some(d => {
      try { return fs.existsSync(path.join(dir, d)) } catch { return false }
    })
  } catch { /* ignore */ }
  return info
}

/**
 * 面板/诊断用的完整状态快照（并行执行，总耗时约 0.3-1s）。
 * @param {string} dir 项目目录（默认工作区由调用方传入）
 */
async function status(dir) {
  const cli = detectCli()
  const base = {
    cli: { found: !!cli, path: cli, version: '', authenticated: false, site: '', deviceId: '' },
    project: readProject(String(dir || '')),
    skills: { installed: [], missing: [], source: fs.existsSync(SKILL_SRC) },
    errors: [],
  }
  if (!cli) { base.errors.push('未检测到 boxplay CLI：请运行 npm i -g boxplay-cli 或 boxplay setup'); return base }
  const [ver, st] = await Promise.all([
    execJson(cli, ['--version'], 6000),
    execJson(cli, ['status'], 8000),
  ])
  if (ver.ok) base.cli.version = String(ver.text || ver.data || '').trim()
  else base.errors.push('boxplay --version 失败：' + ver.error)
  if (st.ok && st.data && typeof st.data === 'object') {
    base.cli.authenticated = !!st.data.authenticated
    base.cli.site = String(st.data.site || '')
    base.cli.deviceId = String(st.data.deviceId || '')
    if (st.data.projectId) base.cli.projectId = String(st.data.projectId)
  } else if (st.error) base.errors.push('boxplay status 失败：' + st.error)
  // 技能预装状态
  for (const name of SKILL_NAMES) {
    if (fs.existsSync(path.join(SKILL_DEST, name))) base.skills.installed.push(name)
    else base.skills.missing.push(name)
  }
  return base
}

module.exports = { detectCli, installSkills, status, readProject, SKILL_NAMES }
