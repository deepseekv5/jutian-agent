/**
 * jtagent one — 零服务器账号同步（v19.3.0）
 *
 * 账号 = GitHub 账号（Device Flow / gh CLI / PAT）；
 * 存储 = 用户自己的私有 Gist（免费、带版本历史、无需我们运营服务器）；
 * 数据用「同步密码」派生密钥端到端加密（AES-256-GCM + gzip），云端只有密文。
 *
 * 同步模型：3 路合并（本地 vs 远端 vs 上次同步快照哈希）
 *   - 只有本地变了 → 本地赢（推上去）
 *   - 只有远端变了 → 远端赢（拉下来）
 *   - 两边都变了 → 比时间戳（谁后改谁赢，平局本地赢）
 *   - 删除用墓碑（tombstone）传播，30 天后清理
 *
 * 数据域：settings / sessions / messages / memories / kb / skills / tasks /
 *         todos / personas / mcp / extensions / localkv
 *
 * 注意：本文件是手写 CJS，被 serve.ts 以 require("./src/shared/jtagentOne.cjs") 旁加载
 * （serve.ts 不能 import .ts，见记忆 jutian-serve-no-bundle）。
 */
'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const zlib = require('zlib')
const cp = require('child_process')

const HOME = os.homedir()
const LYCLAW_HOME = path.join(HOME, '.lyclaw')
const DATA_DIR = path.join(LYCLAW_HOME, 'data')
const SKILLS_DIR = path.join(LYCLAW_HOME, 'skills')
const EXT_DIR = path.join(LYCLAW_HOME, 'extensions')
const TASKS_FILE = path.join(LYCLAW_HOME, 'scheduled_tasks.json')
const STATE_FILE = path.join(LYCLAW_HOME, 'jtagent-one.json')
const SNAPSHOT_FILE = path.join(LYCLAW_HOME, 'jtagent-one-snapshot.json')
const LOCALKV_FILE = path.join(LYCLAW_HOME, 'jtagent-one-localkv.json')
const GIST_DESC_PREFIX = 'jtagent-one:'
const CHUNK_CHARS = 260000          // 单块 base64 字符数（gist 单文件建议 < 1MB）
const TOMBSTONE_TTL_MS = 30 * 24 * 3600 * 1000
const SYNC_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

/** 本机专属设置，不同步（路径/本机 API 端口等换机无意义） */
const LOCAL_SETTING_KEYS = new Set([
  'workDir', 'local_api_enabled', 'local_api_key', 'local_api_port', 'local_api_scope', 'local_api_migrated',
])

/* ─────────────────────────── 基础工具 ─────────────────────────── */

function defaultScope() {
  return {
    settings: true, sessions: true, memories: true, kb: true, skills: true,
    tasks: true, todos: true, personas: true, mcp: true, extensions: true, localkv: true,
  }
}

function defaultState() {
  return {
    v: 1,
    token: '',            // GitHub token（safeStorage 包装）
    account: null,        // { login, name, avatarUrl }
    syncId: '',           // JT1-XXXX-XXXX-XXXX-XXXX
    salt: '',             // base64
    keyCheck: '',         // 密文哨兵：验证同步密码
    key: '',              // 派生密钥（base64，safeStorage 包装）
    gistId: '',
    deviceId: '',
    deviceName: '',
    autoSync: true,
    scope: defaultScope(),
    lastSyncAt: 0,
    lastError: '',
    lastSummary: null,
    clientId: '',         // GitHub OAuth App Client ID（Device Flow 用）
  }
}

function loadState() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    const st = { ...defaultState(), ...j }
    st.scope = { ...defaultScope(), ...(j && j.scope ? j.scope : {}) }
    return st
  } catch { return defaultState() }
}

function saveState(s) {
  try {
    fs.mkdirSync(LYCLAW_HOME, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), { mode: 0o600 })
  } catch { /* ignore */ }
}

/** Electron safeStorage 可用时包装敏感串；否则 base64（权限 600 的文件） */
function wrapSecret(plain) {
  try {
    const { safeStorage } = require('electron')
    if (safeStorage && safeStorage.isEncryptionAvailable && safeStorage.isEncryptionAvailable()) {
      return 'enc:' + safeStorage.encryptString(String(plain)).toString('base64')
    }
  } catch { /* 非 Electron 环境 / 不可用 */ }
  return 'b64:' + Buffer.from(String(plain), 'utf8').toString('base64')
}

function unwrapSecret(s) {
  if (!s) return ''
  try {
    if (s.startsWith('enc:')) {
      const { safeStorage } = require('electron')
      return safeStorage.decryptString(Buffer.from(s.slice(4), 'base64'))
    }
    if (s.startsWith('b64:')) return Buffer.from(s.slice(4), 'base64').toString('utf8')
  } catch { return '' }
  return String(s)
}

function getKey(s) {
  const raw = unwrapSecret(s && s.key)
  return raw ? Buffer.from(raw, 'base64') : null
}

/** 稳定序列化（对象键排序），用于哈希比较 */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  const keys = Object.keys(v).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}'
}

function hashItem(v) {
  return crypto.createHash('sha1').update(stableStringify(v)).digest('hex')
}

function genSyncId() {
  const groups = []
  for (let g = 0; g < 4; g++) {
    let s = ''
    for (let i = 0; i < 4; i++) s += SYNC_ALPHABET[crypto.randomInt(0, SYNC_ALPHABET.length)]
    groups.push(s)
  }
  return 'JT1-' + groups.join('-')
}

function normalizeSyncId(v) {
  const s = String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (!s.startsWith('JT1') || s.length < 19) return ''
  return 'JT1-' + s.slice(3, 7) + '-' + s.slice(7, 11) + '-' + s.slice(11, 15) + '-' + s.slice(15, 19)
}

/* ─────────────────────────── 加密 ─────────────────────────── */

function deriveKey(password, saltB64) {
  return crypto.scryptSync(String(password), Buffer.from(String(saltB64), 'base64'), 32, { N: 16384, r: 8, p: 1 })
}

/** JSON → gzip → AES-256-GCM → base64(iv|tag|ciphertext) */
function encryptBlob(obj, key) {
  const plain = zlib.gzipSync(Buffer.from(JSON.stringify(obj), 'utf8'))
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([c.update(plain), c.final()])
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')
}

function decryptBlob(b64, key) {
  const buf = Buffer.from(String(b64 || ''), 'base64')
  if (buf.length < 29) throw new Error('密文损坏')
  const iv = buf.subarray(0, 12), tag = buf.subarray(12, 28), ct = buf.subarray(28)
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv)
  d.setAuthTag(tag)
  const out = Buffer.concat([d.update(ct), d.final()])
  return JSON.parse(zlib.gunzipSync(out).toString('utf8'))
}

/* ─────────────────────────── GitHub API ─────────────────────────── */

async function ghApi(token, method, apiPath, body) {
  const url = apiPath.startsWith('http') ? apiPath : 'https://api.github.com' + apiPath
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'jtagent-one',
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token) headers.Authorization = 'Bearer ' + token
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const r = await fetch(url, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
  const text = await r.text()
  let j = null
  try { j = text ? JSON.parse(text) : null } catch { /* ignore */ }
  if (!r.ok) {
    const msg = (j && (j.message || j.error_description || j.error)) || text.slice(0, 200) || ('HTTP ' + r.status)
    const e = new Error(String(msg)); e.status = r.status; e.body = j
    throw e
  }
  return j
}

async function deviceStart(clientId) {
  const cid = String(clientId || '').trim()
  if (!cid) throw new Error('缺少 GitHub OAuth App Client ID')
  const r = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: cid, scope: 'gist' }),
  })
  const j = await r.json()
  if (j.error) throw new Error(j.error_description || j.error)
  return {
    device_code: j.device_code, user_code: j.user_code,
    verification_uri: j.verification_uri, interval: j.interval || 5, expires_in: j.expires_in || 900,
  }
}

async function devicePoll(clientId, deviceCode) {
  const cid = String(clientId || '').trim()
  if (!cid) throw new Error('缺少 GitHub OAuth App Client ID')
  const r = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: cid, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
  })
  const j = await r.json()
  if (j.access_token) {
    const acct = await loginWithToken(j.access_token)
    return { ok: true, account: acct }
  }
  return { ok: false, error: j.error || 'pending', description: j.error_description || '' }
}

async function loginWithToken(token) {
  const t = String(token || '').trim()
  if (!t) throw new Error('缺少 GitHub 令牌')
  const user = await ghApi(t, 'GET', '/user')
  const s = loadState()
  s.token = wrapSecret(t)
  s.account = { login: user.login, name: user.name || '', avatarUrl: user.avatar_url || '' }
  s.deviceId = s.deviceId || crypto.randomUUID()
  s.deviceName = s.deviceName || os.hostname()
  saveState(s)
  return { login: user.login, name: user.name || '', avatarUrl: user.avatar_url || '' }
}

function ghCliToken() {
  try {
    const out = cp.execFileSync('gh', ['auth', 'token'], { timeout: 8000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return String(out || '').trim()
  } catch { return '' }
}

async function loginWithGhCli() {
  const t = ghCliToken()
  if (!t) throw new Error('未检测到已登录的 gh CLI（可改用 GitHub 设备登录或粘贴 PAT）')
  return loginWithToken(t)
}

/* ─────────────────────────── Gist 读写 ─────────────────────────── */

async function findGistBySyncId(token, syncId) {
  const desc = GIST_DESC_PREFIX + syncId
  for (let page = 1; page <= 10; page++) {
    const list = await ghApi(token, 'GET', `/gists?per_page=100&page=${page}`)
    if (!Array.isArray(list) || !list.length) break
    const hit = list.find(g => (g.description || '').trim() === desc)
    if (hit) return hit
    if (list.length < 100) break
  }
  return null
}

async function readGist(token, gistId) {
  const g = await ghApi(token, 'GET', '/gists/' + gistId)
  const files = {}
  for (const [name, f] of Object.entries(g.files || {})) {
    let content = f.content
    if (f.truncated && f.raw_url) {
      try {
        const r = await fetch(f.raw_url)
        if (r.ok) content = await r.text()
      } catch { /* 保留截断内容 */ }
    }
    files[name] = content == null ? '' : content
  }
  return { id: g.id, description: g.description || '', files }
}

function chunkString(s, size) {
  const out = []
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size))
  return out.length ? out : ['']
}

/* ─────────────────────────── 数据域：采集 / 回写 ─────────────────────────── */

let _dbCache
function getDb() {
  if (_dbCache !== undefined) return _dbCache
  try { _dbCache = require('./db.cjs') } catch { _dbCache = null }
  return _dbCache
}

function readJsonFile(fp, fallback) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')) } catch { return fallback }
}

function walkTree(dir, rel, files, maxFile) {
  let ents = []
  try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const ent of ents) {
    if (ent.name === '.DS_Store' || ent.name === '.git' || ent.name === 'node_modules') continue
    const abs = path.join(dir, ent.name)
    const r = rel ? rel + '/' + ent.name : ent.name
    if (ent.isDirectory()) walkTree(abs, r, files, maxFile)
    else if (ent.isFile()) {
      try {
        const st = fs.statSync(abs)
        if (st.size <= maxFile) files[r] = fs.readFileSync(abs, 'utf8')
      } catch { /* ignore */ }
    }
  }
}

function readTree(root, maxFile = 1024 * 1024) {
  const out = {}
  let ents = []
  try { ents = fs.readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const ent of ents) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue
    const files = {}
    walkTree(path.join(root, ent.name), '', files, maxFile)
    out[ent.name] = { files }
  }
  return out
}

function writeTree(root, merged, local) {
  for (const [name, item] of Object.entries(merged || {})) {
    const cur = local && local[name]
    if (cur && hashItem(cur) === hashItem(item)) continue
    const dir = path.join(root, name)
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    for (const [rel, content] of Object.entries((item && item.files) || {})) {
      const abs = path.join(dir, rel)
      try { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, String(content)) } catch { /* ignore */ }
    }
  }
  for (const name of Object.keys(local || {})) {
    if (!(name in (merged || {}))) {
      try { fs.rmSync(path.join(root, name), { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }
}

const DOMAINS = {
  settings: {
    collect() {
      const d = getDb(); const out = {}
      if (!d) return out
      for (const r of d.getAllSettings()) {
        if (LOCAL_SETTING_KEYS.has(r.key)) continue
        out[r.key] = String(r.value == null ? '' : r.value)
      }
      return out
    },
    apply(merged, local) {
      const d = getDb(); if (!d) return
      for (const [k, v] of Object.entries(merged)) {
        if (local[k] !== v) { try { d.setSetting(k, String(v)) } catch { /* ignore */ } }
      }
      for (const k of Object.keys(local)) {
        if (!(k in merged)) { try { d.db.prepare('DELETE FROM settings WHERE key = ?').run(k) } catch { /* ignore */ } }
      }
    },
    tsOf() { return 0 },
  },

  sessions: {
    collect() {
      const d = getDb(); const out = {}
      if (!d) return out
      try {
        for (const r of d.listSessions()) {
          out[r.id] = { id: r.id, title: r.title || '', created_at: Number(r.created_at) || 0, updated_at: Number(r.updated_at) || 0, project: r.project || '' }
        }
      } catch { /* ignore */ }
      return out
    },
    apply(merged, local) {
      const d = getDb(); if (!d) return
      const stmt = d.db.prepare('INSERT INTO sessions (id,title,created_at,updated_at,project) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, project=excluded.project, updated_at=excluded.updated_at')
      for (const [id, s] of Object.entries(merged)) {
        const cur = local[id]
        if (!cur || cur.title !== s.title || cur.project !== s.project || Number(cur.updated_at) !== Number(s.updated_at)) {
          try { stmt.run(id, s.title || '', Number(s.created_at) || 0, Number(s.updated_at) || 0, s.project || '') } catch { /* ignore */ }
        }
      }
      for (const id of Object.keys(local)) {
        if (!(id in merged)) { try { d.deleteSession(id) } catch { /* ignore */ } }
      }
    },
    tsOf(it) { return Number(it && it.updated_at) || 0 },
  },

  messages: {
    collect() {
      const d = getDb(); const out = {}
      if (!d) return out
      try {
        const rows = d.db.prepare('SELECT * FROM messages').all()
        for (const r of rows) {
          out[r.id] = {
            id: r.id, session_id: r.session_id, role: r.role || 'user',
            content: r.content == null ? '' : r.content, thinking: r.thinking == null ? '' : r.thinking,
            tool_calls: r.tool_calls == null ? '' : r.tool_calls, tool_call_id: r.tool_call_id == null ? '' : r.tool_call_id,
            created_at: Number(r.created_at) || 0, swarm: r.swarm == null ? '' : r.swarm, variants: r.variants == null ? '' : r.variants,
          }
        }
      } catch { /* ignore */ }
      return out
    },
    apply(merged, local, ctx) {
      const d = getDb(); if (!d) return
      const validSessions = ctx && ctx.sessionIds instanceof Set ? ctx.sessionIds : null
      const ins = d.db.prepare('INSERT INTO messages (id,session_id,role,content,thinking,tool_calls,tool_call_id,created_at,swarm,variants) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content, thinking=excluded.thinking, tool_calls=excluded.tool_calls, swarm=excluded.swarm, variants=excluded.variants')
      for (const [id, m] of Object.entries(merged)) {
        if (validSessions && !validSessions.has(m.session_id)) continue
        const cur = local[id]
        if (!cur || cur.content !== m.content || cur.thinking !== m.thinking || cur.tool_calls !== m.tool_calls || cur.swarm !== m.swarm || cur.variants !== m.variants) {
          try { ins.run(id, m.session_id, m.role || 'user', m.content || '', m.thinking || '', m.tool_calls || '', m.tool_call_id || '', Number(m.created_at) || 0, m.swarm || '', m.variants || '') } catch { /* FK / 列缺失忽略 */ }
        }
      }
      for (const id of Object.keys(local)) {
        if (!(id in merged)) { try { d.db.prepare('DELETE FROM messages WHERE id = ?').run(id) } catch { /* ignore */ } }
      }
    },
    tsOf(it) { return Number(it && it.created_at) || 0 },
  },

  memories: {
    collect() {
      const d = getDb(); const out = {}
      if (!d) return out
      try {
        const rows = d.db.prepare('SELECT key, value, created_at, updated_at FROM memories').all()
        for (const r of rows) out[r.key] = { key: r.key, value: r.value == null ? '' : r.value, created_at: Number(r.created_at) || 0, updated_at: Number(r.updated_at) || 0 }
      } catch { /* ignore */ }
      return out
    },
    apply(merged, local) {
      const d = getDb(); if (!d) return
      const ins = d.db.prepare('INSERT INTO memories (id,key,value,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      for (const [key, m] of Object.entries(merged)) {
        const cur = local[key]
        if (!cur || cur.value !== m.value) {
          try { ins.run(crypto.randomUUID(), key, m.value == null ? '' : m.value, Number(m.created_at) || Date.now(), Number(m.updated_at) || Date.now()) } catch { /* ignore */ }
        }
      }
      for (const key of Object.keys(local)) {
        if (!(key in merged)) { try { d.deleteMemory(key) } catch { /* ignore */ } }
      }
    },
    tsOf(it) { return Number(it && it.updated_at) || 0 },
  },

  kb: {
    collect() {
      const d = getDb(); const out = {}
      if (!d) return out
      try { for (const r of d.listKbEntries()) out[r.id] = r } catch { /* ignore */ }
      return out
    },
    apply(merged, local) {
      const d = getDb(); if (!d) return
      const ins = d.db.prepare('INSERT INTO kb_entries (id,title,content,tags,links,source,notebook,pinned,icon,created_at,updated_at) VALUES (@id,@title,@content,@tags,@links,@source,@notebook,@pinned,@icon,@created_at,@updated_at) ON CONFLICT(id) DO UPDATE SET title=@title, content=@content, tags=@tags, links=@links, notebook=@notebook, pinned=@pinned, icon=@icon, updated_at=@updated_at')
      for (const [id, e] of Object.entries(merged)) {
        const cur = local[id]
        if (!cur || hashItem(cur) !== hashItem(e)) {
          try {
            ins.run({
              id, title: e.title || '', content: e.content || '', tags: e.tags || '[]', links: e.links || '[]',
              source: e.source || 'user', notebook: e.notebook || '', pinned: e.pinned ? 1 : 0, icon: e.icon || '',
              created_at: e.created_at || '', updated_at: e.updated_at || '',
            })
          } catch { /* ignore */ }
        }
      }
      for (const id of Object.keys(local)) {
        if (!(id in merged)) { try { d.deleteKbEntry(id) } catch { /* ignore */ } }
      }
    },
    tsOf(it) { return Date.parse((it && it.updated_at) || '') || 0 },
  },

  skills: {
    collect() { return readTree(SKILLS_DIR) },
    apply(merged, local) { writeTree(SKILLS_DIR, merged, local) },
    tsOf() { return 0 },
  },

  extensions: {
    collect() { return readTree(EXT_DIR) },
    apply(merged, local) { writeTree(EXT_DIR, merged, local) },
    tsOf() { return 0 },
  },

  tasks: {
    collect() {
      const out = {}
      const arr = readJsonFile(TASKS_FILE, [])
      if (Array.isArray(arr)) for (const t of arr) if (t && t.id) out[t.id] = t
      return out
    },
    apply(merged) {
      const arr = Object.values(merged).sort((a, b) => String(a.id).localeCompare(String(b.id)))
      try {
        fs.mkdirSync(path.dirname(TASKS_FILE), { recursive: true })
        fs.writeFileSync(TASKS_FILE, JSON.stringify(arr, null, 2))
      } catch { /* ignore */ }
    },
    tsOf(it) { return Number(it && (it.updatedAt || it.updated_at || it.nextRun)) || 0 },
  },

  todos: {
    collect() {
      const arr = readJsonFile(path.join(DATA_DIR, 'todos.json'), [])
      return { _todos: Array.isArray(arr) ? arr : [] }
    },
    apply(merged) {
      const arr = (merged && merged._todos) || []
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true })
        fs.writeFileSync(path.join(DATA_DIR, 'todos.json'), JSON.stringify(arr, null, 1))
      } catch { /* ignore */ }
    },
    tsOf() { return 0 },
  },

  personas: {
    collect() {
      const j = readJsonFile(path.join(DATA_DIR, 'personas.json'), { items: [] })
      const out = {}
      if (j && Array.isArray(j.items)) for (const it of j.items) if (it && it.id) out[it.id] = it
      return out
    },
    apply(merged) {
      const items = Object.values(merged).sort((a, b) => String(a.id).localeCompare(String(b.id)))
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true })
        fs.writeFileSync(path.join(DATA_DIR, 'personas.json'), JSON.stringify({ items }, null, 2))
      } catch { /* ignore */ }
    },
    tsOf(it) { return Number(it && (it.updatedAt || it.updated_at)) || 0 },
  },

  mcp: {
    // 以 name 为 key（而非 id）：各设备自动预装的内置 MCP（如 boxplay）会生成不同
    // 随机 id，按 id 合并会在多设备间产生重复条目；按 name 合并天然去重。
    collect() {
      const arr = readJsonFile(path.join(DATA_DIR, 'mcp.json'), [])
      const out = {}
      if (Array.isArray(arr)) for (const x of arr) if (x && (x.name || x.id)) out[String(x.name || x.id)] = x
      return out
    },
    apply(merged) {
      const list = Object.values(merged).sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)))
      try {
        const m = require('./mcp.cjs')
        if (m && typeof m.saveConfig === 'function') { m.saveConfig(list); return }
      } catch { /* fallthrough */ }
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true })
        fs.writeFileSync(path.join(DATA_DIR, 'mcp.json'), JSON.stringify(list, null, 2))
      } catch { /* ignore */ }
    },
    tsOf() { return 0 },
  },

  localkv: {
    collect() {
      const j = readJsonFile(LOCALKV_FILE, {})
      return (j && j.v && typeof j.v === 'object') ? j.v : {}
    },
    apply(merged) {
      try {
        fs.mkdirSync(LYCLAW_HOME, { recursive: true })
        fs.writeFileSync(LOCALKV_FILE, JSON.stringify({ v: merged, ts: Date.now() }, null, 2))
      } catch { /* ignore */ }
    },
    tsOf() { return 0 },
  },
}

/* ─────────────────────────── 3 路合并 ─────────────────────────── */

/**
 * 3 路合并（keyed map）。
 * @param {object} localMap     本地当前 { id: item }
 * @param {object} remoteBlob   远端 { items: { id: { value, ts } }, tombstones: { id: ts } }
 * @param {object} snapHashes   上次同步快照 { id: hash }
 * @param {(item:any)=>number} tsOf 取条目时间戳
 * @param {object} localTsMap   本机上次检测到本地变化的时间戳 { id: ts }
 * @param {number} now
 * @returns {{items:object, tombstones:object, stats:object, nextLocalTs:object, remoteWins:boolean}}
 */
function mergeKeyed(localMap, remoteBlob, snapHashes, tsOf, localTsMap, now) {
  const remoteItems = (remoteBlob && remoteBlob.items) || {}
  const remoteTomb = (remoteBlob && remoteBlob.tombstones) || {}
  const snap = snapHashes || {}
  const ltsMap = localTsMap || {}
  const all = new Set([...Object.keys(localMap), ...Object.keys(remoteItems), ...Object.keys(remoteTomb), ...Object.keys(snap)])
  const items = {}
  const tombstones = {}
  const nextLocalTs = {}
  const stats = { localWins: 0, remoteWins: 0, conflicts: 0, deleted: 0 }

  for (const id of all) {
    const l = localMap[id]
    const r = remoteItems[id]
    const lh = l !== undefined ? hashItem(l) : null
    const rh = r !== undefined ? hashItem(r.value) : null
    const sh = snap[id] || null
    const rts = r ? (Number(r.ts) || 0) : (Number(remoteTomb[id]) || 0)

    // 双方内容一致 → 直接采用本地
    if (lh && lh === rh) { items[id] = l; continue }

    const localChanged = lh !== sh
    const remoteChanged = rh !== sh

    if (!localChanged && !remoteChanged) {
      if (l !== undefined) items[id] = l
      else if (r !== undefined) items[id] = r.value
      continue
    }
    if (localChanged && !remoteChanged) {
      if (l !== undefined) {
        items[id] = l
        nextLocalTs[id] = ltsMap[id] || tsOf(l) || now
        stats.localWins++
      } else {
        tombstones[id] = now
        stats.deleted++
      }
      continue
    }
    if (!localChanged && remoteChanged) {
      if (r !== undefined) { items[id] = r.value; stats.remoteWins++ }
      else { stats.deleted++ }
      continue
    }
    // 两边都变了 → 冲突：比时间戳
    stats.conflicts++
    const localTs = l !== undefined ? (ltsMap[id] || tsOf(l) || now) : (sh ? now : 0)
    if (l !== undefined && r === undefined) {
      if (localTs >= rts) { items[id] = l; nextLocalTs[id] = localTs }
      else { tombstones[id] = now; stats.deleted++ }
    } else if (l === undefined && r !== undefined) {
      if (rts > localTs) items[id] = r.value
      else { tombstones[id] = now; stats.deleted++ }
    } else if (l !== undefined && r !== undefined) {
      if (rts > localTs) items[id] = r.value
      else { items[id] = l; nextLocalTs[id] = localTs }
    }
  }

  // 远端墓碑保留（让其他设备也能收到删除），但已被本地条目覆盖的不留
  for (const [id, ts] of Object.entries(remoteTomb)) {
    if (items[id] === undefined) tombstones[id] = Math.max(Number(tombstones[id]) || 0, Number(ts) || 0)
  }
  // 过期墓碑清理
  for (const [id, ts] of Object.entries(tombstones)) {
    if (now - Number(ts) > TOMBSTONE_TTL_MS) delete tombstones[id]
  }

  return { items, tombstones, stats, nextLocalTs }
}

/* ─────────────────────────── 快照 ─────────────────────────── */

function loadSnapshot() {
  try {
    const j = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'))
    return j && typeof j === 'object' ? j : { v: 1, domains: {} }
  } catch { return { v: 1, domains: {} } }
}

function saveSnapshot(snap) {
  try { fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snap)) } catch { /* ignore */ }
}

/* ─────────────────────────── 同步主流程 ─────────────────────────── */

let syncing = false
let dirtyTimer = null
let autoTimer = null
let lastLocalTs = {}   // { domain: { id: ts } } —— 本次进程内记住本地变化时间

function getDomainList(scope) {
  return Object.keys(DOMAINS).filter(k => scope[k] !== false)
}

/** 把远端 blob 拆成 parts 写入 gist 文件表 */
function encodeDomainBlob(blob, key) {
  const enc = encryptBlob(blob, key)
  const parts = chunkString(enc, CHUNK_CHARS)
  return parts.map((d, i) => ({ name: `jtone-${blob._domain}-${i}.json`, content: JSON.stringify({ i, d }) }))
}

async function sync(opts) {
  const s = loadState()
  if (!s.token) return { ok: false, error: '未登录 GitHub' }
  if (!s.gistId || !s.syncId) return { ok: false, error: '尚未创建或加入同步账号' }
  const key = getKey(s)
  if (!key) return { ok: false, error: '缺少同步密钥（请重新登录或重新输入同步密码）' }
  if (syncing) return { ok: false, error: '正在同步中' }
  syncing = true
  const started = Date.now()
  const scope = { ...defaultScope(), ...(s.scope || {}) }
  try {
    const token = unwrapSecret(s.token)
    const gist = await readGist(token, s.gistId)
    const manifestRaw = gist.files['jtone-manifest.json'] || ''
    let manifest = { v: 1, syncId: s.syncId, parts: {} }
    let remoteDomains = {}
    if (manifestRaw) {
      try {
        manifest = decryptBlob(manifestRaw, key)
        for (const [domain, n] of Object.entries(manifest.parts || {})) {
          const parts = []
          for (let i = 0; i < Number(n); i++) {
            const raw = gist.files[`jtone-${domain}-${i}.json`]
            if (!raw) continue
            try { parts.push(JSON.parse(raw).d || '') } catch { /* ignore */ }
          }
          if (parts.length === Number(n)) {
            try { remoteDomains[domain] = decryptBlob(parts.join(''), key) } catch { /* 损坏则忽略该域 */ }
          }
        }
      } catch (e) {
        // 密码不对（或远端损坏）
        return { ok: false, error: '同步密码不正确，无法解密云端数据' }
      }
    }

    const snap = loadSnapshot()
    const snapDomains = snap.domains || {}
    const now = Date.now()
    const newSnap = { v: 1, domains: {}, at: now }
    const summary = { at: now, domains: {}, conflicts: 0 }
    const filesToWrite = {}
    const partsOut = {}

    const domainList = getDomainList(scope)
    let sessionIds = null
    if (domainList.includes('sessions')) {
      sessionIds = new Set()
    }

    for (const domain of domainList) {
      const impl = DOMAINS[domain]
      if (!impl) continue
      const localMap = impl.collect()
      const remoteBlob = remoteDomains[domain] || null
      const snapHashes = snapDomains[domain] || {}
      const localTsMap = lastLocalTs[domain] || {}
      const merged = mergeKeyed(localMap, remoteBlob, snapHashes, impl.tsOf, localTsMap, now)
      // mcp 域按 name 重新归键去重：各设备自动预装的内置服务（boxplay）随机 id 不同，
      // 旧快照按 id 存 —— 这里统一成 name 作为稳定键，避免多设备出现重复条目。
      if (domain === 'mcp') {
        const byName = {}
        for (const [k, item] of Object.entries(merged.items)) {
          const nk = String((item && (item.name || item.id)) || k)
          if (!(nk in byName) || localMap[k] !== undefined) byName[nk] = item
        }
        merged.items = byName
      }
      // 回写本地
      try { impl.apply(merged.items, localMap, { sessionIds }) } catch { /* ignore */ }
      if (domain === 'sessions') { for (const id of Object.keys(merged.items)) sessionIds.add(id) }
      // 快照
      const snapForDomain = {}
      for (const [id, item] of Object.entries(merged.items)) snapForDomain[id] = hashItem(item)
      newSnap.domains[domain] = snapForDomain
      lastLocalTs[domain] = merged.nextLocalTs || {}

      summary.domains[domain] = {
        local: Object.keys(localMap).length, remote: remoteBlob ? Object.keys(remoteBlob.items || {}).length : 0,
        merged: Object.keys(merged.items).length, ...merged.stats,
      }
      summary.conflicts += merged.stats.conflicts || 0

      // 构造推送 blob（与远端比较，变了才写）
      const blob = { v: 1, items: {}, tombstones: merged.tombstones || {} }
      for (const [id, item] of Object.entries(merged.items)) {
        const prev = remoteBlob && remoteBlob.items && remoteBlob.items[id]
        let ts
        if (prev && hashItem(prev.value) === hashItem(item)) ts = Number(prev.ts) || now
        else ts = merged.nextLocalTs[id] || impl.tsOf(item) || now
        blob.items[id] = { value: item, ts }
      }
      blob._domain = domain
      const remoteNormalized = remoteBlob ? { v: 1, items: remoteBlob.items || {}, tombstones: remoteBlob.tombstones || {} } : null
      const blobComparable = { v: 1, items: blob.items, tombstones: blob.tombstones }
      const changed = !remoteNormalized || hashItem(remoteNormalized) !== hashItem(blobComparable)
      if (changed) {
        const parts = encodeDomainBlob(blob, key)
        partsOut[domain] = parts.length
        for (const p of parts) filesToWrite[p.name] = p.content
        // 删除多余旧分块
        const oldN = Number((manifest.parts || {})[domain] || 0)
        for (let i = parts.length; i < oldN; i++) filesToWrite[`jtone-${domain}-${i}.json`] = null
      } else {
        partsOut[domain] = Number((manifest.parts || {})[domain] || 0)
      }
    }

    // 域被关闭但远端还有 → 保留原 manifest 项（不删远端数据）
    for (const [domain, n] of Object.entries(manifest.parts || {})) {
      if (!(domain in partsOut)) partsOut[domain] = n
    }

    const newManifest = { v: 1, syncId: s.syncId, updatedAt: now, parts: partsOut }
    const newManifestEnc = encryptBlob(newManifest, key)
    if (newManifestEnc !== manifestRaw) filesToWrite['jtone-manifest.json'] = newManifestEnc

    // meta（明文，含 salt + keyCheck，供新设备加入）
    const metaOld = readJsonFile0(gist.files['jtone-meta.json'])
    const devices = Array.isArray(metaOld && metaOld.devices) ? metaOld.devices.slice() : []
    const di = devices.findIndex(d => d && d.id === s.deviceId)
    const devRec = { id: s.deviceId, name: s.deviceName || os.hostname(), lastSeen: now }
    if (di >= 0) devices[di] = devRec; else devices.push(devRec)
    const meta = {
      v: 1, syncId: s.syncId, salt: s.salt, keyCheck: s.keyCheck,
      createdAt: (metaOld && metaOld.createdAt) || now, devices: devices.slice(-20),
    }
    const metaStr = JSON.stringify(meta)
    if (metaStr !== (gist.files['jtone-meta.json'] || '')) filesToWrite['jtone-meta.json'] = metaStr

    if (Object.keys(filesToWrite).length) {
      const files = {}
      for (const [name, content] of Object.entries(filesToWrite)) files[name] = content === null ? null : { content }
      await ghApi(token, 'PATCH', '/gists/' + s.gistId, { files })
    }

    saveSnapshot(newSnap)
    s.lastSyncAt = now
    s.lastError = ''
    s.lastSummary = summary
    saveState(s)
    return { ok: true, summary, durationMs: Date.now() - started }
  } catch (e) {
    const msg = String((e && e.message) || e)
    s.lastError = msg
    saveState(s)
    return { ok: false, error: msg }
  } finally {
    syncing = false
  }
}

function readJsonFile0(s) {
  try { return JSON.parse(String(s || '')) } catch { return null }
}

/* ─────────────────────────── 账号操作 ─────────────────────────── */

async function createAccount(password) {
  const s = loadState()
  if (!s.token || !s.account) throw new Error('请先登录 GitHub')
  if (!password || String(password).length < 6) throw new Error('同步密码至少 6 位')
  if (s.gistId) throw new Error('本机已存在同步账号（先退出再新建）')
  const token = unwrapSecret(s.token)
  const syncId = genSyncId()
  const salt = crypto.randomBytes(16).toString('base64')
  const key = deriveKey(password, salt)
  const keyCheck = encryptBlob({ ok: 1, syncId }, key)
  s.syncId = syncId
  s.salt = salt
  s.keyCheck = keyCheck
  s.key = wrapSecret(key.toString('base64'))
  s.deviceId = s.deviceId || crypto.randomUUID()
  s.deviceName = s.deviceName || os.hostname()

  const meta = { v: 1, syncId, salt, keyCheck, createdAt: Date.now(), devices: [{ id: s.deviceId, name: s.deviceName, lastSeen: Date.now() }] }
  const manifest = { v: 1, syncId, updatedAt: Date.now(), parts: {} }
  const g = await ghApi(token, 'POST', '/gists', {
    description: GIST_DESC_PREFIX + syncId,
    public: false,
    files: {
      'jtone-meta.json': { content: JSON.stringify(meta) },
      'jtone-manifest.json': { content: encryptBlob(manifest, key) },
    },
  })
  s.gistId = g.id
  saveState(s)
  const r = await sync({})
  return { syncId, gistId: g.id, sync: r }
}

async function joinAccount(syncIdRaw, password) {
  const s = loadState()
  if (!s.token || !s.account) throw new Error('请先登录 GitHub')
  if (!password) throw new Error('请输入同步密码')
  const syncId = normalizeSyncId(syncIdRaw)
  if (!syncId) throw new Error('同步码格式不正确（形如 JT1-XXXX-XXXX-XXXX-XXXX）')
  const token = unwrapSecret(s.token)
  const hit = await findGistBySyncId(token, syncId)
  if (!hit) throw new Error('未找到该同步码对应的云端数据（确认登录的是同一个 GitHub 账号）')
  const gist = await readGist(token, hit.id)
  const meta = readJsonFile0(gist.files['jtone-meta.json'])
  if (!meta || !meta.salt || !meta.keyCheck) throw new Error('云端元数据不完整')
  const key = deriveKey(password, meta.salt)
  let ok = false
  try { const c = decryptBlob(meta.keyCheck, key); ok = !!(c && c.ok) } catch { ok = false }
  if (!ok) throw new Error('同步密码不正确')
  s.syncId = syncId
  s.salt = meta.salt
  s.keyCheck = meta.keyCheck
  s.key = wrapSecret(key.toString('base64'))
  s.gistId = hit.id
  s.deviceId = s.deviceId || crypto.randomUUID()
  s.deviceName = s.deviceName || os.hostname()
  saveState(s)
  const r = await sync({})
  return { syncId, gistId: hit.id, sync: r }
}

function logout() {
  const s = loadState()
  // 保留设备名，清空账号与密钥
  const next = { ...defaultState(), deviceId: s.deviceId, deviceName: s.deviceName, autoSync: s.autoSync, scope: s.scope, clientId: s.clientId }
  saveState(next)
  try { fs.rmSync(SNAPSHOT_FILE, { force: true }) } catch { /* ignore */ }
  return { ok: true }
}

function updateSettings(patch) {
  const s = loadState()
  if (patch && typeof patch === 'object') {
    if (typeof patch.autoSync === 'boolean') s.autoSync = patch.autoSync
    if (typeof patch.clientId === 'string') s.clientId = patch.clientId.trim()
    if (typeof patch.deviceName === 'string' && patch.deviceName.trim()) s.deviceName = patch.deviceName.trim().slice(0, 40)
    if (patch.scope && typeof patch.scope === 'object') s.scope = { ...defaultScope(), ...(s.scope || {}), ...patch.scope }
  }
  saveState(s)
  return status()
}

function status() {
  const s = loadState()
  return {
    loggedIn: !!(s.token && s.account),
    account: s.account || null,
    hasAccount: !!(s.gistId && s.syncId && s.key),
    syncId: s.syncId || '',
    gistId: s.gistId || '',
    deviceId: s.deviceId || '',
    deviceName: s.deviceName || os.hostname(),
    autoSync: s.autoSync !== false,
    scope: { ...defaultScope(), ...(s.scope || {}) },
    lastSyncAt: s.lastSyncAt || 0,
    lastError: s.lastError || '',
    lastSummary: s.lastSummary || null,
    syncing: !!syncing,
    clientId: process.env.JTONE_GH_CLIENT_ID || s.clientId || '',
    ghCliAvailable: !!ghCliToken(),
  }
}

/* ─────────────────────────── 自动同步 ─────────────────────────── */

function markDirty() {
  const s = loadState()
  if (!s.token || !s.gistId || s.autoSync === false) return
  if (dirtyTimer) return
  dirtyTimer = setTimeout(() => {
    dirtyTimer = null
    sync({}).catch(() => {})
  }, 4000)
  try { if (dirtyTimer.unref) dirtyTimer.unref() } catch { /* ignore */ }
}

function startAutoSync() {
  if (autoTimer) return
  autoTimer = setInterval(() => {
    const s = loadState()
    if (!s.token || !s.gistId || s.autoSync === false) return
    if (syncing) return
    sync({}).catch(() => {})
  }, 60000)
  try { if (autoTimer.unref) autoTimer.unref() } catch { /* ignore */ }
}

function stopAutoSync() {
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null }
  if (dirtyTimer) { clearTimeout(dirtyTimer); dirtyTimer = null }
}

/* ─────────────────────────── localStorage 桥 ─────────────────────────── */

function getLocalKv() {
  const j = readJsonFile(LOCALKV_FILE, {})
  return { v: (j && j.v && typeof j.v === 'object') ? j.v : {}, ts: (j && j.ts) || 0 }
}

function setLocalKv(kv) {
  if (!kv || typeof kv !== 'object') return { ok: false, error: 'kv 必须是对象' }
  const clean = {}
  for (const [k, v] of Object.entries(kv)) {
    if (typeof k !== 'string' || k.length > 200) continue
    clean[k] = String(v == null ? '' : v).slice(0, 2 * 1024 * 1024)
  }
  try {
    fs.mkdirSync(LYCLAW_HOME, { recursive: true })
    fs.writeFileSync(LOCALKV_FILE, JSON.stringify({ v: clean, ts: Date.now() }))
  } catch { /* ignore */ }
  markDirty()
  return { ok: true, count: Object.keys(clean).length }
}

module.exports = {
  // 账号 / 登录
  status, loginWithToken, loginWithGhCli, deviceStart, devicePoll,
  createAccount, joinAccount, logout, updateSettings,
  // 同步
  sync, markDirty, startAutoSync, stopAutoSync,
  // localStorage 桥
  getLocalKv, setLocalKv,
  // 纯函数（测试用）
  stableStringify, hashItem, genSyncId, normalizeSyncId, deriveKey, encryptBlob, decryptBlob, mergeKeyed, defaultScope,
  // 常量
  LOCAL_SETTING_KEYS,
}
