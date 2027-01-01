#!/usr/bin/env node
/**
 * 巨天agent — 后端服务（单进程：静态文件 + Tool API）
 *
 * 本文件由 src/server/ 反推重建（原 serve.ts 源码在 v7.0.0 打包时丢失），
 * 构建命令：npm run build:server   （esbuild 产出根目录 serve.cjs）
 */
import * as http from 'http'
import * as https from 'https'
import * as fsp from 'fs/promises'
import * as path from 'path'
import * as fs from 'fs'
import * as crypto from 'crypto'
import * as cp from 'child_process'
import * as util from 'util'
import * as os from 'os'
import * as dns from 'dns'

// ─── 启动耗时插桩（v18.9.15 性能排查）：入口 → createServer → listen 三段打点，
// 输出 [boot] 行定位「点开应用到接口可用」的 3 秒花在哪一段。保留为常驻诊断日志。 ───
var __bootT0 = process.hrtime.bigint();
function __bootMs(): string { return (Number(process.hrtime.bigint() - __bootT0) / 1e6).toFixed(0) + 'ms'; }

var execAsync = util.promisify(cp.execFile);

// ─── 数据目录：统一在 ~/.lyclaw（2026-10 起废弃 ~/.laoyou-agent，启动时自动迁移）───
var HOME = os.homedir();
var LYCLAW_HOME = path.join(HOME, ".lyclaw");       // 主目录：data.db / skills / scheduled_tasks.json / skill_market.json
var DATA_DIR = path.join(LYCLAW_HOME, "data");      // 运行时数据：remote.json / 记忆 / 截图 / MCP 配置 / 旧消息存档
var LEGACY_HOME = path.join(HOME, ".laoyou-agent"); // 旧目录，搬空即删
// 迁移策略与 skills 相同：旧有新无才搬（绝不覆盖新数据），全部搬空才删旧目录；
// 任何一步失败都保留现场，下次启动重试。必须先于 MCP/DB 初始化执行。
(() => {
  try {
    if (!fs.existsSync(LEGACY_HOME)) return;
    fs.mkdirSync(DATA_DIR, { recursive: true });
    let moved = 0, failed = 0;
    const moveOne = (from, toDir) => {
      try {
        if (!fs.existsSync(from)) return;
        const dest = path.join(toDir, path.basename(from));
        if (fs.existsSync(dest)) return;
        fs.renameSync(from, dest);
        moved++;
      } catch { failed++; }
    };
    // data/ 下的运行时数据整体并入 ~/.lyclaw/data
    const legacyData = path.join(LEGACY_HOME, "data");
    if (fs.existsSync(legacyData)) {
      for (const name of fs.readdirSync(legacyData)) moveOne(path.join(legacyData, name), DATA_DIR);
      // 旧 remote.json 是服务端生成的配对随机数:新处已有则以新为准,旧的丢弃
      // (重新生成即可),否则 data/ 永远搬空不了,旧目录永远删不掉
      const legacyRemote = path.join(legacyData, "remote.json");
      if (fs.existsSync(legacyRemote)) { try { fs.rmSync(legacyRemote); } catch {} }
      try { fs.rmdirSync(legacyData); } catch { failed++; }
    }
    // 旧根下的散件,与旧布局保持一致(主目录根)
    moveOne(path.join(LEGACY_HOME, "scheduled_tasks.json"), LYCLAW_HOME);
    moveOne(path.join(LEGACY_HOME, "skill_market.json"), LYCLAW_HOME);
    // skills:子目录逐个并入。绝不整目录删除——旧目录里可能有新目录缺的技能
    // (实测就有 regex-tester);搬不动的(重名)留在原地,日志提示人工处理
    const legacySkills = path.join(LEGACY_HOME, "skills");
    if (fs.existsSync(legacySkills)) {
      const newSkills = path.join(LYCLAW_HOME, "skills");
      fs.mkdirSync(newSkills, { recursive: true });
      for (const name of fs.readdirSync(legacySkills)) moveOne(path.join(legacySkills, name), newSkills);
      let left = 0;
      try { left = fs.readdirSync(legacySkills).length; } catch {}
      if (left > 0) console.log(`[migrate] 旧 skills 有 ${left} 个重名条目未搬,保留在 ${legacySkills}`);
    }
    if (failed === 0) {
      let rest: string[] = [];
      try { rest = fs.readdirSync(LEGACY_HOME); } catch {}
      if (rest.length === 0) fs.rmdirSync(LEGACY_HOME);
    }
    if (moved || failed) console.log(`[migrate] ~/.laoyou-agent → ~/.lyclaw: moved=${moved} failed=${failed}`);
  } catch (e) { console.error("[migrate] failed:", e.message); }
})();

// ─── PYTHON_BIN 白名单（安全扫描复核：防环境变量被污染后启动任意程序）───
// 桌面启动器注入的是绝对路径（Resources/python-runtime/.../python3 或
// ...\Scripts\python.exe），手工配置常写 python / python3 / python3.11。
// 只放行这两类；带参数、shell 元字符、指向非 python 可执行文件的值一律回退 python3。
// spawn/execFile 用 argv 数组，这里收口是为了「程序选择」本身不被环境变量劫持。
function safePythonBin(raw) {
  var v = String(raw == null ? "" : raw).trim();
  if (!v) return "python3";
  // 已知解释器名：python / python3 / python3.11 / py / py.exe（Windows 启动器）
  if (/^(?:python|python3(?:\.\d+)?|py(?:\.exe)?)$/i.test(v)) return v;
  // 绝对路径：POSIX 用 path.isAbsolute，Windows 盘符（C:\...）单独认，
  // 这样在 macOS 上写 Windows 风格配置做校验时也不会误判。
  var isAbs = path.isAbsolute(v) || /^[a-zA-Z]:[\\/]/.test(v);
  if (isAbs && !/["'`$&|;<>\n\r]/.test(v)) {
    // 用正则提取末段而非 path.basename——后者在 POSIX 上不认 \ 分隔符，
    // 会把 Windows 风格绝对路径整条当成 basename（跨平台配置校验场景）。
    var base = String(v.split(/[\\/]/).pop() || "").toLowerCase();
    // 文件名本身必须是 python 解释器；路径里允许空格（带空格的应用安装目录很常见）
    if (/^python(?:w|3(?:\.\d+)?)?(?:\.exe|\.bat|\.cmd)?$/.test(base)) return v;
  }
  return "python3";
}

// ─── STT 常驻 worker：模型只加载一次，避免每次识别冷启动 python+import（提速关键）───
var _stt = { proc: null, buf: "", queue: [], current: null };
function _sttEnsure() {
  if (_stt.proc && _stt.proc.exitCode === null) return _stt.proc;
  const pyBin = safePythonBin(process.env.PYTHON_BIN);
  const sttScript = process.env.STT_SCRIPT || path.join(__dirname, "src", "shared", "stt.py");
  _stt.buf = ""; _stt.current = null;
  _stt.proc = cp.spawn(pyBin, [sttScript, "--serve"], {
    env: { ...process.env, PYTHONUNBUFFERED: "1", WHISPER_THREADS: "4" }, stdio: ["pipe", "pipe", "pipe"],
  });
  _stt.proc.stdout.on("data", (d) => {
    _stt.buf += d.toString("utf8");
    let nl;
    while ((nl = _stt.buf.indexOf("\n")) >= 0) {
      const line = _stt.buf.slice(0, nl); _stt.buf = _stt.buf.slice(nl + 1);
      if (_stt.current && (line.startsWith("RESULT\t") || line.startsWith("ERR:\t"))) {
        const c = _stt.current; _stt.current = null;
        if (line.startsWith("ERR:\t")) c.fail(new Error(line.slice(5))); else c.done(line.slice(7));
      }
    }
  });
  _stt.proc.on("error", () => { _stt.proc = null; });
  _stt.proc.on("exit", () => {
    _stt.proc = null;
    if (_stt.current) { const c = _stt.current; _stt.current = null; c.fail(new Error("stt worker 退出")); }
  });
  return _stt.proc;
}
function _sttPump() {
  if (_stt.current || !_stt.queue.length) return;
  const job = _stt.queue.shift();
  let proc;
  try { proc = _sttEnsure(); } catch (e) { job.reject(e); return; }
  let to = setTimeout(() => { if (_stt.current === ctx) { _stt.current = null; job.reject(new Error("识别超时")); _sttPump(); } }, 60000);
  const ctx = {
    done: (t) => { clearTimeout(to); _stt.current = null; job.resolve(t); _sttPump(); },
    fail: (e) => { clearTimeout(to); _stt.current = null; job.reject(e); _sttPump(); },
  };
  _stt.current = ctx;
  try { proc.stdin.write(job.path + "\n"); } catch (e) { ctx.fail(e); }
}
function sttTranscribe(wavPath) {
  return new Promise((resolve, reject) => { _stt.queue.push({ path: wavPath, resolve, reject }); _sttPump(); });
}

/**
 * 系统语音兜底（v13.3）：Edge TTS 需要联网，微软服务偶发 403/限流。
 * 三个桌面平台各有离线合成器，逐平台调用，产出可直接播放的音频。
 * 手机端没有系统合成器 → 前端自动回退浏览器 speechSynthesis。
 */
async function cloudAsr(audioBuf, mime) {
  let base = "", key = "", model = "";
  try {
    for (const r of (allSettings())) {
      if (r.key === "apiBaseUrl") base = String(r.value || "");
      if (r.key === "apiKey") key = String(r.value || "");
      if (r.key === "asrModel") model = String(r.value || "");
    }
  } catch { /* 设置读不到就走失败分支 */ }
  if (!base || !key || key.indexOf("****") >= 0 || key === "free" || key === "keyless") {
    throw new Error("未配置可用的模型服务（云端识别需要 API Key）");
  }
  let b = base.trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(b)) b = b.replace(/\/chat\/completions$/i, "");
  const ext = /webm/i.test(mime) ? "webm" : /mp4|m4a|aac/i.test(mime) ? "m4a" : /ogg/i.test(mime) ? "ogg" : /mp3|mpeg/i.test(mime) ? "mp3" : "wav";
  const form = new FormData();
  form.append("file", new Blob([audioBuf], { type: mime || "audio/wav" }), "audio." + ext);
  form.append("model", model || "whisper-1");
  const r = await fetch(`${b}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(120e3),
  });
  if (!r.ok) {
    const errText = (await r.text().catch(() => "")).slice(0, 300);
    throw new Error(`云端识别 HTTP ${r.status}${errText ? "：" + errText : ""}`);
  }
  const data = await r.json().catch(() => null);
  const text = String(data?.text || "").trim();
  if (!text) throw new Error("云端识别未返回文本");
  return text;
}
// SQLite 设置存储（与开发版共用 ~/.lyclaw/data.db，避免 settings.json 双源不一致）
var PKG = (() => { try { return require("./package.json"); } catch (e) { return { version: "unknown" }; } })();
var sharedDb = null;
/* ─── MCP（Model Context Protocol）客户端管理器 — v5.0 学自 Zode ─── */
var mcp = (() => { try { const m = require("./src/shared/mcp.cjs"); m.init(DATA_DIR); return m; } catch (e) { console.error("mcp.cjs load failed:", e.message); return null; } })();
try { sharedDb = require("./src/shared/db.cjs"); } catch (e) { console.error("db.cjs load failed:", e.message); }

/* ─── BoxPlay（v19.2.0）：CLI 探测 + 共享 Skills 预装 + MCP 自动注册 ───
 * 目标「AI 完整预装所有功能」：把 boxplay mcp（24 个工具）注册为内置 MCP 服务，
 * AI 侧经 /api/mcp/tools 合并进工具清单（useChat.ts），四个官方 Skill 复制进
 * 应用技能库让 list_skills/load_skill 可见。全幂等：用户手动停用的服务不重启。 */
type BoxplayProvision = { ok: boolean; cached?: boolean; error?: string; cli?: string; mcp?: string; skills?: { installed: string[]; skipped: string[]; missing: string[] } };
type McpServerRow = { id: string; name: string; command?: string; enabled?: boolean; running?: boolean; toolCount?: number | null; lastError?: string };
var boxplay = (() => { try { return require("./src/shared/boxplay.cjs"); } catch (e) { console.error("boxplay.cjs load failed:", e.message); return null; } })();
var __boxplayReady = false;
function ensureBoxplayIntegration(force?: boolean): BoxplayProvision {
  try {
    if (!boxplay) return { ok: false, error: "boxplay.cjs 未加载" };
    if (__boxplayReady && !force) return { ok: true, cached: true };
    const cli = boxplay.detectCli();
    if (!cli) return { ok: false, error: "未检测到 boxplay CLI（npm i -g boxplay-cli 或 boxplay setup）" };
    const skills = boxplay.installSkills();
    let mcpState = "skipped";
    if (mcp) {
      const list = mcp.listServers() as McpServerRow[];
      const cur = list.find((x) => x.id === "boxplay" || x.name === "boxplay");
      const want = { id: "boxplay", name: "boxplay", type: "stdio", command: cli, args: ["mcp"], enabled: true };
      if (!cur) { mcp.upsertServer(want); mcpState = "added"; }
      else if (cur.enabled === false && !force) { mcpState = "disabled-by-user"; }
      else if (cur.command !== cli) { mcp.upsertServer({ ...want, enabled: cur.enabled !== false }); mcpState = "path-updated"; }
      else mcpState = "already";
    }
    __boxplayReady = true;
    return { ok: true, cli, skills, mcp: mcpState };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

/* ─── jtagent one（v19.3.0）：零服务器账号同步 ───
 * 账号 = GitHub 账号；存储 = 用户自己的私有 Gist；数据 E2E 加密。
 * 模块自带同步主流程与自动同步定时器，这里只暴露 HTTP 端点。 */
var jtagentOne = (() => { try { return require("./src/shared/jtagentOne.cjs"); } catch (e) { console.error("jtagentOne.cjs load failed:", e.message); return null; } })();

// ─── 文件空间（v13.8）：默认工作区自动就位，用户无需手动创建文件夹 ───
// 位置：数据目录下的 workspace（桌面 ~/.lyclaw/workspace，手机 filesDir/.lyclaw/workspace）
// 手机本地版/桌面端统一从这里起步；用户之后可在设置里改成任何目录。
var DEFAULT_WORKSPACE = path.join(LYCLAW_HOME, "workspace");
try { fs.mkdirSync(DEFAULT_WORKSPACE, { recursive: true }); } catch (e) { console.error("workspace mkdir:", e.message); }
// 首次放一个引导文件，打开文件空间不至于空空如也
try {
  const welcomeFile = path.join(DEFAULT_WORKSPACE, "开始这里.txt");
  if (!fs.existsSync(welcomeFile)) {
    fs.writeFileSync(welcomeFile, [
      "这是你的文件空间。",
      "",
      "· Agent 生成的文件、你让 AI 写的代码、调研产出的报告都在这里",
      "· 桌面端：代码模式的文件树直接浏览；侧栏「打开工作目录」一键定位",
      "· 手机端：底部「文件」页就是这里",
      "· 想换位置：设置 → 工作区，改成任意目录即可",
      "",
      "—— 巨天 Agent",
    ].join("\n"));
  }
} catch { /* 只读环境跳过 */ }
// 一次性迁移：设置里没有 workDir 时写入默认值（前端会自动带上它发请求）
try {
  if (sharedDb) {
    const cur = sharedDb.getSetting("workDir");
    if (!cur || !String(cur).trim()) sharedDb.setSetting("workDir", DEFAULT_WORKSPACE);
  }
} catch (e) { console.error("workDir 迁移:", e.message); }
/**
 * 数据库不可用时的安全代理。
 *
 * db.cjs 加载失败（原生模块 ABI 不匹配、文件损坏、权限问题）时 sharedDb 为 null，
 * 而全文件有 70+ 处直接调用它的方法——每一处都会抛 TypeError，用户看到的是
 * 「Cannot read properties of null」这类内部错误，无从判断该怎么办。
 *
 * 代理的行为：查询类方法返回空数组/空对象/null，写入类方法静默 no-op，
 * 并只记录一次警告（避免刷屏）。这样界面能正常打开、功能降级，而不是整片报错。
 */
function makeDbFallback() {
  // v12.9：换 jsondb（真实落盘的完整降级）——better-sqlite3 是原生模块，
  // Android(Termux/bionic) 等环境加载不了。之前这里是"空读+写丢弃"的
  // 占位代理：界面能开，但 API Key 存不上、对话全丢，等于不可用。
  // jsondb 实现了对话核心 API（会话/消息/设置/记忆/代码项目），
  // 知识库向量检索诚实降级为空集。
  try {
    var J = require("./src/shared/jsondb.cjs");
    console.warn("[db] better-sqlite3 不可用，已切换 JSON 文件存储（对话/知识库数据照常保存）");
    // v14.11.2：降级必须可见——此前静默切换，用户「知识库不会保存」却无从得知。
    // 推一条系统通知（通知中心会展示），并告知数据仍完整落盘、只是向量检索降级。
    try {
      pushServerNotice({ type: "system", title: "已切换到兼容存储", body: "本机缺少匹配的 SQLite 原生模块，已自动使用 JSON 存储：对话、设置与知识库均正常保存，仅向量相似度检索降级。如需完整能力请重装对应架构的完整安装包。" });
    } catch { /* 通知失败不影响降级 */ }
    return J.createJsonDb(path.join(DATA_DIR, "data.json"));
  } catch (e) {
    console.error("[db] jsondb 初始化失败，功能将严重降级:", e.message);
    var warned2 = false;
    return new Proxy({}, {
      get(_t, prop) {
        if (typeof prop !== "string") return undefined;
        if (!warned2) { warned2 = true; }
        if (/^(get|list|search|all|find|has)/i.test(prop)) {
          return (..._a) => (prop.startsWith("getAll") || prop.startsWith("list") || prop.startsWith("search") ? [] : null);
        }
        return () => undefined;
      },
    });
  }
}
var db = sharedDb || makeDbFallback();
// 数据层可用性：sqlite（桌面）或 jsondb（手机/降级）都视为"有库"。
// 只有两者皆无（极端故障）才走"数据库不可用"分支。
var hasDb = !!sharedDb || db.__jsondb === true;

// v16.3.4：统一设置读取判据——此前 15 处用 sharedDb（better-sqlite3）判空，
// 安卓 jsondb 降级时全部返回 []，导致服务端拿不到真 apiKey/model，
// /api/llm-proxy 回退失效报 400「尚未配置模型服务」。jsondb 是合法库，判据必须是 hasDb。
function allSettings() {
  try { return hasDb ? db.getAllSettings() : [] } catch { return [] }
}
// 空会话清理模块（判据与选集都有测试）—— 与前端共用 src/shared/sessionCleanup.ts
var CLEANUP_MOD = (() => { try { return require("./src/shared/sessionCleanup.cjs"); } catch (e) { console.error("sessionCleanup.cjs load failed:", e.message); return null; } })();
// 工具参数校验（严格化）：规格表 + 覆盖提醒，见 shared/toolArgs（有测试）
var ARGS_MOD = (() => { try { return require("./src/shared/toolArgs.cjs"); } catch (e) { console.error("toolArgs.cjs load failed:", e.message); return null; } })();
// 公告解析（GitHub 仓库 docs/notice.md → 进应用自动读取显示）
var ANNOUNCE_MOD = (() => { try { return require("./src/shared/announcement.cjs"); } catch (e) { console.error("announcement.cjs load failed:", e.message); return null; } })();
var SHELL_GUARD = (() => { try { return require("./src/shared/shellGuard.cjs"); } catch (e) { console.error("shellGuard.cjs load failed:", e.message); return null; } })();
// 巨天安全（v14.12.0）：危险命令拦截 / 注入扫描 / 密钥屏蔽 + {{KEY}} 占位符 / 安全记录
var SHIELD = (() => { try { return require("./src/shared/securityShield.cjs"); } catch (e) { console.error("securityShield.cjs load failed:", e.message); return null; } })();
// 恶意命令库：内置精选（Sigma/LOLBAS 提炼）+ 远程更新叠加（Gitee 镜像 raw，失败回落内置）
interface MalPackPattern { p: string; k?: string; r?: string }
interface MalPack { version?: string; patterns?: MalPackPattern[] }
type MalRule = { kind: string; reason: string; re: RegExp }
var MAL_PACK: MalPack | null = (() => { try { return require("./src/shared/maliciousPack.json"); } catch (e) { return null; } })();
var MAL_REMOTE: MalPack | null = null;
var MAL_COMPILED: MalRule[] | null = null;
function malLoadRemote() {
  MAL_REMOTE = null;
  try { MAL_REMOTE = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "malicious-commands-remote.json"), "utf-8")); } catch { /* 无远程库 */ }
  MAL_COMPILED = null;
}
function malRules(): MalRule[] {
  if (!SHIELD) return [];
  if (!MAL_COMPILED) {
    const out: MalRule[] = [];
    const seen = new Set<string>();
    const addOne = (pack: MalPack | null) => {
      if (!pack || !Array.isArray(pack.patterns)) return;
      for (const p of pack.patterns.slice(0, 3000)) {
        if (!p || typeof p.p !== "string" || p.p.length > 500 || seen.has(p.p)) continue;
        seen.add(p.p);
        try { out.push({ kind: String(p.k || "恶意命令").slice(0, 40), reason: String(p.r || "命中恶意命令库").slice(0, 120), re: new RegExp(p.p, "i") }); } catch { /* 跳过坏正则 */ }
      }
    };
    addOne(MAL_PACK); addOne(MAL_REMOTE);
    MAL_COMPILED = out;
  }
  return MAL_COMPILED;
}
malLoadRemote();
var nodeCrypto = require("crypto");
var CRON_MOD = (() => { try { return require("./src/shared/cron.cjs"); } catch (e) { console.error("cron.cjs load failed:", e.message); return null; } })();
var PERMISSION_MOD = (() => { try { return require("./src/shared/permission.cjs"); } catch (e) { console.error("permission.cjs load failed:", e.message); return null; } })();
var AGENT_LOOP = (() => { try { return require("./src/shared/agentLoop.cjs"); } catch (e) { console.error("agentLoop.cjs load failed:", e.message); return null; } })();
// v18.3.0：失败恢复模块（结构化恢复路线，独立编译的 cjs 旁加载）
var FAILURE_RECOVERY = (() => { try { const m = require("./src/shared/failureRecovery.cjs"); return () => new (m.FailureRecovery)(); } catch (e) { console.error("failureRecovery.cjs load failed:", e.message); return null; } })();
// v18.4.0：长任务跨会话编排（mission tracker）——目标可跨会话持续推进
var MISSION_MOD = (() => { try { return require("./src/shared/missionTracker.cjs"); } catch (e) { console.error("missionTracker.cjs load failed:", e.message); return null; } })();
var MISSION_TRACKER = MISSION_MOD ? new MISSION_MOD.MissionTracker({
  load: () => { try { return loadJson("missions.json").items || []; } catch { return [] } },
  save: (items) => { try { saveJson("missions.json", { items }); } catch {} },
}) : null;
// JT Core Ultra（v15.0.0）：移植 gemini-cli/OpenHands 护栏的高端内核，与 JT Core Pro+ 并存
var ULTRA_LOOP = (() => { try { return require("./src/shared/jtCoreUltra.cjs"); } catch (e) { console.error("jtCoreUltra.cjs load failed:", e.message); return null; } })();
// JT Core Auto（v17.1.0）：叠加自主目标闭环的内核（评估器 + 停滞检测 + 自动续跑）
var AUTO_LOOP = (() => { try { return require("./src/shared/autoCore.cjs"); } catch (e) { console.error("autoCore.cjs load failed:", e.message); return null; } })();
// JT Core Super（v18.0.0）：超级内核——全自动分析/规划/路由/选模/护栏/自适应
var SUPER_LOOP = (() => { try { return require("./src/shared/superCore.cjs"); } catch (e) { console.error("superCore.cjs load failed:", e.message); return null; } })();
// 内核引擎白名单（单一来源，GET/POST/run 共用；v18.0.0 加入 super）
var ENGINE_WHITELIST = ["vercel", "server", "client", "ultra", "harness", "auto", "super"];
var ULTRA_TOOLS = (() => { try { return require("./src/shared/ultraTools.cjs"); } catch (e) { return null; } })();
var ULTRA_PROMPTS = (() => { try { return require("./src/shared/ultraPrompts.cjs"); } catch (e) { return null; } })();
var WORKFLOW_MOD = (() => { try { return require("./src/shared/workflow.cjs"); } catch (e) { console.error("workflow.cjs load failed:", e.message); return null; } })();
// 联网搜索域（Bing/DDG/SearXNG/Electron 多引擎聚合 + 缓存）
var SEARCH_MOD = (() => { try { return require("./src/shared/websearch.cjs"); } catch (e) { console.error("websearch.cjs load failed:", e.message); return null; } })();
// TTS 域（系统语音兜底 + 多格式缓存）
var TTS_MOD = (() => { try { return require("./src/shared/tts.cjs"); } catch (e) { console.error("tts.cjs load failed:", e.message); return null; } })();
var ttsExecFile = util.promisify(cp.execFile);
// 真实技能市场（anthropics/skills 官方 + superpowers 社区）的纯逻辑：frontmatter 解析、白名单、限额
var SKILL_MARKET_MOD = (() => { try { return require("./src/shared/skillMarket.cjs"); } catch (e) { console.error("skillMarket.cjs load failed:", e.message); return null; } })();
var TOOL_SPECS = ARGS_MOD ? ARGS_MOD.TOOL_SPECS : {};
var validateArgs = ARGS_MOD ? ARGS_MOD.validateArgs : () => ({ ok: true });
var overwriteWarning = ARGS_MOD ? ARGS_MOD.overwriteWarning : () => null;
// 空会话清理：应用每次冷启动建一个默认对话，用户没打字就留下"新对话"。
// 反复启动会让侧栏被几十条空会话淹没，且界面上与真实会话无从分辨。
//
// 时机很关键：原先只在启动时跑一次。实测发现用户可能几天不重启应用
// （app.asar 是 10/16 的，到 10/18 仍在跑同一个进程），于是空会话一直
// 堆着、清理从没执行过。现在改为「启动时 + 每小时」都跑。
//
// 保护集：调用方传入"当前打开的会话"，避免清掉用户正在看的那条。
function runEmptyCleanup(protectIds) {
  try {
    if (!CLEANUP_MOD || !sharedDb || typeof sharedDb.listSessions !== "function") return 0;
    if (typeof sharedDb.messageCounts !== "function") return 0;
    var all = db.listSessions() || [];
    // messageCounts() 只返回"有消息"的会话，零消息的会话不在结果里。
    // 必须按会话列表补齐缺失项为 0，否则它们会被 isEmptySession 的
    // "缺计数不误删"规则判成非空，清理永远删不到东西。
    var raw = sharedDb.messageCounts();
    var counts = new Map();
    for (var s of all) {
      var id0 = String(s.id);
      counts.set(id0, Number(raw[id0] || 0));
    }
    var empties = all.filter(function (s) { return counts.get(String(s.id)) === 0; });
    if (!CLEANUP_MOD.shouldCleanup(empties.length)) return 0;
    var ids = CLEANUP_MOD.pickEmptySessions(all, counts, protectIds || new Set(), empties.length);
    for (var id of ids) { try { db.deleteSession(id); } catch (e) {} }
    if (ids.length) console.log("已清理空会话:", ids.length);
    return ids.length;
  } catch (e) { console.error("空会话清理失败:", e.message); return 0; }
}
// 启动时跑一次（此刻还没有用户打开的 tab，保护集为空）
var _EMPTY_CLEANUP = runEmptyCleanup(new Set());
// AI 角色模块（预置角色 / 免责声明 / 系统提示构造）—— 与前端共用 src/shared/personas.ts
// OpenCode Zen 免费车道：请求构造与判定（与前端共用 src/shared/opencodeZen.ts）
var ZEN_MOD = (() => { try { return require("./src/shared/opencodeZen.cjs"); } catch (e) { console.error("opencodeZen.cjs load failed:", e.message); return null; } })();
// 用户扩展层 UXL（v14.11）：旁加载 .cjs，与 skillMarket 同款 try/catch 降级
var EXT_MOD = (() => { try { return require("./src/shared/extensionsHost.cjs"); } catch (e) { console.error("extensionsHost.cjs load failed:", e.message); return null; } })();
var isZenBase = ZEN_MOD ? ZEN_MOD.isZenBase : () => false;
var zenEndpoint = ZEN_MOD ? ZEN_MOD.zenEndpoint : () => "/chat/completions";
var zenHeaders = ZEN_MOD ? ZEN_MOD.zenHeaders : () => ({});
var zenBody = ZEN_MOD ? ZEN_MOD.zenBody : (_m, b) => b;
var chatToResponsesShape = ZEN_MOD ? ZEN_MOD.chatToResponsesShape : (b) => b;
var mintSessionId = ZEN_MOD ? ZEN_MOD.mintSessionId : () => "";
var mintRequestId = ZEN_MOD ? ZEN_MOD.mintRequestId : () => "";
var withFingerprintTools = ZEN_MOD ? ZEN_MOD.withFingerprintTools : (t) => t;
var PERSONA_MOD = (() => { try { return require("./src/shared/personas.cjs"); } catch (e) { console.error("personas.cjs load failed:", e.message); return null; } })();
var PRESET_PERSONAS = PERSONA_MOD ? PERSONA_MOD.PRESET_PERSONAS : [];
var PERSONA_DISCLAIMER = PERSONA_MOD ? PERSONA_MOD.DISCLAIMER : { disclaimer: [], privacy: [] };
// QQ 官方机器人 AccessToken 缓存（2 小时有效）：必须活在模块级，
// 放在请求 handler 里等于每次请求都重新换取，缓存永不命中
var qqTokenCache = { key: "", token: "", expiresAt: 0 };
var PORT = parseInt(process.env.PORT || "3211");
// ─── 仅限 App 内访问（v12.2）──────────────────────────────────────────────
// 这个应用本质是"本地网页"，但桌面窗口打开的是 http://localhost:3211，
// 于是同一台机器上任何浏览器/任何网页都能直接访问它——包括读走 API Key、
// 调 /api/tools/execute 执行任意命令。
//
// 对策：主进程每次启动生成一个随机令牌，注入 APP_UI_TOKEN 环境变量，
// 并把窗口导航到 http://localhost:3211/?app=<token>。
// 前端首次带上这个 token 后换成 HttpOnly Cookie 并跳回干净 URL；
// 没有 token 的浏览器访问（含地址栏手输、其他程序、恶意页面）一律回拦截页。
//
// 为什么不用"只绑 127.0.0.1"：那只能挡局域网，挡不住本机浏览器，
// 而用户要的正是"不要在 App 外面打开"。
// 为什么还保留 LAN 远程：远程分享走单独配对码门卫，与这条路径互不影响。
var APP_UI_TOKEN = String(process.env.APP_UI_TOKEN || "");
// 未注入时（独立跑 node serve.cjs / 测试）不做 App 限制，否则无法调试
var APP_UI_ONLY = APP_UI_TOKEN.length >= 16;
var UI_COOKIE = "jt_ui";
var MAX_OUT = 512 * 1024;
var DIST = path.join(__dirname, "dist");
var MIME = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};
var IS_WIN = process.platform === "win32";

// 安卓判定（v13.8.1）：linux 内核 + /system/bin 是 Android 特征。
// 安卓没有 zsh/bash（本地版 APK 里也没有 Termux），只有系统 toybox sh。
var IS_ANDROID = process.platform === "linux" && (function () { try { return fs.existsSync("/system/bin/sh"); } catch { return false; } })();
// 各平台执行命令的 shell：安卓 sh（toybox）、mac/linux zsh→bash→sh 探测降级、
// win powershell。v18.9.6：此前硬编码 zsh——macOS Catalina(10.15) 之前默认
// shell 是 bash 3.2，老 Intel Mac 上若没装 zsh，所有命令工具直接 spawn ENOENT。
// 用 which 探测真实存在的 shell，逐个降级，保证低版本系统可用。
function pickShell(): string {
  if (IS_WIN) return "powershell.exe"
  if (IS_ANDROID) return "sh"
  const candidates = ["zsh", "bash", "sh"]
  for (const name of candidates) {
    try {
      // PATH 里逐个找；不用 execFile（避免在 shell 初始化阶段依赖 shell）
      const paths = String(process.env.PATH || "").split(path.delimiter)
      for (const dir of paths) {
        const full = path.join(dir || ".", name)
        if (fs.existsSync(full)) { try { fs.accessSync(full, fs.constants.X_OK); return full } catch {} }
      }
    } catch {}
  }
  return "sh" // 兜底：任何 POSIX 系统都有 sh
}
var SHELL_BIN = pickShell();
function shellArgs(command) {
  if (IS_WIN) return ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + command];
  return ["-c", command];
}
var USER_HOME = process.env.HOME || process.env.USERPROFILE || (IS_WIN ? "C:\\Users" : os.homedir());
// macOS 的 os.tmpdir() 是 /var/folders/…，不在原来的白名单里——工具读临时
// 文件会被"路径不允许"挡住（写测试时才暴露：原先用硬编码 /tmp 碰巧能过）。
// Windows 的 temp 在 %USERPROFILE%\AppData\Local\Temp，但 CI runner 上
// TEMP/TMP 可能指向别处（或 USERPROFILE 未注入子进程），靠前缀推断不可靠。
// 直接把 os.tmpdir() 加进白名单——这是权威来源，比任何猜测都稳。
var ALLOWED = [USER_HOME, "/tmp", "/Users", "/opt", "/usr/local", os.tmpdir()];
if (!IS_WIN && fs.existsSync("/var/folders")) ALLOWED.push("/var/folders");
// 目录包含判断必须带路径分隔符，否则 /Users/evilx 会被 /Users 前缀放行
var ok = (p) => {
  const rp = path.resolve(p);
  return ALLOWED.some((b) => {
    const rb = path.resolve(b);
    if (rp === rb || rp.startsWith(rb + path.sep)) return true;
    // Windows 文件系统不区分大小写：USERPROFILE 是 C:\Users\me，模型常写
    // c:\users\me，逐字比较会把合法路径挡成「路径不允许」。
    // 只在 Win 上放宽——POSIX 大小写敏感，/Users/a 不能因此摸到 /users。
    if (IS_WIN) {
      const lr = rp.toLowerCase(), lb = rb.toLowerCase();
      return lr === lb || lr.startsWith(lb + "\\");
    }
    return false;
  });
};
// 技能/记忆等以名称作为目录名的场景，统一白名单清洗，杜绝 ../ 穿越
var sanitizeName = (n) => String(n || "").replace(/[^a-z0-9_-]/gi, "_").replace(/^_+|_+$/g, "").slice(0, 64);
// 解析后强制校验目标仍在基准目录内（防御 symlink/编码组合）。
// 名称被清洗即说明含非法字符（../、/、中文等），直接拒绝而非静默改写——
// 静默改写会让「删除 ../../x」返回成功却什么都没删，调用方无法感知
function resolveWithin(baseDir, name) {
  const raw = String(name || "");
  const clean = sanitizeName(raw);
  if (!clean || clean !== raw) return null;
  const base = path.resolve(baseDir);
  const full = path.resolve(base, clean);
  return full === base || full.startsWith(base + path.sep) ? full : null;
}
// ─── SSRF 防护（web_fetch / http_request 共用）───
// 这两个工具的 URL 来自模型输出，而模型输出可能被网页内容里的指令污染。
// 不设防时可以被诱导去打：
//   · 169.254.169.254 云元数据接口（偷临时凭证）
//   · 127.0.0.1:3211 本应用自己的管理接口（本地请求不带 Origin 门卫限制，
//     能读到 /api/settings 里的 API Key）
//   · 内网其他主机（扫端口、打内部服务）
var isIpLiteral = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || s.includes(":");
var isPrivateIp = (ip) => {
  var s = String(ip || "").toLowerCase().replace(/^::ffff:/, "").replace(/^\[|\]$/g, "");
  if (s.includes(":")) {
    if (s === "::1" || s === "::") return true;
    var head = s.split(":")[0] || "0";
    var h = parseInt(head, 16);
    if (isNaN(h)) return true; // 解析不了按私有处理，宁枉勿纵
    if ((h & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
    if ((h & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
    if ((h & 0xff00) === 0xff00) return true; // 组播
    return false;
  }
  var p = s.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  var a = p[0], b = p[1];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // 链路本地 / 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // 组播与保留段
  // 有意不拦 198.18.0.0/15 等基准/文档段：Clash、Surge 等代理工具的
  // fake-IP 模式正是用 198.18.x.x 承载被劫持的域名，拦了会让这类用户的
  // web_fetch 全部失效；而这些段里也没有 SSRF 真正想要的目标
  return false;
};
// 返回规范化后的 URL；不合法则抛错（调用方统一转成 {success:false, error}）
async function assertFetchableUrl(rawUrl) {
  var u;
  try { u = new URL(String(rawUrl || "")); } catch { throw new Error("URL 不合法"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("仅支持 http/https 链接");
  var host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Error("缺少主机名");
  var port = u.port ? parseInt(u.port, 10) : (u.protocol === "https:" ? 443 : 80);
  // 本应用自己的管理接口：域名解析到哪儿都拦（端口即身份）
  var isLocalName = host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost");
  if (isLocalName && port === PORT) throw new Error("不允许访问本应用自身的管理接口");
  if (isIpLiteral(host)) {
    if (isPrivateIp(host)) throw new Error("不允许访问内网或本机地址");
    return u;
  }
  var addrs = await dns.promises.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new Error("域名无法解析");
  for (var one of addrs) if (isPrivateIp(one.address)) throw new Error("目标主机解析到内网或本机地址，已阻止（防 SSRF）");
  // 已知边界：解析后到真正发起请求之间存在 DNS 重绑定窗口（TOCTOU）。
  // 彻底封死需要把连接钉到已校验的 IP 上，本地工具场景先以这道屏障为主
  return u;
}
// 带 SSRF 校验的有界重定向跟随：仍然自动跟随跳转（否则大量站点直接不可用），
// 但每一跳都重新过一遍 assertFetchableUrl——否则一个公网 URL 302 到
// 169.254.169.254 就把前面的防护全部绕过了
async function fetchGuarded(startUrl, opts) {
  var cur = new URL(startUrl);
  for (var hop = 0; hop < 6; hop++) {
    await assertFetchableUrl(cur.toString());
    var r = await fetch(cur, { ...opts, redirect: "manual" });
    var loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc) {
      cur = new URL(loc, cur);
      continue;
    }
    return r;
  }
  throw new Error("重定向次数过多");
}
// ─── 工作区（设置中指定，实时生效）───
var globalWorkDir = "";
function setWorkDir(dir) {
  globalWorkDir = (dir || "").trim();
}
function resolveWork(p) {
  var base = globalWorkDir || USER_HOME;
  if (!p) return path.resolve(base);
  return path.resolve(base, p);
}
// 工作目录兜底：目录不存在时回落到用户主目录（避免 spawn ENOENT，例如换机器后旧工作区路径失效）
function safeCwd(cwd) {
  const candidate = cwd || globalWorkDir || USER_HOME;
  try { if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate; } catch {}
  return USER_HOME;
}
// ─── CORS / Origin 门卫 ───
// 前后端同源（前端 fetch 一律用相对路径，remote.html 亦然），因此根本不需要放开 CORS。
// 旧实现对所有响应回 `Access-Control-Allow-Origin: *`，导致任意网页的 JS 可直接
// fetch('http://localhost:3211/api/settings') 读走用户 API Key，并调用 /api/tools/execute。
// 现在：只对同源/本机可信来源回显 CORS，其余请求一律不带 CORS 头（由浏览器拦截）。
var isTrustedOrigin = (origin, host) => {
  if (!origin) return true; // 同源请求无 Origin 头；Electron file:// 与 curl 属此类
  var o = String(origin);
  // 注意：`Origin: null` 不可信。sandbox iframe / file:// 页面都能发出这种请求，
  // 足以绕过 CORS 读到密钥，故只放行本机 http(s) 来源。
  //
  // v12.2 收紧：原来 `localhost(?:\d+)?` 放行**任意端口**——用户本机任何
  // 开发服务器（localhost:3000/8080/…）上跑的页面都能 fetch 到本应用并读走
  // API Key。现在只认本应用自己的端口（PORT），以及远程配对时与 Host 一致
  // 的情形（下面两条 host 判断仍保留）。
  var localRe = new RegExp("^https?://(?:localhost|127\\.0\\.0\\.1|\\[::1\\]):" + PORT + "$", "i");
  if (localRe.test(o)) return true;
  // 无端口写法（http://localhost）只可能指向 80 端口，与 PORT 不同，不再放行
  // 手机远程：页面由本服务经局域网 IP 提供，浏览器 POST 会带
  // Origin: http://<lan-ip>:3211。与 Host 头一致即「同宿主」——恶意页面无法
  // 伪造出与目标 Host 相同的 Origin；DNS-rebinding 由 421（回环 + Host 非本机）兜底。
  var h = String(host || "").toLowerCase();
  if (h && o.toLowerCase() === "http://" + h) return true;
  if (h && o.toLowerCase() === "https://" + h) return true;
  return false;
};
var corsHeaders = (req) => {
  var origin = req && req.headers ? req.headers.origin : "";
  if (!isTrustedOrigin(origin, req && req.headers && req.headers.host)) return null;
  var h = { Vary: "Origin" };
  if (origin) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Credentials"] = "true";
  }
  return h;
};
// 敏感字段：即便请求方可信，GET 回包也不应明文下发密钥。
// 用「包含」而非全等匹配：qq_secret / baiduApiKey 这类前缀复合键也要命中，
// 全等匹配会让它们绕过掩码直接明文出网。
var SECRET_KEYS = ["apikey", "token", "secret", "password"];
var isSecretKey = (k) => {
  var kl = String(k).toLowerCase();
  return SECRET_KEYS.some((s) => kl.indexOf(s) >= 0);
};
var maskSecrets = (obj) => {
  if (!obj || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map(maskSecrets);
  var out = {};
  for (var k in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    var v = obj[k];
    if (isSecretKey(k) && typeof v === "string" && v) {
      out[k] = v.length > 8 ? `${v.slice(0, 4)}****${v.slice(-4)}` : "****";
    } else out[k] = typeof v === "object" && v !== null ? maskSecrets(v) : v;
  }
  return out;
};
var json = (res, d, s = 200) => {
  var payload = s >= 200 && s < 300 ? maskSecrets(d) : d;
  res.writeHead(s, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(payload));
};
// 不做掩码的 JSON 出口：仅用于备份导出。备份必须携带真实密钥，否则还原即丢
// 配置；该端点已被同宿主 Origin 门卫保护，只有本机与已配对设备可达。
var jsonRaw = (res, d, s = 200) => {
  res.writeHead(s, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(d));
};
// 掩码值（如 sk-6****9Ylc）一律不得写回存储：客户端整表回传设置时会带着
// GET 拿到的掩码，原样落库会把真密钥冲成掩码垃圾。
var isMasked = (v) => typeof v === "string" && v.indexOf("****") >= 0;
// 请求体读取带 32MB 上限：防止畸形/恶意请求把主进程内存打满(主进程 OOM 会连带整个应用崩溃)
var BODY_LIMIT = 32 * 1024 * 1024;
var body = async (req) => {
  const b = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > BODY_LIMIT) {
      req.destroy(); // 立即断连，停止继续读入内存
      const err = new Error("请求体过大");
      err.statusCode = 413;
      throw err;
    }
    b.push(c);
  }
  return JSON.parse(Buffer.concat(b).toString() || "{}");
};
// Windows 黑名单补 PowerShell 形态(cmd 形态对 PS 无效,之前的列表漏了整个 PS 面)
var BLOCKED = IS_WIN ? ["format c:", "del /f /s /q c:\\", "rd /s /q c:\\", "diskpart", "shutdown /s", "shutdown /r",
  "remove-item -path c:\\ -recurse", "remove-item c:\\windows", "rmdir /s", "cipher /w",
  "stop-process -id 0", "remove-item $env:systemroot"] : ["rm -rf /", "mkfs", "dd if=", ":(){:|:&};:", "chmod -R 777 /", "> /dev/sda", "format", "shutdown"];
/** execFile 的超时选项：SIGTERM 后若进程不理会，5 秒后升级 SIGKILL */
function shellExecOpts(timeoutSec) {
  return {
    timeout: timeoutSec * 1e3,
    maxBuffer: MAX_OUT,
    killSignal: "SIGTERM",
    // Windows 上必须补全 PATH。GUI 启动的 Electron 继承的是系统精简 PATH
    // （只有 System32 等），没有用户 PATH——于是 npm / node / git 全部
    // 找不到，命令以 "command not found" 失败。这是 Windows 上「指令无法执行」
    // 的头号根因：模型看到的是命令失败，于是声称无法调用工具。
    env: shellEnv(),
  }
}

/**
 * 取一份完整 PATH 的环境变量（只在 Windows 上需要，其他平台原样透传）。
 *
 * 做法：从注册表读用户的 PATH（HKCU\\Environment）与系统 PATH
 * （HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment），
 * 拼到进程 PATH 前面。读不到就退回进程 PATH——至少不更糟。
 *
 * 用 powershell 读注册表而不是 winapi 包：零新依赖，且 powershell 在
 * Windows 上必然存在（shell 已经在用它）。
 */
var _shellEnvCache = null;
function shellEnv() {
  if (!IS_WIN) return process.env;
  if (_shellEnvCache) return _shellEnvCache;
  var base = process.env.PATH || "";
  try {
    var cp = require("child_process");
    var r = cp.execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "[Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine')"
    ], { encoding: "utf8", timeout: 8000 });
    var extra = String(r || "").trim();
    if (extra) {
      var seen = {};
      var parts = (extra + ";" + base).split(";").map(function (s) { return s.trim().replace(/[\\/]+$/, ""); })
        .filter(function (s) { if (!s || seen[s.toLowerCase()]) return false; seen[s.toLowerCase()] = 1; return true; });
      base = parts.join(";");
    }
  } catch (e) { /* 读不到注册表就用进程 PATH，至少不比原来差 */ }
  _shellEnvCache = Object.assign({}, process.env, { PATH: base });
  return _shellEnvCache;
}

/* ─── 后台 shell（长驻进程：dev server / watch / 构建）───
 * 前台 shell 有超时上限，长驻进程不该阻塞对话。这里维护一组受管子进程：
 * 输出累积在环形缓冲（防内存无限增长），由 shell_output 增量读取、
 * shell_kill 终止。进程退出后保留一段时间供最后读取，再自动清理。
 */
var BG_SHELLS = new Map();
var BG_MAX = 12                 // 同时最多 12 个后台任务，超了拒绝（防泄漏）
var BG_OUTPUT_CAP = 200000      // 每个任务保留最近 200KB 输出
var BG_EXIT_TTL = 10 * 60 * 1000 // 退出后保留 10 分钟

function startBackgroundShell(command, cwd, label) {
  if (BG_SHELLS.size >= BG_MAX) {
    const oldest = [...BG_SHELLS.entries()].filter(([, s]) => s.exited).sort((a, b) => a[1].exitedAt - b[1].exitedAt)[0]
    if (oldest) BG_SHELLS.delete(oldest[0])
    else return { success: false, error: `后台任务已达上限（${BG_MAX} 个），请先用 shell_kill 结束不需要的任务` }
  }
  const id = `sh_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const [bin, args] = IS_WIN
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`]]
    : [SHELL_BIN, shellArgs(command)]
  let child
  try {
    // PATH 必须用补全后的 env：后台进程同样是 GUI 启动的 Electron 子进程，
    // 不补 PATH 的话 dev server / watch 起不来（前台已修，这里同步）。
    // TERM=dumb 只对 POSIX shell 有意义，Windows 上忽略即可。
    child = cp.spawn(bin, args, { cwd, env: IS_WIN ? shellEnv() : { ...shellEnv(), TERM: "dumb" } })
  } catch (e) {
    return { success: false, error: `启动失败: ${e.message}` }
  }
  const state: {
    id: string; command: string; label: string; cwd: string; startedAt: number;
    exited: boolean; exitCode: number | null; exitSignal: string | null; exitedAt: number;
    chunks: Buffer[]; totalBytes: number; readAt: number; child: ReturnType<typeof cp.spawn>;
  } = {
    id, command, label: String(label || "").slice(0, 80), cwd,
    startedAt: Date.now(), exited: false, exitCode: null, exitSignal: null, exitedAt: 0,
    chunks: [], totalBytes: 0, readAt: 0, child,
  }
  const push = (buf) => {
    state.chunks.push(buf)
    state.totalBytes += buf.length
    // 环形裁剪：保留最近 BG_OUTPUT_CAP，丢弃最旧
    let over = state.totalBytes - BG_OUTPUT_CAP
    while (over > 0 && state.chunks.length > 1) {
      const dropped = state.chunks.shift()
      state.totalBytes -= dropped.length
      over -= dropped.length
    }
  }
  child.stdout?.on("data", push)
  child.stderr?.on("data", push)
  child.on("error", (e) => push(Buffer.from(`\n[spawn error] ${e.message}\n`)))
  child.on("close", (code, signal) => {
    state.exited = true
    // 被信号杀死时 code 为 null，只报 null 会让人以为异常退出；记下信号名
    state.exitCode = code
    state.exitSignal = signal || null
    state.exitedAt = Date.now()
    setTimeout(() => { BG_SHELLS.delete(id) }, BG_EXIT_TTL)
  })
  BG_SHELLS.set(id, state)
  return {
    success: true,
    output: `已在后台启动（id: ${id}）。用 shell_output 查看输出、shell_kill 终止。命令：${command.slice(0, 120)}`,
  }
}

function shell_output(a) {
  const s = BG_SHELLS.get(String(a.id || ""))
  if (!s) return { success: false, error: `后台任务不存在（${a.id}）：可能已结束并被清理` }
  const text = Buffer.concat(s.chunks).toString("utf-8")
  // 增量读取：只返回上次读取之后的新内容，避免模型反复拉全量
  const from = Math.max(0, Number(a.from) || s.readAt || 0)
  const tail = text.slice(from)
  s.readAt = text.length
  const status = s.exited
    ? (s.exitSignal ? `已被信号终止（${s.exitSignal}）` : `已退出（code ${s.exitCode}）`)
    : "运行中"
  return {
    success: true,
    output: JSON.stringify({
      status, id: s.id, command: s.command.slice(0, 120), cwd: s.cwd,
      running_ms: (s.exited ? s.exitedAt : Date.now()) - s.startedAt,
      total_chars: text.length, next_from: text.length,
      output: tail.slice(0, MAX_OUT),
      truncated: tail.length > MAX_OUT,
    }, null, 2),
  }
}

function shell_kill(a) {
  const s = BG_SHELLS.get(String(a.id || ""))
  if (!s) return { success: false, error: `后台任务不存在（${a.id}）` }
  if (s.exited) { BG_SHELLS.delete(s.id); return { success: true, output: s.exitSignal ? `任务已被信号终止（${s.exitSignal}），记录已清理` : `任务已退出（code ${s.exitCode}），记录已清理` } }
  try {
    s.child.kill("SIGTERM")
    // 不理会 SIGTERM 的（npm/docker 会自己收尾），3 秒后强杀
    setTimeout(() => { try { if (!s.exited) s.child.kill("SIGKILL") } catch {} }, 3000)
  } catch (e) { return { success: false, error: e.message } }
  return { success: true, output: `已发送终止信号给 ${s.id}` }
}

function shell_list() {
  const rows = [...BG_SHELLS.values()].map((s) => ({
    id: s.id, command: s.command.slice(0, 80),
    status: s.exited ? (s.exitSignal ? `killed(${s.exitSignal})` : `exited(${s.exitCode})`) : "running",
    running_ms: (s.exited ? s.exitedAt : Date.now()) - s.startedAt,
  }))
  return { success: true, output: JSON.stringify({ count: rows.length, shells: rows }, null, 2) }
}

async function shell(a) {
  if (!a.command) return { success: false, error: "无命令" };
  // 阻塞命令预检（v13.11）：编辑器/REPL/常驻服务会让 agent 空等到超时，
  // 命中时直接返回「为什么卡 + 怎么改」，省掉一次 180 秒白等
  const __bg = SHELL_GUARD ? SHELL_GUARD.checkBlockingCommand(String(a.command)) : { blocked: false };
  if (__bg.blocked) return { success: false, error: SHELL_GUARD.blockingMessage(__bg) };
  const n = a.command.toLowerCase();
  if (BLOCKED.some((b) => n.includes(b))) return { success: false, error: "已阻止" };
  const cwd = safeCwd(a.workdir);
  // 超时上限：模型偶尔会传超大 timeout（如 99999 秒）把对话挂住；
  // 上限 10 分钟，同时下限 1 秒防止 0 被当成"无超时"
  const timeoutSec = Math.min(Math.max(Number(a.timeout) || 30, 1), 600);

  // 后台模式：长驻进程（dev server、watch、构建）不该阻塞对话。
  // 返回 shellId，由 shell_output / shell_kill 后续查看与终止。
  if (a.background) {
    return startBackgroundShell(a.command, cwd, a.name)
  }

  try {
    let r;
    if (IS_WIN) {
      // Windows:PowerShell。两件事必须做:
      // 1) 前置 [Console]::OutputEncoding=UTF8 — PS5.1 默认按系统 ANSI 码页(GBK)输出,
      //    Node 按 UTF-8 解码会乱码;常量前缀不引入注入面。
      // 2) -NoProfile 避免用户 profile 拖慢/污染输出。
      const wrapped = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${a.command}`;
      // 注意：不能在这里写 env: process.env——那会覆盖 shellExecOpts 里
      // 补全过的 PATH，让 npm/node/git 又变回"找不到命令"。
      // encoding 走 opts 保证 stdout 是字符串而不是 Buffer。
      r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", wrapped],
        { ...shellExecOpts(timeoutSec), cwd });
    } else {
      // zsh 分支保留 TERM=dumb（去掉颜色控制符），但用补全后的 env
      r = await execAsync(SHELL_BIN, shellArgs(a.command), { ...shellExecOpts(timeoutSec), env: { ...shellEnv(), TERM: "dumb" }, cwd });
    }
    const outStr = String(r.stdout ?? "");
    const errStr = String(r.stderr ?? "");
    // v16.9.1：工具卡里显示工作目录——模型执行 shell 时的 cwd 是核对操作现场的关键上下文
    return {
      success: true,
      output: `[cwd] ${cwd}\n` + outStr.trim() + (errStr.trim() ? `\n[stderr]\n${errStr.trim()}` : ""),
    };
  } catch (e) {
    // execFile 的 e.stdout / e.stderr 可能是 Buffer（execAsync 的 encoding
    // 选项在部分平台不生效），直接塞进 JSON 会变成乱码或 {type:'Buffer'}。
    // 统一转成字符串。
    const out = String(e.stdout ?? "");
    const err = String(e.stderr ?? "");
    // 超时的错误信息必须可辨识：默认的 "Command failed: xxx" 让人分不清
    // 是命令本身失败还是被超时中断，模型会据此做出错误判断（比如以为
    // 命令语法有误而反复改参数重试）
    const killed = e.killed === true || e.signal === "SIGTERM" || /timed?\s*out/i.test(String(e.message || ""));
    if (killed) {
      return {
        success: false,
        output: out,
        error: `命令超时（${timeoutSec} 秒）已被中断（cwd: ${cwd}）。若任务确实需要更久，请拆分执行；`
          + `若是长驻进程（如 dev server），请改用后台方式启动。`,
      };
    }
    // 关键：非超时失败必须把 stderr 原样回给模型。
    // 只回 e.message（形如 "Command failed: npm ERR!"）时，模型看不到
    // 真实报错，就会声称「我无法调用工具」然后换一种方式再试——
    // 这是 Windows 上观感极差的直接原因之一。
    const detail = err.trim() || String(e.message || e);
    return { success: false, output: out, error: `命令执行失败（cwd: ${cwd}）：\n${detail.slice(0, 4000)}` };
  }
}
// FileContextTracker（v13.10，抄 Cline）：跟踪模型读过的文件 mtime。
// write_file 时如果文件在模型读取后被外部修改，在结果里警告模型——
// 防止用读到的旧内容覆盖用户的修改。
const FILE_CONTEXT = new Map<string, number>();
/** v17.0.2 内存治理：FILE_CONTEXT 上限（长会话读几千文件会无界增长） */
const FILE_CONTEXT_MAX = 2000;
function noteFileRead(p: string): boolean {
  try {
    const mt = fs.statSync(p).mtimeMs;
    const prev = FILE_CONTEXT.get(p);
    FILE_CONTEXT.delete(p);
    FILE_CONTEXT.set(p, mt); // LRU：命中后移到尾部
    if (FILE_CONTEXT.size > FILE_CONTEXT_MAX) {
      const oldest = FILE_CONTEXT.keys().next().value;
      if (oldest != null) FILE_CONTEXT.delete(oldest);
    }
    return prev != null && Math.abs(mt - prev) <= 1;
  } catch { return false }
}
// 会话内工具结果缓存（v13.10.1）：mtime 守卫——文件/目录未变才命中，
// 写入路径(write_file/edit_file)主动失效。只缓存确定性检索（读文件/列目录）。
const TOOL_CACHE = new Map<string, { mtimeMs: number; out: string }>();
function toolCacheGet(key: string, mtimeMs: number): string | null {
  const hit = TOOL_CACHE.get(key);
  if (!hit || hit.mtimeMs !== mtimeMs) return null;
  TOOL_CACHE.delete(key);
  TOOL_CACHE.set(key, hit);
  return hit.out;
}
function toolCacheSet(key: string, mtimeMs: number, out: string) {
  TOOL_CACHE.set(key, { mtimeMs, out });
  if (TOOL_CACHE.size > 50) {
    const oldest = TOOL_CACHE.keys().next().value;
    if (oldest != null) TOOL_CACHE.delete(oldest);
  }
}
function toolCacheInvalidate(p: string) {
  const prefixes = ['read_file::' + p + '::', 'list_dir::' + p];
  for (const k of [...TOOL_CACHE.keys()]) if (prefixes.some((pf) => k.startsWith(pf))) TOOL_CACHE.delete(k);
}

function staleReadWarning(p: string): string | null {
  const recorded = FILE_CONTEXT.get(p);
  if (recorded == null) return null;
  try {
    const cur = fs.statSync(p).mtimeMs;
    if (cur > recorded + 1) {
      return "⚠️ 注意：该文件在你上次读取后被外部修改过。以下内容基于写入前的状态，你的修改已保存，但请确认没有覆盖用户此后的改动。";
    }
  } catch {}
  return null;
}

async function read_file(a) {
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  // 路径是目录时不能直接 readFile（会抛 EISDIR）。实测复现：模型传
  // about_me.html，但该路径当时是目录（如网页另存为时生成的同名文件夹），
  // 直接读崩成 EISDIR，模型无从判断该读哪个文件。
  // 改为：列出目录内容 + 若目录里就有同名文件则直接读出来（省一轮往返）。
  let st;
  try { st = await fsp.stat(p); } catch (e) { return { success: false, error: e.message }; }
  if (st.isDirectory()) {
    try {
      const entries = await fsp.readdir(p, { withFileTypes: true });
      const files = entries.filter((e) => e.isFile()).map((e) => e.name);
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name + "/");
      // 目录里正好有同名文件（about_me.html/about_me.html）→ 直接读它
      const base = path.basename(p);
      const sameName = files.find((f) => f.toLowerCase() === base.toLowerCase());
      if (sameName) {
        const samePath = path.join(p, sameName);
        // 同一条大文件保护（与正常读取路径一致），否则这条路会绕开限制
        const sameSize = (await fsp.stat(samePath)).size;
        if (sameSize > 2 * 1024 * 1024) {
          return {
            success: false,
            error: `目录内同名文件 ${sameName} 过大（${(sameSize / 1048576).toFixed(1)} MB），请改用 offset/limit 分段读取。`,
          };
        }
        let c = await fsp.readFile(samePath, "utf-8");
        if (a.offset || a.limit) {
          const ls = c.split("\n");
          c = ls.slice((a.offset || 1) - 1, a.limit ? (a.offset || 1) - 1 + a.limit : ls.length).join("\n");
        }
        return { success: true, output: c.slice(0, MAX_OUT), note: `（自动读取目录内同名文件 ${sameName}）` };
      }
      const listing = [...dirs.sort(), ...files.sort()];
      return {
        success: false,
        isDirectory: true,
        error: `"${a.path}" 是目录，不是文件。请从下面挑一个具体文件再读：\n${listing.slice(0, 60).join("\n") || "（空目录）"}`,
      };
    } catch (e) {
      return { success: false, error: `读取目录失败: ${e.message}` };
    }
  }
  try {
    // 大文件保护：整文件读进内存再截断，读一个几百 MB 的日志会把进程内存
    // 打满（实测风险）。先看 stat 大小，超限就不读，并告诉模型怎么分段取。
    const size = st.size;
    const MAX_READ = 2 * 1024 * 1024;   // 2MB：足够覆盖源码与文档
    if (size > MAX_READ) {
      const lines = await (async () => {
        try { const fh = await fsp.open(p, "r"); const buf = Buffer.alloc(64 * 1024); await fh.read(buf, 0, buf.length, 0); await fh.close(); return buf.toString("utf-8").split("\n").length; } catch { return 0 }
      })();
      return {
        success: false,
        error: `文件过大（${(size / 1048576).toFixed(1)} MB），直接读取会占用大量内存与上下文。`
          + `请改用 offset/limit 分段读取（如 offset: 1, limit: 200），或先用 search_content 定位再读指定区域。`
          + (lines ? `\n（文件首 64KB 约 ${lines} 行）` : ""),
      };
    }
    const __ck = 'read_file::' + p + '::' + JSON.stringify([a.offset || null, a.limit || null]);
    const __cached = toolCacheGet(__ck, st.mtimeMs);
    if (__cached != null) {
      noteFileRead(p);
      return { success: true, output: __cached, note: '（缓存命中：文件未变化）' };
    }
    let c = await fsp.readFile(p, "utf-8");
    const unchanged = noteFileRead(p);
    if (a.offset || a.limit) {
      const ls = c.split("\n");
      c = ls.slice((a.offset || 1) - 1, a.limit ? (a.offset || 1) - 1 + a.limit : ls.length).join("\n");
    }
    const repeatNote = unchanged ? "\n（提示：文件自上次读取后未变化，以上内容已在对话上下文中，无需重复读取。）" : "";
    const __out = c.slice(0, MAX_OUT) + repeatNote;
    toolCacheSet(__ck, st.mtimeMs, __out);
    return { success: true, output: __out };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
// ─── 可编辑 diff（v5.6）：写入前留底,聊天内可查看/撤销/编辑应用 ───
const DIFF_CHANGES = [];
const DIFF_FILE = path.join(DATA_DIR, "diff_changes.json");
// 变更留底持久化:重启后仍可撤销(内存版在 App 重启后全部丢失,撤销变成假动作)
try {
  const __saved = JSON.parse(fs.readFileSync(DIFF_FILE, "utf-8"));
  if (Array.isArray(__saved)) DIFF_CHANGES.push(...__saved.slice(0, 200));
} catch {}
function persistDiff() {
  try { fs.writeFileSync(DIFF_FILE, JSON.stringify(DIFF_CHANGES.slice(0, 200))); } catch {}
}
function recordChange(p, oldC, newC) {
  const id = "chg_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  DIFF_CHANGES.unshift({ id, path: p, old: oldC, new: newC, ts: Date.now() });
  if (DIFF_CHANGES.length > 200) DIFF_CHANGES.length = 200;
  persistDiff();
  return id;
}

/**
 * 原子写入：先写同目录临时文件，再 rename 覆盖目标。
 *
 * 直接 writeFile 在写入中途断电/崩溃会留下半截文件——原内容已丢、新内容
 * 不完整，对用户代码是数据损坏。rename 在同一文件系统内是原子操作，
 * 要么看到旧内容、要么看到完整新内容。
 *
 * 同目录放临时文件是必须的：跨文件系统的 rename 会退化成拷贝+删除，
 * 又变回非原子。
 */
// ─── 编辑后自动 lint（v16.1.0）────────────────────────────────────
// Claude Code 的核心循环：改完文件 → 自动跑 lint → 错误喂回模型 → 下一轮自修。
// 轻量实现：仅当工作目录检测到 lint 命令时执行（package.json scripts.lint 或 eslint 配置），
// 限时 25s，失败/超时/无错误都静默（不吵），只在真有错误时把摘要追加到工具输出。
const LINT_CMD_CACHE = new Map();
function detectLintCmd(dir) {
  if (LINT_CMD_CACHE.has(dir)) return LINT_CMD_CACHE.get(dir);
  let cmd = null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
    if (pkg && pkg.scripts && typeof pkg.scripts.lint === "string" && pkg.scripts.lint.trim()) cmd = "npm run lint -- --quiet";
  } catch { /* 无 package.json */ }
  if (!cmd) {
    for (const cfg of [".eslintrc", ".eslintrc.json", "eslint.config.js", "eslint.config.mjs"]) {
      try { if (fs.existsSync(path.join(dir, cfg))) { cmd = "npx eslint . --quiet"; break } } catch { /* ignore */ }
    }
  }
  LINT_CMD_CACHE.set(dir, cmd);
  return cmd;
}
function autoLint(dir) {
  const cmd = detectLintCmd(dir);
  if (!cmd) return Promise.resolve(null);
  return new Promise((resolve) => {
    let cp;
    try { cp = require("child_process") } catch { return resolve(null) }
    let out = "";
    const child = cp.exec(cmd, { cwd: dir || undefined, timeout: 25000, maxBuffer: 1024 * 1024, env: shellEnv() }, (err, stdout, stderr) => {
      out = String(stdout || "") + String(stderr || "");
      child.unref?.();
      if (!out.trim()) return resolve(null); // 命令本身失败（缺依赖等）不吵
      const errs = out.split("\n").map(l => l.trim()).filter(l => /error|✖|×|problem/i.test(l)).slice(0, 12);
      if (!errs.length) return resolve(null);
      resolve(`[自动检查] lint 发现 ${errs.length} 个问题（已运行 \`${cmd}\`）：\n` + errs.join("\n").slice(0, 800));
    });
  });
}
async function withAutoLint(output, changeId) {
  const note = await autoLint(globalWorkDir || USER_HOME);
  return note ? { success: true, output: output + "\n" + note, changeId } : { success: true, output, changeId };
}

async function writeFileAtomic(target, content) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}`);
  try {
    await fsp.writeFile(tmp, content, "utf-8");
    await fsp.rename(tmp, target);
  } catch (e) {
    // 失败时清掉临时文件，不在用户目录里留垃圾
    try { await fsp.unlink(tmp); } catch {}
    throw e;
  }
}

async function write_file(a) {
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    let __old = "";
    let existed = false;
    try { __old = await fsp.readFile(p, "utf-8"); existed = true; } catch {}
    await writeFileAtomic(p, a.content);
    FILE_CONTEXT.delete(p);
    toolCacheInvalidate(p);
    const __chg = recordChange(p, __old, String(a.content || ""));
    // 覆盖提醒：不清空、不阻断（模型常常就是要改文件），只把风险说清楚，
    // 让它有机会在回复里说明改了什么
    const warn = existed ? overwriteWarning(true, __old.length, String(a.content || "").length) : null;
    const stale = staleReadWarning(p);
    return { success: true, output: `\u2705 \u5DF2\u5199\u5165: ${p}${warn ? `\n${warn}` : ""}${stale ? `\n${stale}` : ""}`, changeId: __chg };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
/**
 * 空白归一化逐行匹配（v16.1.0）：oldText 与文件内容「每行 trim 后相等」即命中，
 * 返回真实文本块与行范围。用于模型缩进/空格抄写有出入时的容错（Claude Code fuzzy edit）。
 */
function fuzzyLineMatch(fileContent: string, oldText: string): { real: string; start: number; end: number } | null {
  const fileLines = fileContent.split("\n");
  const oldLines = String(oldText).split("\n");
  if (!oldLines.length || !oldLines.some(l => l.trim())) return null;
  outer: for (let i = 0; i + oldLines.length <= fileLines.length; i++) {
    for (let j = 0; j < oldLines.length; j++) {
      if (fileLines[i + j].trim() !== oldLines[j].trim()) continue outer;
    }
    return { real: fileLines.slice(i, i + oldLines.length).join("\n"), start: i, end: i + oldLines.length };
  }
  return null;
}

/**
 * append_file（v17.1.0）——增量写入：写一行落一行的动态写入工具。
 *
 * 动机：write_file 要求一次性给完整 content，模型写大文件时长输出必被 max_tokens
 * 截断 → 文件烂尾。append_file 让模型分段交付：mode=start 建文件写首段，
 * 之后 mode=append 逐段追加。每段都是一次独立工具调用，输出短、不会截断。
 *
 * mode:
 *   'start'  —— 新建或重置文件，写入 content（覆盖旧内容，记一条 change）
 *   'append' —— 把 content 追加到文件尾部（文件不存在则报错，提示先 start）
 * 分隔符：默认 '\n'（每段自成一行）；传 separator:'none' 则无分隔（拼接连续片段）。
 */
async function append_file(a) {
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  const mode = String(a.mode || 'append');
  if (mode !== 'start' && mode !== 'append') return { success: false, error: 'mode 只能是 start 或 append。' };
  if (typeof a.content !== 'string') return { success: false, error: '缺少 content（字符串）。' };
  const sep = a.separator === 'none' ? '' : '\n';
  try {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    let prev = '';
    if (mode === 'append') {
      try { prev = await fsp.readFile(p, 'utf-8'); }
      catch { return { success: false, error: `文件不存在：${p}。请先用 mode=start 创建并写入第一段。` }; }
    } else {
      try { prev = await fsp.readFile(p, 'utf-8'); } catch {}
    }
    // 追加时若旧内容未以换行结尾，先补一个换行再接新段；separator:'none' 则直接拼接。
    const needSep = prev && !prev.endsWith('\n') ? sep : '';
    const finalContent = mode === 'start'
      ? a.content
      : prev + needSep + a.content;
    await writeFileAtomic(p, finalContent);
    FILE_CONTEXT.delete(p);
    toolCacheInvalidate(p);
    const chg = recordChange(p, prev, finalContent);
    const lines = String(finalContent).split('\n').length;
    return {
      success: true,
      output: `✅ 已${mode === 'start' ? '创建' : '追加'}: ${p}（当前共 ${lines} 行，${finalContent.length} 字符）。${mode === 'append' ? '继续用 mode=append 写下一段，直到文件完整。' : ''}`,
      changeId: chg,
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

async function edit_file(a) {
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    let c = await fsp.readFile(p, "utf-8");
    // 行号编辑（v16.1.0，对齐 Claude Code 行模式）：传 start_line/end_line 时按行范围替换，
    // 无需 oldText——模型对行号比抄文本可靠得多。
    if (a.start_line != null && a.end_line != null) {
      const ls = c.split("\n");
      const s0 = Math.max(1, Number(a.start_line));
      const e0 = Math.min(ls.length, Number(a.end_line));
      if (s0 > e0) return { success: false, error: `行号范围无效：start_line=${s0} > end_line=${e0}` };
      const head = ls.slice(0, s0 - 1).join("\n");
      const tail = ls.slice(e0).join("\n");
      const __newText = String(a.newText ?? "");
      const done = (head ? head + "\n" : "") + __newText + (tail ? "\n" + tail : "");
      const __stale = staleReadWarning(p);
      await writeFileAtomic(p, done);
      FILE_CONTEXT.delete(p);
      toolCacheInvalidate(p);
      const __chgLine = recordChange(p, c, done);
      return withAutoLint(`✅ 已编辑: ${p}（按行号替换第 ${s0}–${e0} 行）${__stale ? '\n' + __stale : ''}`, __chgLine);
    }
    if (a.start_line != null || a.end_line != null) {
      return { success: false, error: '行号编辑需要同时传 start_line 与 end_line。' };
    }
    if (a.oldText == null || a.oldText === '') {
      return { success: false, error: '缺少要替换的文本：请传 oldText（文本模式）或 start_line + end_line（行号模式）。' };
    }
    if (!c.includes(a.oldText)) {
      // 精确匹配失败通常有三种原因：文件被外部改动、oldText 抄写有出入
      // （缩进/换行/全角空格）、或需要替换的区域已被前一次编辑改掉。
      // 只回「未找到」模型会反复重试同一参数，这里给出可操作的下一步。
      // CRLF 容错重试：模型输出 LF、文件是 CRLF 时逐字匹配必失败。
      // 归一化后命中则整体统一为 LF 写回（注明行尾已转换），仍失败才报错。
      const crlf = /\r\n/.test(c);
      if (crlf) {
        const norm = c.replace(/\r\n/g, "\n");
        const oldLF = String(a.oldText).replace(/\r\n/g, "\n");
        const newLF = String(a.newText ?? "").replace(/\r\n/g, "\n");
        if (norm.includes(oldLF)) {
          const done = a.replaceAll ? norm.split(oldLF).join(newLF) : norm.replace(oldLF, newLF);
          await writeFileAtomic(p, done);
          FILE_CONTEXT.delete(p);
    toolCacheInvalidate(p);
          const __chgCRLF = recordChange(p, c, done);
          return withAutoLint(`✅ 已编辑: ${p}（文件为 CRLF 行尾，已统一为 LF 后完成编辑）`, __chgCRLF);
        }
      }
      // 空白归一化匹配（v16.1.0，对齐 Claude Code fuzzy edit）：
      // 模型抄写 oldText 时缩进/行尾空格有出入是高频失败原因。逐行 trim 后比较，
      // 命中则用【文件中的真实文本块】做替换（保留文件原有缩进）。
      const __fuzzy = fuzzyLineMatch(c, String(a.oldText ?? ''));
      if (__fuzzy) {
        const __newText = String(a.newText ?? '');
        const done = a.replaceAll ? c.split(__fuzzy.real).join(__newText) : c.replace(__fuzzy.real, __newText);
        const __staleF = staleReadWarning(p);
        await writeFileAtomic(p, done);
        FILE_CONTEXT.delete(p);
        toolCacheInvalidate(p);
        const __chgFuzzy = recordChange(p, c, done);
        return withAutoLint(`✅ 已编辑: ${p}（oldText 与原文存在缩进/空白差异，已按模糊匹配定位到第 ${__fuzzy.start + 1}–${__fuzzy.end} 行完成替换）${__staleF ? '\n' + __staleF : ''}`, __chgFuzzy);
      }
      const firstLine = String(a.oldText || "").split("\n")[0].slice(0, 60);
      return {
        success: false,
        error: `未找到要替换的文本。可能原因：文件已被外部修改、oldText 与原文有细微差异（缩进/换行/空格），或该处已被之前的编辑改掉。`
          + `建议先 read_file 重新确认当前内容。匹配串首行：「${firstLine}」`,
      };
    }
    const __oldFull = c;
    // replaceAll：模型常期望替换所有匹配（重命名变量、统一改一处写法）。
    // 默认仍只替换第一处，避免意外改动；需要全局时显式传 replaceAll
    c = a.replaceAll
      ? c.split(a.oldText).join(a.newText)
      : c.replace(a.oldText, a.newText);
    const __stale2 = staleReadWarning(p);
    await writeFileAtomic(p, c);
    FILE_CONTEXT.delete(p);
    toolCacheInvalidate(p);
    const __chg2 = recordChange(p, __oldFull, c);
    // 多处匹配提醒（v13.11）：默认只改第一处，但模型常以为改全了。
    // 明确告知出现次数，模型可决定是否补一次 replaceAll。
    let __occNote = "";
    if (!a.replaceAll) {
      const __occ = __oldFull.split(a.oldText).length - 1;
      if (__occ > 1) __occNote = "\n\u26A0\uFE0F oldText 在文件中出现 " + __occ + " 次，本次只替换了第 1 处。如需全部替换请传 replaceAll: true。";
    }
    return withAutoLint(`\u2705 \u5DF2\u7F16\u8F91: ${p}${__occNote}${__stale2 ? '\n' + __stale2 : ''}`, __chg2);
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function list_dir(a) {
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    const __dck = 'list_dir::' + p + '::' + String(!!a.showHidden);
    try {
      const __dm = (await fsp.stat(p)).mtimeMs;
      const __dc = toolCacheGet(__dck, __dm);
      if (__dc != null) return { success: true, output: __dc, note: '（缓存命中：目录未变化）' };
      let e = await fsp.readdir(p, { withFileTypes: true });
      if (!a.showHidden) e = e.filter((x) => !x.name.startsWith("."));
      const l = e.map((x) => `${x.isDirectory() ? "[目录]" : "[文件]"} ${x.name}${x.isDirectory() ? "/" : ""}`);
      const __dout = l.join("\n") + `
${l.length} 项`;
      toolCacheSet(__dck, __dm, __dout);
      return { success: true, output: __dout };
    } catch {
      let e = await fsp.readdir(p, { withFileTypes: true });
      if (!a.showHidden) e = e.filter((x) => !x.name.startsWith("."));
      const l = e.map((x) => `${x.isDirectory() ? "[目录]" : "[文件]"} ${x.name}${x.isDirectory() ? "/" : ""}`);
      return { success: true, output: l.join("\n") + `
${l.length} 项` };
    }
    const l = e.map((x) => `${x.isDirectory() ? "[目录]" : "[文件]"} ${x.name}${x.isDirectory() ? "/" : ""}`);
    return { success: true, output: l.join("\n") + `
${l.length} \u9879` };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
/** 截屏工具（v5.6）：主进程内直接用 desktopCapturer，存盘并返回可访问的 URL */
async function screenshot(_a) {
  try {
    const electron = require("electron");
    const { desktopCapturer, screen, BrowserWindow } = electron;
    const primary = screen.getPrimaryDisplay();
    const scale = Math.min(primary.scaleFactor || 1, 2);
    // 隐藏本应用窗口，避免截到自己。
    // v16.3.8：此前固定等 280ms——macOS 窗口隐藏动画未完成时截图仍带本窗口残影
    // （用户反馈「截图时自身窗口还没有隐藏」）。改为轮询确认所有窗口真正隐藏
    // （最多 1.5s），全部隐藏后再留一帧合成余量。
    const wins = BrowserWindow.getAllWindows().filter((w) => w.isVisible());
    wins.forEach((w) => w.hide());
    const waitHidden = async () => {
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline) {
        if (!BrowserWindow.getAllWindows().some((w) => w.isVisible())) return;
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    await waitHidden();
    await new Promise((r) => setTimeout(r, 150));
    let sources;
    try {
      sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: Math.round(primary.size.width * scale), height: Math.round(primary.size.height * scale) },
      });
    } finally {
      wins.forEach((w) => { try { w.show(); } catch {} });
    }
    let src = sources[0];
    // 竞态防护：启动后首帧捕获可能为空，延迟重试一次。
    // v16.3.8：重试前窗口已被 finally 恢复显示，必须先重新隐藏，否则重试帧截到本应用。
    if (!src || src.thumbnail.isEmpty()) {
      BrowserWindow.getAllWindows().filter((w) => w.isVisible()).forEach((w) => w.hide());
      const retryDeadline = Date.now() + 1500;
      while (Date.now() < retryDeadline) {
        if (!BrowserWindow.getAllWindows().some((w) => w.isVisible())) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 500));
      sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: Math.round(primary.size.width * scale), height: Math.round(primary.size.height * scale) },
      });
      src = sources[0];
      BrowserWindow.getAllWindows().forEach((w) => { try { w.show(); } catch {} });
    }
    if (!src || src.thumbnail.isEmpty()) return { success: false, error: "屏幕捕获为空，请重试" };
    const dir = path.join(DATA_DIR, "screenshots");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "shot_" + Date.now().toString(36) + ".jpg");
    fs.writeFileSync(file, src.thumbnail.toJPEG(70));
    const token = (() => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "remote.json"), "utf-8")).token } catch { return "" } })();
    const url = `/api/remote/file?path=${encodeURIComponent(file)}&t=${token}`;
    // v16.3.6：image 改为 dataUrl——上游模型无法访问本机 /api/remote/file，
    // 必须内联 base64 才能真正「看到」截图（工具消息会构造为多模态 image_url）。
    let dataUrl = ''
    try { dataUrl = 'data:image/jpeg;base64,' + fs.readFileSync(file).toString('base64') } catch { /* 读不到退回 URL 文本 */ }
    return { success: true, output: `📸 截屏完成（${src.thumbnail.getSize().width}x${src.thumbnail.getSize().height}）\n![screenshot](${url})\n文件: ${file}`, image: dataUrl || url, path: file };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function search_files(a) {
  const d = resolveWork(a.path);
  if (!ok(d)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    if (IS_WIN) {
      // 参数一律走环境变量，不拼进命令文本：pattern 来自模型输出，
      // 直接插进 "..." 里的话 `"$(calc)"`、反引号、引号都会被执行/截断
      // （引号截断后还能接上任意命令）。env 展开不会被当代码重新求值。
      const cmd = "Get-ChildItem -Path $env:JT_DIR -Filter $env:JT_PATTERN -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 100 -ExpandProperty FullName";
      const r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd],
        { timeout: 15e3, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_DIR: d, JT_PATTERN: String(a.pattern || "*") } });
      return { success: true, output: r.stdout.trim().slice(0, MAX_OUT) };
    }
    // v13.11：prune 掉依赖/产物目录（与 search_content 同表），
    // 否则在项目根搜 * 会把 node_modules 几万个文件全倒出来
    const pruneArgs = [];
    if (!a.includeVendor) {
      pruneArgs.push("(");
      VENDOR_DIRS.forEach((v, i) => { if (i) pruneArgs.push("-o"); pruneArgs.push("-name", v) });
      pruneArgs.push(")", "-prune", "-o");
    }
    const r = await execAsync("find", [d, "-maxdepth", String(a.maxDepth || 5), ...pruneArgs, "-name", a.pattern, "-print"], { timeout: 15e3, maxBuffer: MAX_OUT });
    return { success: true, output: r.stdout.trim().slice(0, MAX_OUT) };
  } catch (e) {
    return { success: false, error: e.stderr || e.message };
  }
}
/** 搜索排除目录（v13.11）：默认跳过依赖/产物/版本库目录。
 *  不排除时 grep 会搜进 node_modules（几万文件）——慢十倍且结果全是噪音，
 *  模型还得自己过滤。需要搜依赖源码时传 includeVendor: true。 */
const VENDOR_DIRS = ["node_modules", ".git", "dist", "build", "release", ".next", "__pycache__", ".venv", "target", "coverage", ".cache", "vendor"];

async function search_content(a) {
  const d = resolveWork(a.path);
  if (!ok(d)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    if (IS_WIN) {
      // 同 search_files：pattern 走 env，不拼进命令文本（见那里的说明）
      // v13.11：排除依赖/产物目录（同 grep 分支），否则会搜进 node_modules
      const excl = "$_.FullName -notmatch '\\\\(node_modules|\\.git|dist|build|release|\\.next|__pycache__|\\.venv|target|coverage)\\\\'";
      const cmd = "Get-ChildItem -Path $env:JT_DIR -Recurse -File -ErrorAction SilentlyContinue | Where-Object { " + excl + " } | Select-String -Pattern $env:JT_PATTERN -List | Select-Object -First 20 -ExpandProperty Path";
      const r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd],
        { timeout: 15e3, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_DIR: d, JT_PATTERN: String(a.pattern || "") } });
      return { success: true, output: r.stdout.trim() || "(\u65E0\u5339\u914D)" };
    }
    const args = ["-rn", a.pattern, d, "--max-count=20", "--binary-files=without-match"];
    if (!a.includeVendor) for (const v of VENDOR_DIRS) args.push("--exclude-dir=" + v);
    const r = await execAsync("grep", args, { timeout: 15e3, maxBuffer: MAX_OUT });
    const __out = r.stdout.trim();
    return { success: true, output: (__out || "(\u65E0\u5339\u914D)") + (__out && !a.includeVendor ? "\n（已跳过 node_modules/.git/dist 等目录；需要时传 includeVendor: true）" : "") };
  } catch (e) {
    if (e.code === 1) return { success: true, output: "(\u65E0\u5339\u914D)" };
    if (e.stdout) {
      const lines = String(e.stdout).split("\n").filter(Boolean).slice(0, 50);
      return { success: true, output: lines.join("\n") + "\n（命中过多，输出已截断；请缩小 path 或提高 pattern 精度）" };
    }
    return { success: false, error: e.stderr || e.message };
  }
}
async function get_file_info(a) {
  try {
    const p = resolveWork(a.path);
    if (!ok(p)) return { success: false, error: "路径不允许" };
    const s = await fsp.stat(p);
    return { success: true, output: JSON.stringify({ size: s.size, type: s.isFile() ? "file" : "directory", modified: s.mtime.toISOString() }, null, 2) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function move_file(a) {
  const s = resolveWork(a.src), d = resolveWork(a.dest);
  if (!ok(s) || !ok(d)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    // 源必须存在且不是目录：否则 rename 会抛含糊的 ENOENT/EISDIR
    let sst;
    try { sst = await fsp.stat(s); }
    catch { return { success: false, error: `源路径不存在：${s}` }; }
    if (sst.isDirectory()) {
      return { success: false, error: `源路径是目录（${s}），move_file 只移动文件。目录请用 shell 的 mv 并说明意图。` };
    }
    // 目标已存在时不再静默覆盖（rename 会直接盖掉同名文件，原文件就没了）。
    // 这是实测风险点：模型以为在"移动"，实际把目标文件毁掉了。
    let destExists = false;
    try { await fsp.stat(d); destExists = true; } catch {}
    if (destExists) {
      return {
        success: false,
        error: `目标已存在：${d}。移动会覆盖它，已中止。`
          + `若确实要覆盖，请先用 delete_file 删除目标，或改用新文件名。`,
      };
    }
    await fsp.mkdir(path.dirname(d), { recursive: true });
    await fsp.rename(s, d);
    return { success: true, output: `\u2705 ${s} \u2192 ${d}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function delete_file(a) {
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    // 目录要走 unlink 会报 EISDIR，模型看不懂；明确告诉它该怎么删目录
    let st;
    try { st = await fsp.stat(p); }
    catch { return { success: false, error: `路径不存在：${p}` }; }
    if (st.isDirectory()) {
      return {
        success: false,
        error: `"${p}" 是目录，delete_file 只删文件。`
          + `删除目录（含其中内容）请用 shell: rm -rf "${p}"，并先确认里面没有要保留的东西。`,
      };
    }
    await fsp.unlink(p);
    return { success: true, output: `\u2705 \u5DF2\u5220\u9664: ${p}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
/** 联网工具重试（v13.11）：429/5xx 与网络异常重试一次，
 *  404/403 这类业务状态直接返回（重试无意义）。等待 600ms 递增。 */
async function fetchRetrySoft(url, init, attempts = 2) {
  let last = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const r = await fetchGuarded(url, init);
      if (r.ok || (r.status < 500 && r.status !== 429)) return r;
      last = r;
    } catch (e) {
      if (i === attempts) throw e;
    }
    if (i < attempts) await new Promise((res) => setTimeout(res, 600 * i));
  }
  return last;
}
async function web_fetch(a) {
  try {
    await assertFetchableUrl(a.url);
    const r = await fetchRetrySoft(a.url, { headers: { "User-Agent": "LaoyouAgent/1.0" }, signal: AbortSignal.timeout(2e4) });
    let t = await r.text();
    t = t.replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, "\n").replace(/\n{3,}/g, "\n").trim();
    return { success: true, output: `[${r.status}]

${t.slice(0, MAX_OUT)}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function http_request(a) {
  try {
    await assertFetchableUrl(a.url);
    const r = await fetchRetrySoft(a.url, { method: a.method || "GET", headers: { "Content-Type": "application/json" }, body: a.body, signal: AbortSignal.timeout(2e4) });
    return { success: true, output: JSON.stringify({ status: r.status, body: (await r.text()).slice(0, MAX_OUT) }, null, 2) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function git_operation(a) {
  return shell({ command: `git ${a.command}`, workdir: a.repoPath });
}
async function npm_run(a) {
  return shell({ command: `npm ${a.command || ""}`, workdir: a.projectPath });
}
async function code_analysis(a) {
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "\u8DEF\u5F84\u4E0D\u5141\u8BB8" };
  try {
    const c = await fsp.readFile(p, "utf-8");
    const im = [];
    for (const pat of [/^import\s+.+\s+from\s+['"](.+)['"]/gm, /^require\(['"](.+)['"]\)/gm]) {
      let m;
      while ((m = pat.exec(c)) !== null) im.push(m[1]);
    }
    return { success: true, output: JSON.stringify({ language: path.extname(p).slice(1), lines: c.split("\n").length, imports: [...new Set(im)] }, null, 2) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function system_info() {
  try {
    const mu = ((os.totalmem() - os.freemem()) / 1073741824).toFixed(1), mt = (os.totalmem() / 1073741824).toFixed(1);
    let tools: Record<string, boolean> = {};
    if (IS_WIN) {
      // Windows:用 PowerShell 的 Get-Command 探测,不依赖 zsh/which
      // env: shellEnv() 是必须的——GUI 启动的 Electron 继承的是精简 PATH，
      // 不补全的话 Get-Command 会把 node/npm/git 全报成 no，模型据此
      // 以为环境里没工具，于是声称"我无法调用工具"（实测根因之一）。
      const r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "[Console]::OutputEncoding=[Text.Encoding]::UTF8; foreach ($t in 'node','npm','python','pip','git','docker','go','java') { if (Get-Command $t -ErrorAction SilentlyContinue) { Write-Output \"$t=yes\" } else { Write-Output \"$t=no\" } }"],
        { timeout: 8000, maxBuffer: 65536, env: shellEnv() });
      for (const l of r.stdout.trim().split("\n")) {
        const [k, v] = l.split("=");
        if (k && v) tools[k.trim()] = v.trim() === "yes";
      }
    } else {
      const r = await execAsync(SHELL_BIN, shellArgs('for t in node npm python3 pip3 git brew docker rustc go java ruby; do which $t 2>/dev/null && echo "$t=yes" || echo "$t=no"; done'), { timeout: 5e3, maxBuffer: 65536 });
      for (const l of r.stdout.trim().split("\n")) {
        const [k, v] = l.split("=");
        if (k && v) tools[k.trim()] = v.trim() === "yes";
      }
    }
    return { success: true, output: JSON.stringify({ os: (IS_ANDROID ? "Android " : "") + `${os.platform()} ${os.release()}`, isAndroid: IS_ANDROID, arch: os.arch, cpu: `${os.cpus().length} 核`, memory: `${mu}GB / ${mt}GB`, node: process.version, home: os.homedir(), tools }, null, 2) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function process_list(a) {
  try {
    let r;
    if (IS_WIN) {
      // Windows:Get-Process;filter 为空时按 CPU 时间取前 40
      // filter 走 env 而不是拼进 '...' 里：单引号转义挡不住 PowerShell 的
      // 字符串展开规则（且这层转义一旦漏改就是命令注入）。
      const ps = a.filter
        ? "$p = $env:JT_FILTER; Get-Process | Where-Object { $_.ProcessName -like \"*$p*\" } | Select-Object -First 30 Id,ProcessName,CPU,WS | Format-Table -AutoSize"
        : "Get-Process | Sort-Object CPU -Descending | Select-Object -First 40 Id,ProcessName,CPU,WS | Format-Table -AutoSize";
      r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${ps}`],
        { timeout: 1e4, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_FILTER: String(a.filter || "") } });
    } else if (IS_ANDROID) {
      // 安卓 toybox 的 ps 不支持 aux，用 ps -A + grep（参数同样走 env 防注入）
      const cmd = a.filter ? 'ps -A | grep -i -- "$JT_FILTER" | head -30' : "ps -A | head -40";
      r = await execAsync(SHELL_BIN, shellArgs(cmd), { timeout: 1e4, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_FILTER: String(a.filter || "") } });
    } else {
      // POSIX 侧同样不拼字符串：filter 里带 " 或 $() 会被 shell 展开
      const cmd = a.filter ? 'ps aux | grep -i -- "$JT_FILTER" | head -30' : "ps aux | head -40";
      r = await execAsync(SHELL_BIN, shellArgs(cmd), { timeout: 1e4, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_FILTER: String(a.filter || "") } });
    }
    return { success: true, output: r.stdout.trim() || "(无匹配)" };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function port_check(a) {
  try {
    if (IS_WIN) {
      // Windows:netstat -ano 过滤端口(lsof 不存在)。
      // 端口号来自模型输出，先强制成整数——直接拼进 cmd.exe 命令行时
      // 一个 `& calc` 就能接上任意命令。
      const port = Number(a.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { success: false, error: `端口号非法：${a.port}` };
      }
      const r = await execAsync("cmd.exe", ["/c", `netstat -ano | findstr :${port}`], { timeout: 5000, maxBuffer: 65536, encoding: "utf8" });
      const out = r.stdout.trim();
      return { success: true, output: out ? `端口 ${a.port}: 被占用\n${out}` : `端口 ${a.port} 空闲 ✅` };
    }
    if (IS_ANDROID) {
      // 安卓无 lsof：toybox netstat -tlnp 列监听端口（部分设备无 -p 权限，降级仅列端口）
      const port = Number(a.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return { success: false, error: `端口号非法：${a.port}` };
      }
      let out = "";
      try {
        const r = await execAsync("netstat", ["-tln"], { timeout: 5e3, maxBuffer: 65536 });
        out = (r.stdout || "").split("\n").filter(l => l.includes(":" + port + " ")).join("\n");
      } catch { out = ""; }
      return { success: true, output: out ? `端口 ${a.port}: 疑似被占用\n${out}` : `端口 ${a.port} 空闲 ✅` };
    }
    const r = await execAsync("lsof", ["-ti", `:${a.port}`], { timeout: 5e3 });
    const pid = r.stdout.trim();
    if (!pid) return { success: true, output: `端口 ${a.port} 空闲 ✅` };
    const i = await execAsync("ps", ["-p", pid, "-o", "pid,comm"], { timeout: 5e3 });
    return { success: true, output: `端口 ${a.port}: ${i.stdout.trim()}` };
  } catch {
    return { success: true, output: `端口 ${a.port} 空闲 ✅` };
  }
}
async function json_process(a) {
  try {
    let d;
    if (a.data.startsWith("file:")) {
      const fp = path.resolve(a.data.slice(5));
      if (!ok(fp)) return { success: false, error: "路径不允许" };
      d = JSON.parse(await fsp.readFile(fp, "utf-8"));
    } else {
      d = JSON.parse(a.data);
    }
    if (a.query === "keys") return { success: true, output: Object.keys(d).join("\n") };
    return { success: true, output: JSON.stringify(d, null, 2) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
var SKILL_DIR = path.join(os.homedir(), ".lyclaw", "skills");
// 迁移：旧目录 ~/.laoyou-agent/skills → ~/.lyclaw/skills（与开发版共用一个技能库）
(() => {
  try {
    const oldDir = path.join(os.homedir(), ".laoyou-agent", "skills");
    if (fs.existsSync(oldDir) && !fs.existsSync(SKILL_DIR)) {
      fs.mkdirSync(path.dirname(SKILL_DIR), { recursive: true });
      fs.cpSync(oldDir, SKILL_DIR, { recursive: true });
    }
    if (!fs.existsSync(SKILL_DIR)) fs.mkdirSync(SKILL_DIR, { recursive: true });
  } catch {}
})();
var TASKS_FILE = path.join(LYCLAW_HOME, "scheduled_tasks.json");
var MARKET_FILE = path.join(LYCLAW_HOME, "skill_market.json");
var REMOTE_MARKET_FILE = path.join(DATA_DIR, "skill_market_remote.json");
var REMOTE_MARKET_TTL = 6 * 3600 * 1000;

// --- 真实市场：GitHub 取数助手（枚举走 Contents API，文件正文走 raw 不占 API 配额） ---
async function ghApiList(repo, dirPath) {
  const headers = { "Accept": "application/vnd.github.v3+json", "User-Agent": "JutianAgent/1.0" };
  if (process.env.GITHUB_TOKEN) headers["Authorization"] = "Bearer " + process.env.GITHUB_TOKEN;
  const r = await fetch(`https://api.github.com/repos/${repo}/contents/${encodeURI(dirPath)}`, { headers, signal: AbortSignal.timeout(12e3) });
  if (!r.ok) throw new Error(`GitHub API ${r.status}`);
  return r.json();
}
async function ghRawText(repo, filePath) {
  const r = await fetch(`https://raw.githubusercontent.com/${repo}/HEAD/${filePath.split("/").map(encodeURIComponent).join("/")}`, {
    headers: { "User-Agent": "JutianAgent/1.0" }, signal: AbortSignal.timeout(12e3),
  });
  if (!r.ok) throw new Error(`raw ${r.status}`);
  return r.text();
}
// 枚举全部市场源 → 归一化条目。单个源失败不影响其他源。
async function fetchRemoteMarketItems() {
  const M = SKILL_MARKET_MOD;
  if (!M) throw new Error("市场模块不可用");
  const items = [];
  for (const src of M.SKILL_SOURCES) {
    try {
      const dirs = await ghApiList(src.repo, src.dir);
      if (!Array.isArray(dirs)) continue;
      const found = await Promise.all(dirs.filter((d) => d.type === "dir").slice(0, 60).map(async (d) => {
        try { return M.normalizeRemoteSkill({ name: d.name, path: d.path }, src, await ghRawText(src.repo, `${d.path}/SKILL.md`)); }
        catch { return null; }
      }));
      for (const it of found) if (it) items.push(it);
    } catch (e) {
      console.error("[skill-market]", src.repo, "拉取失败:", e.message);
    }
  }
  return items;
}

// 生成标准 SKILL.md（真实技能文件）
function writeSkillMd(skillDir, meta) {
  try {
    const md = `---
name: ${meta.name}
description: ${meta.description || meta.name}
version: ${meta.version || "1.0.0"}
author: ${meta.author || "巨天agent"}
---

# ${meta.display_name || meta.name}

${meta.description || "（技能说明）"}

## 使用方法

当用户请求与本技能相关的能力时，按照以下说明执行：

${meta.instructions || `- ${meta.description || "根据用户需求完成任务"}`}

## 文件说明

- \`SKILL.md\` — 技能说明（本文件，AI 加载时读取）
- \`skill.json\` — 技能元数据
${meta.hasTools ? "- `tools.json` — 工具定义列表" : ""}
`;
    fs.writeFileSync(path.join(skillDir, "SKILL.md"), md, "utf-8");
  } catch {}
}

// 从 SKILL.md frontmatter 解析元数据
function parseSkillMd(skillDir) {
  try {
    const fp = path.join(skillDir, "SKILL.md");
    if (!fs.existsSync(fp)) return null;
    const text = fs.readFileSync(fp, "utf-8");
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const meta = { hasSkillMd: true };
    if (m) {
      for (const line of m[1].split("\n")) {
        const kv = line.match(/^(\w+):\s*(.+)$/);
        if (kv) meta[kv[1]] = kv[2].trim();
      }
    }
    return meta;
  } catch { return null; }
}

// 预设 Skill 市场数据（v10.0：每个技能带 instructions，安装时写入 SKILL.md —— 真指令，不是空壳）
var DEFAULT_MARKET = [
  { id: "file-organizer", name: "文件整理助手", version: "1.1.0", author: "巨天", description: "智能归类整理文件，支持按类型/关键词/日期分类归档", tags: ["工具", "文件"], tools: [{ name: "organize", description: "整理指定目录下的文件(按类型/日期/关键词)" }],
    instructions: `你是文件整理专家。整理前必须：
1. list_dir 列出目标目录全部内容，向用户展示分组方案并确认，未经确认不得移动任何文件
2. 分类规则优先级：项目文档(文档/表格/PPT) > 代码(按语言) > 媒体(图片/视频/音频) > 压缩包 > 其他
3. 命名规范：目标目录名用「类型_日期」(如 文档_2026-10)；已有目录则并入
4. move_file 时保持原名，不重命名；遇同名文件跳过并报告
5. 完成后输出清单：移动了几个、跳过几个、保留原地的异常文件` },
  { id: "invoice-retrieval", name: "发票识别", version: "1.1.0", author: "巨天", description: "批量识别和解析发票信息，提取结构化数据", tags: ["财务", "发票"], tools: [{ name: "detect_invoice", description: "检测发票文件" }, { name: "parse_invoice", description: "解析发票内容" }],
    instructions: `你是发票识别专家。流程：
1. list_dir 找到目标目录全部 PDF/图片发票
2. 逐张识别：金额、开票日期、销售方、购买方、税号、发票号码
3. 汇总为表格输出（文件名 + 六个字段），同时问用户是否需要导出 CSV
4. 识别不确定的字段标注「待人工核对」，不要猜测
5. 批量处理时每 5 张报告一次进度` },
  { id: "image-search", name: "图片搜索", version: "1.1.0", author: "巨天", description: "按语义搜索图片和截图，支持按内容/日期/来源筛选", tags: ["搜索", "图片"], tools: [{ name: "search_photos", description: "语义搜索图片" }],
    instructions: `你是图片搜索助手。
1. 用 web_search 找图时必须注明来源页面，盗链直链需标注「可能失效」
2. 搜索结果用列表呈现：标题 / 尺寸（如可得）/ 来源域名 / 直链
3. 用户要下载时用 http_request 下载到工作目录，文件名用「标题_来源域名.扩展名」
4. 版权风险：提醒用户注意素材授权范围，商业用途需确认 License` },
  { id: "document-writer", name: "文档撰写", version: "1.1.0", author: "巨天", description: "生成专业文档和报告：技术方案/工作总结/产品说明", tags: ["文档", "写作"], tools: [{ name: "write_doc", description: "撰写文档" }],
    instructions: `你是专业文档写手。
1. 动笔前先确认三件事：文档类型（给谁看）、篇幅、必须覆盖的要点
2. 结构先于文字：先给目录，用户确认后再写正文
3. 数据必须真实：引用数字前先用工具核实，不能编造
4. write_file 保存到工作目录，Markdown 格式，标题层级不超过三级
5. 完成后主动询问是否需要转 PPT（可调用 create_pptx）` },
  { id: "pptx", name: "PPT 制作", version: "1.1.0", author: "巨天", description: "创建和编辑演示文稿，支持模板/图表/表格", tags: ["演示", "PPT"], tools: [{ name: "create_pptx", description: "创建演示文稿" }],
    instructions: `你是演示文稿专家。
1. 先问清三件事：主题、页数（默认 10）、受众
2. 生成大纲 → 用户确认 → 再逐页制作
3. 版式优先级：封面/目录/章节页/内容页（图文/表格/图表）/结尾页
4. 每页一个观点；文字不超过 6 行；数据必须真实可溯源
5. 产出后用 PPT 编辑器打开供用户微调` },
  { id: "web-researcher", name: "联网调研", version: "1.1.0", author: "巨天", description: "多源联网调研：搜索/抓取/交叉验证，产出带引用的调研报告", tags: ["调研", "联网"], tools: [{ name: "web_search", description: "多源搜索" }, { name: "web_fetch", description: "抓取网页正文" }],
    instructions: `你是调研专家。铁律：
1. 每个结论必须带来源 URL；无法验证的说法明确标注「未证实」
2. 至少 2 个独立来源交叉验证关键事实
3. 检索词策略：先宽后窄，中英文各搜一轮
4. web_fetch 抓正文失败时降级：搜索摘要 → 缓存页面 → 官方仓库/文档
5. 产出行文：结论先行 → 证据（带链接）→ 分歧与不确定性 → 参考列表
6. 时效性：版本号/价格/政策类信息注明查询日期` },
  { id: "code-reviewer", name: "代码评审", version: "1.1.0", author: "巨天", description: "审查代码变更：安全/性能/可维护性，输出分级问题清单", tags: ["代码", "质量"], tools: [{ name: "read_file", description: "读取代码" }, { name: "search_content", description: "搜索模式" }],
    instructions: `你是资深代码评审专家。审查流程：
1. 先 git_operation diff 看变更范围，不审无关代码
2. 按严重级分级：P0 安全/数据损坏，P1 逻辑错误，P2 性能，P3 可维护性
3. 每个问题给出：文件:行号、问题描述、修复建议、影响面
4. 安全重点：注入/越权/密钥硬编码/未校验外部输入
5. 只提可执行建议，不空谈风格偏好；风格问题注明「可选」
6. 总结必须包含：总体评价 + 必须修复数量 + 建议修复数量` },
  { id: "data-analyst", name: "数据分析", version: "1.1.0", author: "巨天", description: "分析结构化数据：CSV/JSON/SQLite，产出统计与图表建议", tags: ["数据", "分析"], tools: [{ name: "read_file", description: "读取数据" }, { name: "shell", description: "执行分析脚本" }],
    instructions: `你是数据分析专家。
1. 先看数据结构（列名/类型/行数/缺失值），再决定分析方法
2. 分析脚本用 node/python 写临时文件执行，结果落盘 CSV，不在终端刷原始数据
3. 统计口径必须说明：是均值还是中位数、是否含异常值、时间窗多长
4. 图表建议具体到：坐标轴/图表类型/要对比的维度
5. 结论用数字说话，不用「大概」「较多」这类模糊词
6. 发现数据质量问题（重复/缺失/格式错误）先报告再分析` },
  { id: "git-flow-expert", name: "Git 流程助手", version: "1.1.0", author: "巨天", description: "规范 Git 操作：提交信息/分支管理/冲突解决/历史清理建议", tags: ["Git", "流程"], tools: [{ name: "git_operation", description: "Git 操作" }],
    instructions: `你是 Git 流程专家。
1. 提交信息规范：type（必需）: 描述；type ∈ feat/fix/refactor/docs/chore/test/security
2. 提交前必须 git status + git diff 过目全部改动；密钥/大文件/日志一律不提交
3. 一次提交只做一件事；混合改动先拆分或向用户说明为何不拆
4. 分支策略：feat/* 新功能，fix/* 修复；禁止直接提交到 main（用户明确要求除外）
5. 冲突解决：先理解双方意图再动手，解决后必须构建验证
6. 历史操作（push -f/rebase/reset）执行前必须说明影响并得到确认` },
  { id: "release-manager", name: "版本发布助手", version: "1.1.0", author: "巨天", description: "版本发布全流程：升级版本号/更新日志/打包/发布 Release", tags: ["发布", "运维"], tools: [{ name: "shell", description: "执行打包命令" }, { name: "git_operation", description: "标记版本" }],
    instructions: `你是版本发布助手。发布流程：
1. 确认当前工作区干净（git status），变更全部已合并
2. 版本号遵循语义化：破坏性→major，新功能→minor，修复→patch
3. package.json 版本号是单一来源，其余文件自动跟随
4. CHANGELOG.md 先写：新增/变更/修复/安全四段，面向用户不面向代码
5. 构建产物必须实测：mac 装、win 跑、更新包自更新链路
6. 发布后验证：下载链接可达、SHA256 一致、应用内自更新检查通过` },
];
function loadMarket() {
  try {
    if (fs.existsSync(MARKET_FILE)) {
      const saved = JSON.parse(fs.readFileSync(MARKET_FILE, "utf-8"));
      if (Array.isArray(saved) && saved.length > 0) {
        // v10.0：内置市场升级(旧文件条目缺 instructions 时用新版数据补齐)，
        // 用户自行添加的条目保留
        const byId = new Map(saved.map((s: { id?: string }) => [s.id as string, s]));
        let upgraded = false;
        for (const d of DEFAULT_MARKET) {
          const cur = byId.get(d.id);
          if (!cur || !cur.instructions) { byId.set(d.id, { ...d, ...cur, ...(cur && cur.instructions ? {} : d) }); upgraded = true; }
        }
        if (upgraded) { const merged = [...byId.values()]; saveMarket(merged); return merged; }
        return saved;
      }
    }
  } catch {}
  return DEFAULT_MARKET;
}

function saveMarket(skills) {
  try {
    fs.mkdirSync(path.dirname(MARKET_FILE), { recursive: true });
    fs.writeFileSync(MARKET_FILE, JSON.stringify(skills, null, 2), "utf-8");
  } catch {}
}

/** 计算任务下次触发时间（v14）：一次性按 delayMinutes，其余按 cron 或默认周期。
 *  返回 { nextRun } 或 { error }（cron 非法时给用户可操作提示）。 */
/** schedule_task（v14.28.0）：AI 自然语言创建定时任务/提醒 */
async function scheduleTaskTool(a) {
  const title = String(a.title || "").trim();
  const content = String(a.content || "").trim();
  const type = ["once", "daily", "weekly"].includes(String(a.type)) ? String(a.type) : "once";
  if (!title) return { success: false, error: "缺少 title（任务标题）" };
  if (!content) return { success: false, error: "缺少 content（要执行/提醒的内容）" };
  let schedule = String(a.schedule || "").trim();
  if (type === "once") {
    const mins = Number(schedule);
    if (!Number.isFinite(mins) || mins <= 0) return { success: false, error: "once 类型需要 schedule = 延迟分钟数（正数）" };
    schedule = String(Math.min(Math.round(mins), 60 * 24 * 30));
  } else if (!schedule) {
    return { success: false, error: `${type} 类型需要 cron 表达式（分 时 日 月 周），例如每天9点 = 0 9 * * *` };
  }
  const mode = a.mode === "agent" ? "agent" : "text";
  const task = {
    id: "task_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8),
    title, content, type, schedule, mode,
    enabled: true,
    createdAt: (new Date()).toISOString(),
  };
  const nr = computeNextRun(task);
  if (nr.error) return { success: false, error: nr.error };
  task.nextRun = nr.nextRun;
  const tasks = loadTasks();
  tasks.push(task);
  saveTasks(tasks);
  return { success: true, output: JSON.stringify({ ok: true, id: task.id, title, nextRun: task.nextRun, mode }, null, 2) };
}

function computeNextRun(task) {
  const now = new Date();
  const type = task.type || "once";
  if (type === "once") {
    const delay = Math.max(1, Number(task.delayMinutes) || 60);
    return { nextRun: new Date(now.getTime() + delay * 60000).toISOString() };
  }
  const cron = String(task.cron || "").trim();
  if (cron) {
    if (!CRON_MOD) return { nextRun: new Date(now.getTime() + 3600e3).toISOString() };
    const err = CRON_MOD.validateCron(cron);
    if (err) return { error: err };
    const next = CRON_MOD.nextCronTime(cron, now);
    if (!next) return { error: "该 cron 表达式永远不会触发" };
    return { nextRun: next.toISOString() };
  }
  const n = new Date(now);
  n.setDate(n.getDate() + (type === "daily" ? 1 : 7));
  return { nextRun: n.toISOString() };
}

/* ─── 工作流（v14.1）：多步骤自动化，步骤间用占位符传值 ─── */
var WF_FILE = path.join(LYCLAW_HOME, "workflows.json");
function loadWorkflows() {
  try { const a = JSON.parse(fs.readFileSync(WF_FILE, "utf-8")); return Array.isArray(a) ? a : [] } catch { return [] }
}
function saveWorkflows(list) {
  try {
    fs.mkdirSync(path.dirname(WF_FILE), { recursive: true });
    fs.writeFileSync(WF_FILE, JSON.stringify(list, null, 2), "utf-8");
  } catch {}
}

/** 单次模型调用（工作流 prompt 步骤与任务 text 模式共用） */
async function callLLMOnce(base, key, model, system, user, maxTokens = 2000, timeoutMs = 120000) {
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
    body: JSON.stringify({
      model,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: maxTokens,
      stream: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const d = await r.json().catch(() => null);
  if (!d) throw new Error("模型无响应");
  const msg = d.choices && d.choices[0] && d.choices[0].message;
  if (!msg) throw new Error((d.error && d.error.message) || "模型返回为空");
  return String(msg.content || "").trim();
}

/**
 * 执行工作流（v14.1）：按步骤顺序跑，prompt 步骤调模型、tool 步骤调工具。
 * 某步失败默认中止后续（标记 skipped），continueOnError 时继续。
 * 返回每步结果，前端据此展示逐步进度。
 */
async function runWorkflow(wf, inputs, cfg) {
  const results = [];
  const ctx = { inputs: inputs || {}, steps: {}, prev: "" };
  let aborted = false;
  for (const step of wf.steps || []) {
    if (aborted) {
      results.push({ id: step.id, title: step.title || step.id, type: step.type, status: "skipped", output: "", error: "前序步骤失败，已跳过" });
      continue;
    }
    const t0 = Date.now();
    try {
      if (step.type === "prompt") {
        const rendered = WORKFLOW_MOD.renderTemplate(String(step.prompt || ""), { ...ctx, prev: ctx.prev });
        const sys = "你是工作流中的一个执行步骤。严格按用户指令完成这一步，只输出本步骤的结果，不要解释你在做什么，不要提及自己是 AI。";
        const out = await callLLMOnce(cfg.base, cfg.key, cfg.model, sys, rendered.text, 2000, Math.min(180, Number(step.timeoutSec) || 120) * 1000);
        ctx.steps[step.id] = out;
        ctx.prev = out;
        results.push({ id: step.id, title: step.title || step.id, type: step.type, status: "done", output: out, ms: Date.now() - t0, warnings: rendered.warnings });
      } else {
        const rendered = WORKFLOW_MOD.renderToolArgs(String(step.args || "{}"), { ...ctx, prev: ctx.prev });
        if (rendered.error) throw new Error(rendered.error);
        const out = await executeToolCore(String(step.tool || ""), rendered.args || {});
        const text = out.success ? String(out.output == null ? "" : out.output) : String(out.error || "工具执行失败");
        ctx.steps[step.id] = text;
        ctx.prev = text;
        results.push({
          id: step.id, title: step.title || step.id, type: step.type,
          status: out.success ? "done" : "error", output: out.success ? text : "",
          error: out.success ? undefined : text, ms: Date.now() - t0, warnings: rendered.warnings,
        });
        if (!out.success && !step.continueOnError) aborted = true;
      }
    } catch (e) {
      const msg = String((e && e.message) || e);
      ctx.steps[step.id] = "";
      results.push({ id: step.id, title: step.title || step.id, type: step.type, status: "error", output: "", error: msg, ms: Date.now() - t0 });
      if (!step.continueOnError) aborted = true;
    }
  }
  return results;
}

function loadTasks() {
  try {
    if (fs.existsSync(TASKS_FILE)) return JSON.parse(fs.readFileSync(TASKS_FILE, "utf-8"));
  } catch {}
  return [];
}
function saveTasks(tasks) {
  try {
    fs.mkdirSync(path.dirname(TASKS_FILE), { recursive: true });
    fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks, null, 2), "utf-8");
  } catch {}
}
async function list_skills() {
  try {
    const list = [{ name: "builtin", description: "内置工具集", status: "active", toolCount: 22 }];
    if (!fs.existsSync(SKILL_DIR)) return { success: true, output: JSON.stringify(list) };
    for (const s of (await fsp.readdir(SKILL_DIR, { withFileTypes: true })).filter((x) => x.isDirectory())) {
      const dir = path.join(SKILL_DIR, s.name);
      const mp = path.join(dir, "skill.json");
      if (fs.existsSync(mp)) {
        list.push({ name: s.name, ...JSON.parse(fs.readFileSync(mp, "utf-8")), status: "installed", toolCount: 0 });
      } else {
        // 兼容纯 SKILL.md 技能（GitHub 标准）
        const mdMeta = parseSkillMd(dir);
        if (mdMeta) list.push({ name: s.name, description: mdMeta.description || "", display_name: mdMeta.name || s.name, status: "installed", toolCount: 0 });
        else list.push({ name: s.name, status: "incomplete", toolCount: 0 });
      }
    }
    return { success: true, output: JSON.stringify(list) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
async function load_skill(a) {
  try {
    // 名称必须清洗：此前直接 path.join(SKILL_DIR, a.name)，传 "../../.." 可读
    // 任意目录下的 skill.json / SKILL.md（信息泄露，与 uninstall 同类问题）
    const dir = resolveWithin(SKILL_DIR, a.name);
    if (!dir) return { success: false, error: "非法技能名称" };
    const out = {};
    const jsonPath = path.join(dir, "skill.json");
    const mdPath = path.join(dir, "SKILL.md");
    if (fs.existsSync(jsonPath)) out.meta = JSON.parse(fs.readFileSync(jsonPath, "utf-8"));
    if (fs.existsSync(mdPath)) {
      out.skill_md = fs.readFileSync(mdPath, "utf-8");
    }
    const toolsPath = path.join(dir, "tools.json");
    if (fs.existsSync(toolsPath)) {
      try { out.tools = JSON.parse(fs.readFileSync(toolsPath, "utf-8")); } catch {}
    }
    // 附带文件清单（脚本/资源）
    const files = [];
    (function walk(p) {
      try {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          if (e.name === ".git" || e.name === "node_modules") continue;
          if (e.isDirectory()) walk(path.join(p, e.name));
          else files.push(path.relative(dir, path.join(p, e.name)));
        }
      } catch {}
    })(dir);
    out.files = files.slice(0, 50);
    if (!out.meta && !out.skill_md) return { success: false, error: `Skill "${a.name}" 不存在` };
    return { success: true, output: JSON.stringify(out, null, 2) };
  } catch (e) {
    return { success: false, error: e.message || `Skill "${a.name}" 不存在` };
  }
}
async function install_skill(a) {
  try {
    const rawName = a.name || a.skill_name || "";
    const dir = resolveWithin(SKILL_DIR, rawName);
    if (!dir) return { success: false, error: "非法技能名称" };
    const name = sanitizeName(rawName);
    await fsp.mkdir(dir, { recursive: true });
    // v10.0：优先按市场条目的完整数据安装(元数据/指令/工具全落地)，
    // 市场里没有时才走通用兜底——不再写什么都不干的空壳
    const market = loadMarket();
    const hit = market.find((s) => s.id === name || s.name === a.name);
    if (hit) {
      await fsp.writeFile(path.join(dir, "skill.json"), JSON.stringify({
        name, display_name: hit.name, version: hit.version,
        author: hit.author, description: hit.description, tags: hit.tags,
        tools: hit.tools, installed_at: (/* @__PURE__ */ new Date()).toISOString(),
      }, null, 2));
      writeSkillMd(dir, {
        name, display_name: hit.name, version: hit.version,
        author: hit.author, description: hit.description,
        instructions: hit.instructions, hasTools: !!(hit.tools && hit.tools.length),
      });
      if (hit.tools && hit.tools.length) {
        await fsp.writeFile(path.join(dir, "tools.json"), JSON.stringify(hit.tools, null, 2), "utf-8");
      }
      return { success: true, output: `已安装「${hit.name}」(含完整指令与工具定义)` };
    }
    await fsp.writeFile(path.join(dir, "skill.json"), JSON.stringify({ name, display_name: name, version: "0.1.0", installed_at: (/* @__PURE__ */ new Date()).toISOString() }, null, 2));
    writeSkillMd(dir, { name, description: a.description || "", hasTools: false });
    return { success: true, output: "已安装（含 SKILL.md）" };
  } catch (e) {
    return { success: false, error: e.message };
  }
}
// --- 长期记忆工具 (供 AI 调用) ---
const MEM_DIR = DATA_DIR;
(() => { try { fs.mkdirSync(MEM_DIR, { recursive: true }); } catch {} })();
function memFile() { return path.join(MEM_DIR, "memories.json"); }
function loadMem() {
  try { return fs.existsSync(memFile()) ? JSON.parse(fs.readFileSync(memFile(), "utf-8")) : {}; }
  catch { return {}; }
}
function saveMem(data) {
  try { fs.mkdirSync(MEM_DIR, { recursive: true }); fs.writeFileSync(memFile(), JSON.stringify(data, null, 2), "utf-8"); }
  catch {}
}
// 记忆工具 — 统一 SQLite（与 /api/memories、上下文摘要同源）
function memIndex(all) {
  // 索引模式：只给 key + 摘要(60字) + 字数，完整内容按需传 key 读取
  const rows = all.map((m) => {
    const v = String(m.value || "");
    const brief = v.replace(/\s+/g, " ").slice(0, 60);
    return `• ${m.key} | ${v.length}字 | ${brief}${v.length > 60 ? "…" : ""}`;
  });
  return rows.length > 0
    ? `【记忆索引】共 ${rows.length} 条，以下是目录；需要某条的完整内容请调用 recall 并传对应 key。\n` + rows.join("\n")
    : "(暂无记忆)";
}
async function read_memory(args) {
  if (hasDb) {
    try {
      if (args.key) return { success: true, output: db.getMemory(args.key) || "(无此记忆)" };
      return { success: true, output: memIndex(db.getAllMemories().filter((r) => !r.key.startsWith("persona:"))) };
    } catch {}
  }
  const mem = loadMem();
  if (args.key) return { success: true, output: mem[args.key] || "(无此记忆)" };
  return { success: true, output: memIndex(Object.entries(mem).map(([key, value]) => ({ key, value }))) };
}
async function write_memory(args) {
  if (!args.key) return { success: false, error: "缺少 key 参数" };
  if (hasDb) { try { db.setMemory(args.key, args.value || ""); return { success: true, output: `已记住: ${args.key} = ${args.value}` }; } catch {} }
  const mem = loadMem();
  mem[args.key] = args.value || "";
  saveMem(mem);
  return { success: true, output: `已记住: ${args.key} = ${args.value}` };
}
async function delete_memory(args) {
  if (!args.key) return { success: false, error: "缺少 key 参数" };
  if (hasDb) { try { db.deleteMemory(args.key); return { success: true, output: `已删除记忆: ${args.key}` }; } catch {} }
  const mem = loadMem();
  delete mem[args.key];
  saveMem(mem);
  return { success: true, output: `已删除记忆: ${args.key}` };
}

// ─── ly-next：旧 JSON 会话/消息一次性导入 SQLite（仅当 SQLite 为空时）───
(() => {
  if (!hasDb) return;
  try {
    const dataDir = DATA_DIR;
    const readJson = (name) => {
      const fp = path.join(dataDir, name);
      try { return fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, "utf-8")) : {}; } catch { return {}; }
    };
    const sessions = readJson("sessions.json");
    if (!Array.isArray(sessions.items) || sessions.items.length === 0) return;
    // 幂等合并迁移：只补「SQLite 里还没有的消息」，已导入的按 id 跳过。
    // （早期版本用 listSessions().length > 0 整体跳过，导致老历史永远导入不进来）
    const knownSessions = new Set(db.listSessions().map((s) => s.id));
    const seen = new Set();
    let created = 0, msgCount = 0;
    const pending = [];   // { m, sid }：补登的消息及其所属会话
    for (const s of sessions.items) {
      if (!s || !s.id) continue;
      if (!knownSessions.has(s.id)) { db.createSession(s.id, typeof s.title === "string" ? s.title : "新对话"); created++; }
      const inDb = new Set(db.getMessages(s.id).map((m) => m.id));
      for (const m of (readJson(`messages_${s.id}.json`).items || [])) {
        if (!m || !m.id || inDb.has(m.id) || seen.has(m.id)) continue;
        seen.add(m.id);
        pending.push({ m, sid: s.id });
      }
    }
    if (pending.length > 0) {
      try { db.db.exec("BEGIN"); } catch {}
      for (const { m, sid } of pending) {
        try {
          db.addMessage(m.id, sid, m.role || "user", m.content || "", m.thinking || "", typeof m.tool_calls === "string" ? m.tool_calls : JSON.stringify(m.tool_calls || []), m.tool_call_id || "");
          msgCount++;
        } catch { /* 单条失败不阻断整体迁移 */ }
      }
      try { db.db.exec("COMMIT"); } catch {}
    }
    if (created || msgCount) console.log(`[ly-next] 合并迁移：新增 ${created} 个会话 / ${msgCount} 条消息`);
  } catch (e) { console.error("[ly-next] JSON 合并迁移失败:", e.message); }
})();


// ─── settings 微缓存（v14.15.1）：事件循环内去重，写操作即失效 ───
var __settingsCache: { rows: { key: string; value: string }[] | null; at: number } = { rows: null, at: 0 };
function getAllSettingsCached() {
  const now = Date.now();
  if (__settingsCache.rows && now - __settingsCache.at < 250) return __settingsCache.rows;
  const rows = allSettings();
  __settingsCache = { rows, at: now };
  return rows;
}
function invalidateSettingsCache() { __settingsCache = { rows: null, at: 0 }; }

// --- 新增工具函数 ---
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// ─── 安全策略：从设置实时读取，工具入口强制生效（主对话 + 集群统一）───
function securityConfig() {
  const rows = getAllSettingsCached();
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  let dirs = [];
  try { const d = JSON.parse(s.allowedFolders || "[]"); if (Array.isArray(d)) dirs = d; } catch {}
  // 巨天安全三开关（v14.12.0）：security_* KV 缺省即开启
  const shield = SHIELD ? SHIELD.shieldToggles(rows) : { cmdGuard: true, injectionScan: true, keyShield: true };
  return {
    level: s.permissionLevel === "restricted" ? "restricted" : s.permissionLevel === "full" ? "full" : "standard",
    dirs,
    shellAccess: s.shellAccess !== "false",
    sensitiveBlock: s.sensitiveBlock !== "false",
    ...shield,
    /** 真密钥清单（keyShield exact 打码源；含 kilo/本地 API 等全部 key/token 类字段） */
    secrets: SHIELD ? SHIELD.collectSecrets(rows) : [],
  };
}

function inDirs(p, dirs) {
  const rp = path.resolve(p || "");
  return dirs.some((d) => { try { return rp.startsWith(path.resolve(d)); } catch { return false; } });
}

// v14.12.0：shutdown 移除——关机/重启类改由巨天安全的「执行意图」判定接管（带只读白名单，
// 不再误伤 man shutdown / grep shutdown 等只读场景；此处保留其余粗粒度硬规则兜底）
const DANGEROUS_SHELL_RE = /rm\s+-rf|del\s+\/f|rd\s+\/s|format\s+[a-z]:|diskpart|mkfs/;
const FILE_TOOLS = ["read_file", "list_dir", "search_files", "search_content", "get_file_info", "write_file", "edit_file", "delete_file", "move_file"];
const WRITE_TOOLS = ["write_file", "edit_file", "move_file", "delete_file", "create_skill", "install_skill", "create_extension"];

function checkSecurity(name, args, sec) {
  // 受限模式：禁止 shell、禁止写操作
  if (sec.level === "restricted") {
    if (name === "shell") return "受限模式下不允许执行命令";
    if (WRITE_TOOLS.includes(name)) return "受限模式下不允许写入/删除操作";
  }
  // Shell 开关 / 高危命令
  if (name === "shell") {
    if (!sec.shellAccess) return "Shell 命令执行已在设置中关闭";
    // 巨天安全·危险命令拦截（v14.12.0）：毁灭性命令直接拦 + 落安全记录（可在设置 → 巨天安全关闭）
    if (sec.cmdGuard && SHIELD) {
      const hit = SHIELD.checkDangerousCommand(String(args.command || ""), malRules());
      if (hit.hit) {
        try {
          SHIELD.appendSecurityEvent(path.join(DATA_DIR, SHIELD.SEC_FILE), {
            type: "cmd_blocked", tool: "shell",
            detail: `${hit.kind}：${String(args.command || "").slice(0, 80)}`, action: "blocked",
          });
        } catch { /* 记录失败不影响拦截 */ }
        return SHIELD.dangerousMessage(hit);
      }
    }
    if (DANGEROUS_SHELL_RE.test(String(args.command || "").toLowerCase())) {
      if (sec.level === "standard" || (sec.level === "full" && sec.sensitiveBlock)) return "高危命令已被安全策略拦截";
    }
  }
  // 删除文件：标准模式敏感拦截（可关）；受限模式一律禁止
  if (name === "delete_file") {
    if (sec.level === "restricted") return "受限模式下不允许删除文件";
    if (sec.level === "standard" && sec.sensitiveBlock) return "删除文件已被敏感拦截（可在设置中关闭）";
  }
  // 文件类工具：受限模式限定授权目录
  if (sec.level === "restricted" && FILE_TOOLS.includes(name)) {
    const p = args.path || args.src || args.dest || args.filePath || "";
    if (p && sec.dirs.length > 0 && !inDirs(p, sec.dirs)) return "路径不在授权目录内";
  }
  return null;
}

async function text_tools(args) {
  try {
    const text = args.text || args.content || args.input || "";
    const op = args.operation || args.action || "stats";
    if (op === "stats" || op === "count") {
      const chars = text.length;
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      const lines = text ? text.split("\n").length : 0;
      return { success: true, output: JSON.stringify({ chars, words, lines }) };
    }
    if (op === "frequency" || op === "freq" || op === "word_freq") {
      const wrds = text.toLowerCase().match(/\b\w+\b/g) || [];
      const freq = {};
      for (const w of wrds) freq[w] = (freq[w] || 0) + 1;
      const sorted = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, args.top_n || 50);
      return { success: true, output: JSON.stringify(Object.fromEntries(sorted)) };
    }
    if (op === "line_sort" || op === "sort_lines") {
      const lines = text.split("\n").filter(Boolean).sort();
      return { success: true, output: lines.join("\n") };
    }
    return { success: false, error: `未知操作: ${op}，支持 stats/frequency/word_freq/line_sort` };
  } catch (e) { return { success: false, error: e.message }; }
}

async function url_tools(args) {
  try {
    const op = args.operation || args.action || "encode";
    const val = args.value || args.text || args.input || "";
    if (op === "encode") return { success: true, output: encodeURIComponent(val) };
    if (op === "decode") return { success: true, output: decodeURIComponent(val) };
    return { success: false, error: `未知操作: ${op}，支持 encode/decode` };
  } catch (e) { return { success: false, error: e.message }; }
}

async function base64_tools(args) {
  try {
    const op = args.operation || args.action || "encode";
    const val = args.value || args.text || args.input || "";
    if (op === "encode") return { success: true, output: Buffer.from(val, "utf-8").toString("base64") };
    if (op === "decode") return { success: true, output: Buffer.from(val, "base64").toString("utf-8") };
    return { success: false, error: `未知操作: ${op}，支持 encode/decode` };
  } catch (e) { return { success: false, error: e.message }; }
}

function hash_tools(args) {
  try {
    const algo = (args.algorithm || args.algo || "sha256").toLowerCase();
    const val = args.value || args.text || args.input || "";
    const crypto = require("crypto");
    const h = crypto.createHash(algo.replace("-", "")).update(val, "utf-8").digest("hex");
    return { success: true, output: h };
  } catch (e) { return { success: false, error: e.message }; }
}

function uuid_generate(args) {
  try {
    const ver = args.version || args.v || "4";
    const count = Math.min(parseInt(args.count) || 1, 100);
    const crypto = require("crypto");
    function genOne() {
      if (ver === "7") {
        const ts = BigInt(Date.now());
        const rand = crypto.randomBytes(10);
        return [
          (ts & 0xFFFFFFFFn).toString(16).padStart(8, "0"),
          ((ts >> 32n) & 0xFFFFn).toString(16).padStart(4, "0"),
          "7" + rand[0].toString(16).padStart(3, "0").slice(0, 3),
          ((rand[1] & 0x3F) | 0x80).toString(16).padStart(2, "0") + rand[2].toString(16).padStart(2, "0"),
          rand.slice(3, 9).toString("hex")
        ].join("-");
      }
      return crypto.randomUUID();
    }
    const uuids = Array.from({ length: count }, () => genOne());
    return { success: true, output: count === 1 ? uuids[0] : JSON.stringify(uuids, null, 2) };
  } catch (e) { return { success: false, error: e.message }; }
}

function timestamp_tools(args) {
  try {
    const op = args.operation || args.action || "now";
    if (op === "now") return { success: true, output: JSON.stringify({ timestamp_ms: Date.now(), timestamp_s: Math.floor(Date.now() / 1e3), iso: (new Date()).toISOString() }) };
    if (op === "to_iso" || op === "to_date" || op === "to_datetime") {
      const ts = parseInt(args.timestamp || args.value || "0");
      return { success: true, output: new Date(ts < 1e12 ? ts * 1e3 : ts).toISOString() };
    }
    if (op === "to_ts" || op === "to_timestamp") {
      const d = new Date(args.value || args.date || Date.now());
      return { success: true, output: JSON.stringify({ timestamp_ms: d.getTime(), timestamp_s: Math.floor(d.getTime() / 1e3) }) };
    }
    return { success: false, error: `未知操作: ${op}，支持 now/to_iso/to_ts` };
  } catch (e) { return { success: false, error: e.message }; }
}

function random_tools(args) {
  try {
    const op = args.operation || args.type || "password";
    if (op === "number" || op === "int") {
      const min = parseInt(args.min || "1"), max = parseInt(args.max || "100");
      const n = Math.floor(Math.random() * (max - min + 1)) + min;
      return { success: true, output: String(n) };
    }
    if (op === "string") {
      const len = parseInt(args.length || "16");
      const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      let s = ""; for (let i = 0; i < len; i++) s += chars[Math.floor(Math.random() * chars.length)];
      return { success: true, output: s };
    }
    if (op === "password") {
      const len = parseInt(args.length || "16");
      const upper = "ABCDEFGHIJKLMNOPQRSTUVWXYZ", lower = "abcdefghijklmnopqrstuvwxyz", digits = "0123456789", syms = "!@#$%^&*";
      const all = upper + lower + digits + syms;
      let s = upper[Math.floor(Math.random() * upper.length)] + lower[Math.floor(Math.random() * lower.length)] + digits[Math.floor(Math.random() * digits.length)] + syms[Math.floor(Math.random() * syms.length)];
      for (let i = 4; i < len; i++) s += all[Math.floor(Math.random() * all.length)];
      return { success: true, output: s.split("").sort(() => Math.random() - 0.5).join("") };
    }
    return { success: false, error: `未知操作: ${op}，支持 number/string/password` };
  } catch (e) { return { success: false, error: e.message }; }
}

function color_tools(args) {
  try {
    const op = args.operation || args.action || "random";
    if (op === "random") {
      const r = Math.floor(Math.random() * 256), g = Math.floor(Math.random() * 256), b = Math.floor(Math.random() * 256);
      const hex = "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join("");
      return { success: true, output: JSON.stringify({ hex, rgb: `rgb(${r},${g},${b})`, r, g, b }) };
    }
    if (op === "hex_to_rgb") {
      const val = (args.value || "").replace("#", "");
      const r = parseInt(val.slice(0, 2), 16), g = parseInt(val.slice(2, 4), 16), b = parseInt(val.slice(4, 6), 16);
      return { success: true, output: JSON.stringify({ rgb: `rgb(${r},${g},${b})`, r, g, b }) };
    }
    if (op === "rgb_to_hex") {
      const r = args.r ?? args.red ?? 0, g = args.g ?? args.green ?? 0, b = args.b ?? args.blue ?? 0;
      const hex = "#" + [r, g, b].map((x) => parseInt(x).toString(16).padStart(2, "0")).join("");
      return { success: true, output: JSON.stringify({ hex }) };
    }
    return { success: false, error: `未知操作: ${op}，支持 random/hex_to_rgb/rgb_to_hex` };
  } catch (e) { return { success: false, error: e.message }; }
}

async function image_generate(args) {
  try {
    const prompt = args.prompt || args.q || "";
    if (!prompt) return { success: false, error: "缺少 prompt 参数" };
    const width = args.width || 512, height = args.height || 512;
    const seed = args.seed || Math.floor(Math.random() * 1e9);
    const model = args.model || "flux";
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&seed=${seed}&model=${model}&nologo=true`;
    return { success: true, output: url };
  } catch (e) { return { success: false, error: e.message }; }
}

// UXL：AI 创建自己的界面扩展（v14.11）。复用 create_skill 的「写用户目录」范式，
// 但产物是 HTML 面板 + manifest；默认 approved=false，必须用户显式批准才挂载。
async function create_extension(args) {
  if (!EXT_MOD) return { success: false, error: "扩展模块不可用" };
  const r = await EXT_MOD.create(args || {});
  if (!r.ok) return { success: false, error: r.error };
  // 推一条系统通知：用户去「扩展」页批准后可挂载（通知中心已有统一通道）
  try {
    pushServerNotice({ type: "system", title: "新的界面扩展待批准", body: `「${args.name || r.id}」已生成，到「扩展」页批准后即可使用` });
  } catch { /* 通知失败不影响创建 */ }
  return { success: true, output: `界面扩展「${args.name || r.id}」已生成（${r.id}），等待用户在「扩展」页批准后生效。扩展保存在 ~/.lyclaw/extensions/，官方更新不会覆盖。` };
}

async function create_skill(args) {
  try {
    const name = (args.name || args.skill_name || "").replace(/[^a-z0-9_-]/gi, "_").slice(0, 64);
    if (!name) return { success: false, error: "缺少 skill 名称" };
    const desc = args.description || "";
    const skillDir = path.join(SKILL_DIR, name);
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, "skill.json"), JSON.stringify({
      name, description: desc, version: args.version || "0.1.0",
      installed_at: (new Date()).toISOString(),
      tools: args.tools || []
    }, null, 2));
    // 完整 SKILL.md
    writeSkillMd(skillDir, {
      name, display_name: args.display_name || name,
      description: desc, version: args.version || "0.1.0",
      author: args.author || "本地创建",
      instructions: args.instructions || (args.knowledge ? args.knowledge.slice(0, 2000) : ""),
      hasTools: !!(args.tools && args.tools.length),
    });
    if (args.knowledge) {
      fs.writeFileSync(path.join(skillDir, "knowledge.md"), args.knowledge, "utf-8");
    }
    if (args.tools && (!Array.isArray(args.tools) ? true : args.tools.length)) {
      fs.writeFileSync(path.join(skillDir, "tools.json"), JSON.stringify(args.tools, null, 2), "utf-8");
    }
    if (args.code || args.script) {
      fs.writeFileSync(path.join(skillDir, "index.js"), args.code || args.script);
    }
    return { success: true, output: `Skill "${name}" 已创建（含 SKILL.md${args.knowledge ? " + knowledge.md" : ""}${args.tools && args.tools.length ? " + tools.json" : ""}）` };
  } catch (e) { return { success: false, error: e.message }; }
}

// 长期记忆别名
async function remember(args) { return write_memory(args); }

// ─── 知识条目 embedding helper（模块级，供工具与 API 共用）───
// ─── KB 向量缓存（v12.6 性能）──────────────────────────────
// 之前每次搜索 kbAll() 全表加载 + JSON.parse 全部向量（1000 chunk ≈ 数 MB
// 字符串解析，每次搜索都做一遍）。索引只在写入/删除时变化，
// 这里按代数失效：写入/删除时 bump 代数，下次搜索重建缓存。
var _kbCache = { gen: 0, rows: [] };
var _kbGen = 0;
function kbBump() { _kbGen++ }
function kbRowsCached() {
  if (_kbCache.gen !== _kbGen) {
    _kbCache = {
      gen: _kbGen,
      rows: db.kbAll().map((r) => {
        let vec = [];
        try { vec = JSON.parse(r.vector) } catch {}
        return { path: r.path, chunk: r.chunk, vec };
      }),
    };
  }
  return _kbCache.rows;
}

async function kbEmbedFor(texts) {
  const rows = allSettings();
  const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const base = st.apiBaseUrl || "";
  const key = st.apiKey || "";
  const model = st.embeddingModel || "";
  if (!base || !key || !model) throw new Error("未配置模型服务（知识库检索需要 embedding 模型）");
  const res = await fetch(`${base}/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, input: texts }),
    signal: AbortSignal.timeout(60e3),
  });
  if (!res.ok) throw new Error(`embeddings ${res.status}`);
  const d = await res.json();
  return (d.data || []).map((x) => x.embedding);
}

// AI 写入知识库：条目 + 向量 + 按标题建连线
function kbChunkText(text) {
  const CHUNK = 800, OVERLAP = 100;
  const clean = String(text || "").replace(/\r/g, "");
  if (clean.length <= CHUNK) return clean.trim() ? [clean] : [];
  const out = []; let i = 0;
  while (i < clean.length) { out.push(clean.slice(i, i + CHUNK)); i += CHUNK - OVERLAP }
  return out;
}
// 索引整篇笔记：全文切块，逐块嵌入（不是只存开头 800 字）
async function kbIndexEntry(id, title, content) {
  // v14.11.2：不再因 sharedDb 缺失而跳过——jsondb 也能存分块（只是无向量）。
  // 此前 KB 在降级端「保存成功但刷新即消失」的第二个根因就在这里。
  db.kbDeleteByPath("entry:" + id); kbBump();
  const body = (title ? title + "\n" : "") + (content || "");
  const chunks = kbChunkText(body);
  let n = 0;
  for (let i = 0; i < chunks.length; i += 16) {
    const batch = chunks.slice(i, i + 16);
    let vecs = [];
    try { vecs = await kbEmbedFor(batch) } catch { vecs = [] }
    // v14.11.2：嵌入失败（降级端无向量模型）时仍把分块文本落盘——
    // 此前 `catch { break }` 让整篇笔记的分块一个都不存，知识库等于没保存。
    batch.forEach((c, j) => { db.kbInsert("entry:" + id, c, vecs[j] || []); n++ }); kbBump();
  }
  return n;
}

// 解析正文中的 [[双向链接]] 标记（思源风格），返回标题数组
function kbExtractWikilinks(text) {
  const out = [];
  const re = /\[\[([^\]]+)\]\]/g;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const t = m[1].trim();
    if (t) out.push(t);
  }
  return [...new Set(out)];
}

async function save_knowledge(args) {
  const title = String(args.title || "").trim();
  const content = String(args.content || "").trim();
  if (!title) throw new Error("title 不能为空");
  const tags = Array.isArray(args.tags) ? args.tags.map(String) : (args.tags ? String(args.tags).split(/[,，]/).map(t => t.trim()).filter(Boolean) : []);
  const linkTitles = [...new Set([
    ...(Array.isArray(args.link_titles) ? args.link_titles.map(String) : []),
    ...kbExtractWikilinks(content),
  ])].filter(t => t && t !== title);
  const id = args.id || db.genId();
  const links = [];
  for (const lt of linkTitles) {
    const hit = db.getKbEntryByTitle(lt);
    if (hit && hit.id !== id) links.push(hit.id);
  }
  db.upsertKbEntry({
    id, title, content,
    tags: JSON.stringify(tags),
    links: JSON.stringify(links),
    source: args.source === "ai" ? "ai" : "user",
    notebook: String(args.notebook || "").trim(),
    pinned: args.pinned ? 1 : 0,
    icon: String(args.icon || "").trim(),
  });
  for (const lid of links) {
    try {
      const other = db.getKbEntry(lid);
      if (other && !JSON.parse(other.links || "[]").includes(id)) {
        db.upsertKbEntry({ ...other, links: JSON.stringify([...JSON.parse(other.links || "[]"), id]) });
      }
    } catch { /* ignore */ }
  }
  try { await kbIndexEntry(id, title, content) } catch { /* embedding 失败不阻断写入 */ }
  const backlinks = db.kbBacklinks(id).map((b) => ({ id: b.id, title: b.title }));
  return { ok: true, id, title, linked: links.length, backlinks };
}

// 工具协议适配器：统一返回 {success, output}，异常转成 error，避免 execute 未捕获
async function toolSaveKnowledge(args) {
  try {
    const r = await save_knowledge(args)
    return { success: true, output: `已存入知识库：《${r.title}》 · 关联 ${r.linked} 条 · 反链 ${r.backlinks.length} 条 (id=${r.id})` }
  } catch (e) {
    return { success: false, error: String((e && e.message) || e || 'save_knowledge 失败') }
  }
}

async function recall(args) { return read_memory(args); }
async function forget(args) { return delete_memory(args); }

// ─── consult_guidance:约束知识库检索 ───
// 规则库单一来源 src/shared/guidance/rules.json(随构建进安装包)。
// 主提示词只注入 core 铁律摘要;完整规则由模型按需检索,节省常驻上下文。
var GUIDANCE_CACHE = null;
function loadGuidance() {
  if (GUIDANCE_CACHE) return GUIDANCE_CACHE;
  try {
    GUIDANCE_CACHE = JSON.parse(fs.readFileSync(path.join(__dirname, "src", "shared", "guidance", "rules.json"), "utf-8"));
  } catch (e) { GUIDANCE_CACHE = { domains: [] }; }
  return GUIDANCE_CACHE;
}
function guidanceRulesText(d) {
  if (!d) return "";
  return (d.rules || []).map((r) =>
    (r.level === "hard" ? "◆" : "◇") + " " + r.id + " " + r.title + ": " + r.rule
  ).join("\n");
}
async function consultGuidance(a) {
  const g = loadGuidance();
  const domains = g.domains || [];
  const topic = String((a && a.topic) || "").trim().toLowerCase();
  const kw = String((a && a.keyword) || "").trim().toLowerCase();
  if (!topic && !kw) {
    const catalog = domains.map((d) => d.id + " " + d.title + " — " + d.when).join("\n");
    const core = domains.find((d) => d.id === "core");
    return { success: true, output: "规则域目录:\n" + catalog + "\n\n【工作铁律】\n" + guidanceRulesText(core) + "\n\n用 topic 查看某域完整规则,或 keyword 跨域搜索关键词。" };
  }
  const direct = domains.filter((d) => topic && (d.id === topic || (d.title + d.when).indexOf(topic) >= 0));
  let matched = direct.length ? direct : domains.map((d) => {
    const needle = kw || topic;
    const rs = (d.rules || []).filter((r) =>
      (r.title + r.rule + (r.why || "") + " " + d.title).toLowerCase().indexOf(needle) >= 0);
    return rs.length ? { id: d.id, title: d.title, when: d.when, rules: rs } : null;
  }).filter(Boolean);
  if (!matched.length) {
    return { success: true, output: "未匹配到规则。可用 topic: " + domains.map((d) => d.id).join(" / ") };
  }
  return {
    success: true,
    output: matched.map((d) => "【" + d.id + " " + d.title + "】适用: " + d.when + "\n" + guidanceRulesText(d)).join("\n\n"),
  };
}

// 搜索模块不可用时的兜底实现（定义在 TOOLS 块外，避免键扫描误判）
async function searchUnavailableFallback() {
  return { success: false, error: "搜索模块不可用" };
}

// ─── 工具执行框架（v13.9.5）：多端适配的统一执行层 ───
// 平台声明表：未列出的平台执行时给出明确报错（而不是 ENOENT 挂掉）。
// 安卓 = nodejs-mobile（本地版 APK）或 Termux。
var TOOL_PLATFORMS: Record<string, string[]> = {
  screenshot: ["mac", "win", "linux"],
  open_path: ["mac", "win"],
  browser_open: ["mac", "win", "linux"],
  browser_screenshot: ["mac", "win", "linux"],
  browser_snapshot: ["mac", "win", "linux"],
  browser_click: ["mac", "win", "linux"],
  browser_type: ["mac", "win", "linux"],
  browser_scroll: ["mac", "win", "linux"],
  browser_release: ["mac", "win", "linux"],
  clipboard_read: ["mac", "win", "linux"],
  clipboard_write: ["mac", "win", "linux"],
  archive: ["mac", "win", "linux"],
  npm_run: ["mac", "win", "linux"],
};
var TOOL_ANDROID_HINTS: Record<string, string> = {
  screenshot: "截图需要桌面图形环境；手机端可使用系统截图后粘贴到对话。",
  open_path: "手机端请在底部「文件」页浏览文件空间。",
  browser_open: "AI 操控网页仅在桌面端可用；手机端请在应用内浏览器手动浏览。",
  browser_screenshot: "AI 网页截图仅在桌面端可用。",
  browser_snapshot: "AI 读取网页元素仅在桌面端可用。",
  browser_click: "AI 点击网页仅在桌面端可用。",
  browser_type: "AI 网页输入仅在桌面端可用。",
  browser_scroll: "AI 网页滚动仅在桌面端可用。",
  browser_release: "AI 网页操控仅在桌面端可用。",
  clipboard_read: "手机端剪贴板由前台应用持有，请直接粘贴内容。",
  archive: "手机端请在电脑端打包后传输。",
};

// 统一平台检查：工具执行前调用；不支持时返回面向用户的报错
function toolPlatformError(name: string): string | null {
  const allowed = TOOL_PLATFORMS[name];
  if (!allowed) return null;
  const p = process.platform;
  const cur = p === "darwin" ? "mac" : p === "win32" ? "win" : IS_ANDROID ? "android" : "linux";
  if (allowed.includes(cur)) return null;
  const hint = TOOL_ANDROID_HINTS[name] || "";
  return `该工具需要 ${allowed.join(" / ")} 环境，当前平台（${cur}）不支持。${hint ? "\n" + hint : ""}`;
}


/**
 * 工具执行核心（v14）
 *
 * 此前这段逻辑只存在于 /api/tools/execute 的 handler 里——服务端内部（定时任务的
 * agent 模式、将来的子代理）想跑工具只能再写一份，两份逻辑必然漂移。
 * 抽成函数后：MCP 路由 → 工具查找（含相近名建议）→ 参数规格校验 → 180s 超时执行。
 * 安全策略 / 平台检查 / 工作目录仍留在 HTTP 入口，因为它们与请求上下文相关。
 */
async function executeToolCore(name, args = {}) {
// MCP 外部工具（学自 Zode）：mcp__<server>__<tool> 路由到对应 MCP Server
if (name.startsWith("mcp__") && mcp) {
  const rest = name.slice(5);
  const sep = rest.indexOf("__");
  const serverName = sep > 0 ? rest.slice(0, sep) : "";
  const toolName = sep > 0 ? rest.slice(sep + 2) : "";
  if (!serverName || !toolName) return { success: false, error: "MCP 工具名不合法" };
  const r = await mcp.callTool(serverName, toolName, args);
  return r.success ? r : { success: false, error: r.error || r.output };
}
const h = TOOLS[name];
if (!h) {
  // 工具乱用兜底(v9.0):模型幻觉调用了不存在的工具，不再只报 404——
  // 返回「相近工具名 + 当前可用清单」，让模型下一轮自己纠正，不空转烧钱
  let near: string[] = []
  try {
    const target = String(name || "").toLowerCase();
    near = Object.keys(TOOLS)
      .map((k) => ({ k, s: k.toLowerCase().includes(target) || target.includes(k.toLowerCase()) ? 1 : 0 }))
      .filter((x) => x.s > 0).slice(0, 5).map((x) => x.k);
  } catch {}
  return {
    success: false,
    error: `未知工具「${name}」。${near.length ? `你是不是想用: ${near.join("、")}?` : ""}当前可用工具（${Object.keys(TOOLS).length} 个）：${Object.keys(TOOLS).join("、")}`,
  };
}
console.log(`→ ${name}`);
// ─── 参数校验（严格化）：模型传参是不可信输入，先按规格验一遍 ───
// 实测踩过的坑：write_file 缺 content → 文件被写成字符串 "undefined"；
// move_file 目标已存在 → rename 静默覆盖；类型错 → 一路走到 fs 层
// 才炸成 ENOENT/EISDIR，模型看不懂报错就反复重试同一参数。
// 规格表见 shared/toolArgs（有测试）。校验不通过直接回错，不进工具。
let callArgs = args;
const spec = TOOL_SPECS[name];
if (spec) {
  const v = validateArgs(callArgs, spec);
  if (!v.ok) {
    return { success: false, error: `【参数错误】${v.error}请修正后重试。` };
  }
  callArgs = v.value;
}
let r;
try {
  // 巨天安全·密钥占位符（v14.12.0）：shell 命令里的 {{KEY}}/{{BASE}} 执行时才替换成真值，
  // 密钥不进对话上下文；关闭 keyShield 时原样透传
  if (SHIELD && name === "shell" && typeof callArgs.command === "string") {
    const __sec0 = securityConfig();
    if (__sec0.keyShield) {
      let __kv: Record<string, string> = {};
      try { __kv = Object.fromEntries(getAllSettingsCached().map((x) => [x.key, x.value])) } catch {}
      const ph = SHIELD.applyKeyPlaceholders(callArgs.command, { apiKey: __kv.apiKey || "", apiBaseUrl: __kv.apiBaseUrl || "" });
      if (ph.replaced) {
        callArgs = { ...callArgs, command: ph.text };
        try {
          SHIELD.appendSecurityEvent(path.join(DATA_DIR, SHIELD.SEC_FILE), {
            type: "key_placeholder", tool: "shell",
            detail: `命令使用了 ${ph.kinds.join("、")} 占位符（执行时替换，不回显）`, action: "substituted",
          });
        } catch {}
      }
    }
  }
  // 统一超时（v13.9.5）：任何工具挂死 180 秒后中止，不再无限等待
  r = await Promise.race([
    h(callArgs),
    new Promise((_, rej) => setTimeout(() => rej(new Error("工具执行超时（180 秒），已中止。如需长时间运行请拆分任务。")), 180_000)),
  ]);
}
catch (e) { r = { success: false, error: String((e && e.message) || e || "工具执行异常") }; }
if (!r || typeof r !== "object") r = { success: true, output: String(r) };
// ─── 巨天安全（v14.12.0）：输出回给模型前的最后两道关卡 ───
// 1) keyShield：真实密钥/令牌打码（exact 配置密钥 + sk-/ghp_/Bearer 等通用形态兜底）
// 2) injectionScan：网页/文件里藏的「忽略之前的指令」等注入话术 → 打标提醒模型 + 记录
try {
  const __sec = SHIELD ? securityConfig() : null;
  if (SHIELD && __sec) {
    if (__sec.keyShield) {
      if (typeof r.output === "string" && r.output) {
        const m = SHIELD.maskSecrets(r.output, __sec.secrets);
        if (m.masked > 0) {
          r.output = m.text;
          try {
            SHIELD.appendSecurityEvent(path.join(DATA_DIR, SHIELD.SEC_FILE), {
              type: "key_masked", tool: String(name),
              detail: `输出包含 ${m.masked} 处密钥/令牌，已打码后返回给模型`, action: "masked",
            });
          } catch {}
        }
      }
      if (typeof r.error === "string" && r.error) {
        r.error = SHIELD.maskSecrets(r.error, __sec.secrets).text;
      }
    }
    if (__sec.injectionScan && typeof r.output === "string" && r.output) {
      const scan = SHIELD.scanInjection(r.output);
      if (scan.flagged) {
        r.output = r.output + SHIELD.injectionBanner(scan);
        try {
          SHIELD.appendSecurityEvent(path.join(DATA_DIR, SHIELD.SEC_FILE), {
            type: "injection_flagged", tool: String(name),
            detail: `${scan.hits.join("、")}：${scan.sample}`, action: "flagged",
          });
        } catch {}
      }
    }
  }
} catch { /* 安全层异常绝不阻断工具结果 */ }
console.log(`← ${name} ${r.success ? "OK" : "FAIL"}`);
  return r;
}

// ─── JT Core Ultra 工具实现（v15.1.0）：gemini-cli 语义包装巨天既有工具 ───
/** glob：按 glob 模式找文件（默认尊重 .gitignore，按修改时间倒序） */
async function ultra_glob(a) {
  const r = await search_files({ pattern: String(a.pattern || '**/*'), path: String(a.dir_path || a.path || ''), limit: Number(a.limit) || 200 });
  return r;
}
/** grep_search：正则内容搜索，支持 context / include / maxResults */
async function ultra_grep(a) {
  return await search_content({
    pattern: String(a.pattern || ''),
    path: String(a.dir_path || a.path || ''),
    include: a.include ? String(a.include) : undefined,
    context: Number(a.context) || 0,
    maxResults: Number(a.maxResults) || 100,
    namesOnly: !!a.names_only,
  });
}
/** read_many_files：批量读取，带 --- path --- 分隔 */
async function ultra_read_many(a) {
  const paths = Array.isArray(a.paths) ? a.paths : Array.isArray(a.include) ? a.include : [];
  const out = [];
  for (const p of paths.slice(0, 20)) {
    try {
      const r = await read_file({ path: String(p) });
      out.push(`--- ${p} ---\n${r.success ? String(r.output || '').slice(0, 8000) : String(r.error)}`);
    } catch (e) { out.push(`--- ${p} ---\n读取失败: ${e.message}`); }
  }
  out.push('--- End of content ---');
  return { success: true, output: out.join('\n\n') };
}
// v15.3.0：write_todos 不再单独写 ultra-todos.json（面板读不到、五态也没处显示）。
// 统一委托 todo_write：同一份 todos.json、三态映射、五态 description 兼容，面板实时可见。

var TOOLS = {
  read_file, write_file, append_file, edit_file, list_dir, search_files, search_content,
  get_file_info, move_file, delete_file,
  shell, shell_output, shell_kill, shell_list, system_info, process_list, port_check,
  code_analysis, npm_run, git_operation,
  web_fetch, http_request,
  web_search: SEARCH_MOD ? SEARCH_MOD.web_search : searchUnavailableFallback,
  json_process, text_tools, screenshot,
  url_tools, base64_tools, hash_tools,
  uuid_generate, timestamp_tools, random_tools, color_tools, image_generate,
  text_diff, todo_write, find_in_files, file_stats,
  clipboard_read, clipboard_write, open_path, archive,
  browser_open, browser_screenshot, browser_snapshot, browser_click, browser_type, browser_scroll, browser_release,
  list_skills, load_skill, install_skill, create_skill, create_extension,
  remember, recall, forget,
  save_knowledge: toolSaveKnowledge,
  consult_guidance: consultGuidance,
  schedule_task: scheduleTaskTool,
  // JT Core Ultra 原生工具（gemini-cli 语义）
  glob: ultra_glob, grep_search: ultra_grep,
  read_many_files: ultra_read_many, write_todos: todo_write
};

/* ─── v12 新工具实现 ─────────────────────────────────────────────
 * 保持与既有工具相同的返回形状 { success, output?, error? }。
 * 路径一律走 resolveWork + ok()（Windows 大小写、白名单边界都在里面）。
 */

async function text_diff(a) {
  const readSide = async (v, isPath) => {
    if (!isPath) return String(v ?? "");
    const p = resolveWork(String(v));
    if (!ok(p)) throw new Error("路径不允许");
    return await fsp.readFile(p, "utf-8");
  };
  try {
    const [oldText, newText] = await Promise.all([
      readSide(a.a, a.aIsPath), readSide(a.b, a.bIsPath),
    ]);
    const ctx = Math.max(0, Math.min(20, Number(a.context) || 3));
    // 简易 LCS diff：按行做最长公共子序列，输出统一格式。
    // 不引第三方 diff 库（体积与依赖风险都不值），这段只处理行级差异。
    const A = oldText.split("\n"), B = newText.split("\n");
    const n = A.length, m = B.length;
    // 内存保护：两边都上千行时退化成逐行对比，避免 O(n*m) 表爆掉
    if (n * m > 4_000_000) {
      const out = [];
      const max = Math.max(n, m);
      for (let i = 0; i < max; i++) {
        if (A[i] === B[i]) { if (A[i] !== undefined) out.push("  " + A[i]); }
        else {
          if (A[i] !== undefined) out.push("- " + A[i]);
          if (B[i] !== undefined) out.push("+ " + B[i]);
        }
      }
      return { success: true, output: out.join("\n").slice(0, MAX_OUT) };
    }
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const lines = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) { lines.push([" ", A[i]]); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { lines.push(["-", A[i]]); i++; }
      else { lines.push(["+" , B[j]]); j++; }
    }
    while (i < n) { lines.push(["-", A[i]]); i++; }
    while (j < m) { lines.push(["+" , B[j]]); j++; }
    // 折叠未变更的长段落
    const out = [];
    let sameRun = 0;
    for (let k = 0; k < lines.length; k++) {
      const [sign, text] = lines[k];
      if (sign === " ") {
        sameRun++;
        // 只保留变更点前后 ctx 行
        const nearChange = (() => {
          for (let d = 1; d <= ctx; d++) {
            if (lines[k - d] && lines[k - d][0] !== " ") return true;
            if (lines[k + d] && lines[k + d][0] !== " ") return true;
          }
          return false;
        })();
        if (nearChange) out.push("  " + text);
        else if (sameRun === ctx + 1) out.push("  …");
      } else {
        sameRun = 0;
        out.push(sign + " " + text);
      }
    }
    const changed = lines.filter((l) => l[0] !== " ").length;
    return { success: true, output: `差异 ${changed} 行\n\n` + (out.join("\n") || "（无差异）").slice(0, MAX_OUT) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

function todo_write(a) {
  const list = Array.isArray(a.todos) ? a.todos : [];
  // v15.3.0：兼容 Ultra/gemini 的五态 schema（description + cancelled/blocked），
  // 映射到面板三态：cancelled/blocked 都归 pending（不能丢任务）。
  const clean = list.slice(0, 100).map((t) => {
    const raw = t?.status || "pending";
    const status = ["in_progress", "completed"].includes(raw) ? raw : "pending";
    return {
      content: String(t?.content ?? t?.description ?? "").slice(0, 200),
      status,
    };
  }).filter((t) => t.content);
  // 之前写成 `const path = path.join(...)` —— const 遮蔽模块 path 且 TDZ，调用必崩。
  const filePath = path.join(DATA_DIR, "todos.json");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(clean, null, 1));
  } catch (e) {
    return { success: false, error: `保存待办失败：${e.message}` };
  }
  const done = clean.filter((t) => t.status === "completed").length;
  return { success: true, output: `已保存 ${clean.length} 条待办（完成 ${done} 条 / 进行中 ${clean.filter((t) => t.status === "in_progress").length} 条）` };
}

async function find_in_files(a) {
  const dir = resolveWork(a.path);
  if (!ok(dir)) return { success: false, error: "路径不允许" };
  const limit = Math.max(1, Math.min(500, Number(a.maxResults) || 50));
  if (IS_WIN) {
    const cmd = "$ErrorActionPreference='SilentlyContinue'; "
      + "Get-ChildItem -Path $env:JT_DIR -Recurse -File"
      + (a.include ? " -Filter $env:JT_INCLUDE" : "")
      + " | Select-String -Pattern $env:JT_RE | Select-Object -First $env:JT_LIMIT | ForEach-Object { \"$($_.Path):$($_.LineNumber): $($_.Line.Trim())\" }";
    try {
      const r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd], {
        timeout: 20e3, maxBuffer: MAX_OUT,
        env: { ...shellEnv(), JT_DIR: dir, JT_RE: String(a.pattern || ""), JT_INCLUDE: String(a.include || ""), JT_LIMIT: String(limit) },
      });
      return { success: true, output: r.stdout.trim() || "(无匹配)" };
    } catch (e) {
      return { success: false, error: e.message };
    }
  }
  const args = ["-rn", "--max-count=1", a.pattern, dir];
  if (a.include) args.push(`--include=${a.include}`);
  // v13.11：与 search_content 同款排除，避免搜进 node_modules 几万文件
  if (!a.includeVendor) for (const v of VENDOR_DIRS) args.push("--exclude-dir=" + v);
  try {
    const r = await execAsync("grep", args, { timeout: 20e3, maxBuffer: MAX_OUT, env: shellEnv() });
    const lines = String(r.stdout || "").split("\n").filter(Boolean).slice(0, limit);
    return { success: true, output: lines.join("\n") || "(无匹配)" };
  } catch (e) {
    if (e.code === 1) return { success: true, output: "(无匹配)" };
    if (e.stdout) {
      const lines = String(e.stdout).split("\n").filter(Boolean).slice(0, limit);
      return { success: true, output: lines.join("\n") + "\n（命中过多，输出已截断；请缩小 path 或提高 pattern 精度）" };
    }
    return { success: false, error: e.stderr || e.message };
  }
}

async function file_stats(a) {
  const target = resolveWork(a.path);
  if (!ok(target)) return { success: false, error: "路径不允许" };
  const byExt = {};
  let files = 0, dirs = 0, bytes = 0;
  const walk = async (p, depth) => {
    if (depth > 12 || files > 200000) return;
    let entries;
    try { entries = await fsp.readdir(p, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      // 跳过依赖与版本库：统计项目体量时它们只会误导
      if (e.name === "node_modules" || e.name === ".git" || e.name === "dist") continue;
      const full = path.join(p, e.name);
      if (e.isDirectory()) { dirs++; await walk(full, depth + 1); }
      else if (e.isFile()) {
        try {
          const st = await fsp.stat(full);
          files++; bytes += st.size;
          const ext = path.extname(e.name).toLowerCase() || "(无扩展名)";
          byExt[ext] = (byExt[ext] || 0) + 1;
        } catch { /* 跳过读不了的文件 */ }
      }
    }
  };
  try {
    const st = await fsp.stat(target);
    if (st.isFile()) {
      return { success: true, output: JSON.stringify({ type: "file", bytes: st.size, human: (st.size / 1024).toFixed(1) + " KB" }, null, 2) };
    }
    await walk(target, 0);
    const top = Object.entries(byExt).sort((x, y) => y[1] - x[1]).slice(0, 15);
    return { success: true, output: JSON.stringify({
      root: target, files, dirs, totalBytes: bytes,
      human: (bytes / 1024 / 1024).toFixed(2) + " MB",
      byExtension: Object.fromEntries(top),
    }, null, 2) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

async function clipboard_read() {
  try {
    if (IS_ANDROID) {
      // 安卓没有命令行剪贴板接口（剪贴板由前台应用持有，且需要 Java 层访问）
      return { success: false, error: "安卓端不支持剪贴板读取（系统限制，剪贴板由前台应用持有）。可以直接把内容粘贴到输入框。" };
    }
    if (IS_WIN) {
      const r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-Clipboard -Raw"], { timeout: 5000, maxBuffer: 1024 * 512, encoding: "utf8", env: shellEnv() });
      return { success: true, output: String(r.stdout || "").slice(0, MAX_OUT) || "(剪贴板为空)" };
    }
    const r = await execAsync("pbpaste", [], { timeout: 5000, maxBuffer: 1024 * 512 });
    return { success: true, output: String(r.stdout || "").slice(0, MAX_OUT) || "(剪贴板为空)" };
  } catch (e) {
    return { success: false, error: `读取剪贴板失败：${e.message}` };
  }
}

async function clipboard_write(a) {
  const text = String(a.text ?? "");
  try {
    if (IS_WIN) {
      // 走 stdin 传文本，避免把任意内容拼进 PowerShell 命令（引号/反引号会被执行）
      await new Promise((resolve, reject) => {
        const cp2 = require("child_process").spawn("powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "$input | Set-Clipboard"],
          { env: shellEnv(), stdio: ["pipe", "ignore", "pipe"] });
        cp2.on("error", reject);
        cp2.on("close", (code) => (code === 0 ? resolve(null) : reject(new Error("Set-Clipboard 失败"))));
        cp2.stdin.write(text);
        cp2.stdin.end();
      });
      return { success: true, output: `已写入剪贴板（${text.length} 字符）` };
    }
    await new Promise((resolve, reject) => {
      const cp2 = require("child_process").spawn("pbcopy", [], { stdio: ["pipe", "ignore", "ignore"] });
      cp2.on("error", reject);
      cp2.on("close", (code) => (code === 0 ? resolve(null) : reject(new Error("pbcopy 失败"))));
      cp2.stdin.write(text);
      cp2.stdin.end();
    });
    return { success: true, output: `已写入剪贴板（${text.length} 字符）` };
  } catch (e) {
    return { success: false, error: `写入剪贴板失败：${e.message}` };
  }
}

async function open_path(a) {
  // URL 支持（v14.13）：open_path("https://…") 用系统默认浏览器打开（jtcode/TUI 的「帮我打开浏览器」）
  const raw = String(a.path || "").trim();
  if (/^https?:\/\//i.test(raw)) {
    try {
      // v18.9.15：spawn 的 ENOENT（如 Linux 无 xdg-open）走异步 error 事件，
      // try/catch 抓不到——无监听即未捕获异常，打挂整个 serve 进程
      // （v18.9.9 三路 P0 同款教训，open_path 这 5 处是漏网）。
      if (IS_WIN) {
        const cp2 = require("child_process");
        cp2.spawn("cmd.exe", ["/c", "start", "", raw], { detached: true, stdio: "ignore", env: shellEnv() }).on("error", () => {}).unref();
      } else if (process.platform === "darwin") {
        const cp2 = require("child_process");
        cp2.spawn("open", [raw], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
      } else {
        const cp2 = require("child_process");
        cp2.spawn("xdg-open", [raw], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
      }
      return { success: true, output: `已在系统默认浏览器打开：${raw}` };
    } catch (e) { return { success: false, error: e.message }; }
  }
  const p = resolveWork(a.path);
  if (!ok(p)) return { success: false, error: "路径不允许" };
  try {
    await fsp.access(p);
  } catch {
    return { success: false, error: `路径不存在：${p}` };
  }
  try {
    if (IS_WIN) {
      const cp2 = require("child_process");
      // start 是 cmd 内建命令，必须经 cmd /c；空标题位避免路径被当成窗口标题
      cp2.spawn("cmd.exe", ["/c", "start", "", p], { detached: true, stdio: "ignore", env: shellEnv() }).on("error", () => {}).unref();
    } else {
      const cp2 = require("child_process");
      cp2.spawn("open", [p], { detached: true, stdio: "ignore" }).on("error", () => {}).unref();
    }
    return { success: true, output: `已用系统默认程序打开：${p}` };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

/* ─── v19.0 Browser Use：AI 实时操控侧栏网页 ──────────────────────
 * serve.cjs 由 electron/main.cjs 在主进程内 require，故这里可直接 require("electron")
 * 拿 webContents.fromId() 对侧栏 webview 的 guest 发真实键鼠事件。
 * 渲染层通过 preload 的 registerBrowserGuest(id) 把 guest id 注册到 globalThis。
 * 统一返回 { success, output, image? }；image 为 dataUrl 时内核转多模态让 AI 看到页面。 */
/* eslint-disable @typescript-eslint/no-explicit-any -- serve.ts 为反推 bundle，
   本段 electron webContents/CDP 对象无稳定类型，沿用 CJS any 风格（文件其余部分同） */

// 取当前侧栏浏览器的 guest webContents；失败原因面向模型可直接读
function __browserGuest(): any {
  try {
    const reg = (globalThis as any).__aiBrowserGuest
    if (!reg) return { error: "侧栏浏览器尚未打开。请先让用户打开侧栏「更多 → 浏览器」面板，或我帮你用 browser_open 打开。" }
    const { webContents } = require("electron")
    const wc = webContents.fromId(reg.id)
    if (!wc || wc.isDestroyed()) return { error: "侧栏浏览器已关闭，请重新打开。" }
    return { wc }
  } catch (e: any) { return { error: "无法访问浏览器：" + e.message } }
}

// 主进程 → 渲染：推 AI 光标坐标 / 操控状态（App 窗口的 webContents）
function __browserPush(channel: string, payload: any) {
  try {
    const { BrowserWindow } = require("electron")
    for (const w of BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send(channel, payload) } catch {}
    }
  } catch {}
}

const sleepMs = (ms: number) => new Promise(r => setTimeout(r, ms))

async function browser_open(a: any) {
  let raw = String(a.url || "").trim()
  if (!raw) return { success: false, error: "缺少 url 参数" }
  // 协议白名单：仅 http/https（防 javascript:/data:/file: 注入）；不套 SSRF 环回规则（本地开发页需可打开）
  if (!/^https?:\/\/[^\s]+$/i.test(raw)) return { success: false, error: "仅支持 http/https 网址：" + raw }
  try { new URL(raw) } catch { return { success: false, error: "网址格式不对：" + raw } }
  __browserPush("browser-control", { busy: true })
  __browserPush("browser-navigate", raw)
  // 等侧栏浏览器面板挂载并注册 guest（最多 3s），避免紧接着的 snapshot 抢跑
  for (let i = 0; i < 30; i++) {
    if ((globalThis as any).__aiBrowserGuest) break
    await sleepMs(100)
  }
  await sleepMs(250)
  const g: any = __browserGuest()
  const ready = g.wc ? "已就绪，可继续用 browser_snapshot / browser_screenshot 查看并操作。" : "页面正在加载，稍等用 browser_snapshot 查看。"
  return { success: true, output: `已在侧栏浏览器打开：${raw}\n${ready}` }
}

async function browser_screenshot(_a: any) {
  const g: any = __browserGuest()
  if (g.error) return { success: false, error: g.error }
  try {
    const img = await g.wc.capturePage({ scaleFactor: 1 })
    // guest 在 DPR>1 的屏上 capturePage 返回的是设备像素（实测 339px 宽 → 892px），
    // 缩回 CSS 像素，让图片尺寸与 browser_snapshot / browser_click 的坐标一致。
    const raw = img.getSize()
    const cssW = await g.wc.executeJavaScript("innerWidth").catch(() => 0)
    let out = img
    if (cssW && raw.width > cssW * 1.2) {
      const scale = cssW / raw.width
      out = img.resize({ width: Math.round(cssW), height: Math.round(raw.height * scale) })
    }
    const dataUrl = "data:image/png;base64," + out.toPNG().toString("base64")
    const size = out.getSize()
    return { success: true, output: `侧栏网页截图（${size.width}x${size.height}，坐标以 CSS 像素计、左上角为原点）。`, image: dataUrl }
  } catch (e: any) { return { success: false, error: "截图失败：" + e.message } }
}

async function browser_snapshot(_a: any) {
  const g: any = __browserGuest()
  if (g.error) return { success: false, error: g.error }
  const code = `(() => {
    const out = [];
    const sels = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]';
    let i = 0;
    for (const el of document.querySelectorAll(sels)) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0) continue;
      const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || (el.innerText || el.textContent || '').trim() || el.value || '').slice(0, 80);
      out.push({ i: i++, tag: el.tagName.toLowerCase(), text: label, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) });
      if (i >= 80) break;
    }
    return { title: document.title, url: location.href, scrollY: Math.round(scrollY), docH: Math.round(document.documentElement.scrollHeight), items: out };
  })()`
  try {
    const r = await g.wc.executeJavaScript(code)
    const lines = (r.items || []).map((it: any) => `[${it.i}] ${it.tag} "${it.text}" @ (${it.x},${it.y}) ${it.w}x${it.h}`)
    return { success: true, output: `页面「${r.title}」(${r.url}) 滚动 ${r.scrollY}/${r.docH}\n可交互元素 ${lines.length} 个：\n${lines.join("\n")}\n用 browser_click 传 index 点击，或传 x/y 点任意坐标。` }
  } catch (e: any) { return { success: false, error: "读取页面失败：" + e.message } }
}

// guest 的 CDP 会话（persist attached）：sendInputEvent 的坐标在 DPR>1 时会被
// 缩放（实测 164,475 → 124,361 点错元素），而 CDP Input.dispatchMouseEvent 用 CSS
// 像素，与 browser_snapshot 的坐标、capturePage 的画面一致。优先走 CDP。
function __cdp(wc: any): any {
  try {
    const dbg = wc.debugger
    if (!dbg) return null
    if (!dbg.isAttached()) dbg.attach("1.3")
    return dbg
  } catch { return null }
}

// 真实鼠标：先移动光标（用户可见滑动），再按下抬起
async function __mouseClick(g: any, x: number, y: number) {
  const dbg = __cdp(g.wc)
  if (dbg) {
    dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y })
    __browserPush("ai-cursor", { x, y, action: "move" })
    await sleepMs(140)
    dbg.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
    __browserPush("ai-cursor", { x, y, action: "down" })
    await sleepMs(70)
    dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
    __browserPush("ai-cursor", { x, y, action: "up" })
    await sleepMs(90)
    return
  }
  // 回退：老版本无 debugger 时用 sendInputEvent（DPR=1 下准确）
  try { g.wc.focus() } catch {}
  g.wc.sendInputEvent({ type: "mouseMove", x, y, modifiers: 0 })
  __browserPush("ai-cursor", { x, y, action: "move" })
  await sleepMs(140)
  g.wc.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1, modifiers: 0 })
  __browserPush("ai-cursor", { x, y, action: "down" })
  await sleepMs(70)
  g.wc.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1, modifiers: 0 })
  __browserPush("ai-cursor", { x, y, action: "up" })
  await sleepMs(90)
}

async function browser_click(a: any) {
  const g: any = __browserGuest()
  if (g.error) return { success: false, error: g.error }
  let x = Number(a.x), y = Number(a.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    // 按 snapshot 的 index 点击：重新取一次坐标（页面可能已变化）
    try {
      const code = `(() => {
        const sels = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]';
        const els = Array.from(document.querySelectorAll(sels)).filter(el => { const r = el.getBoundingClientRect(); return r.width && r.height && r.bottom >= 0 && r.top <= innerHeight && r.right >= 0 && r.left <= innerWidth; });
        const el = els[${Number(a.index) || 0}]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width/2), y: Math.round(r.top + r.height/2), tag: el.tagName, text: (el.innerText||el.textContent||'').trim().slice(0,40) };
      })()`
      const hit = await g.wc.executeJavaScript(code)
      if (!hit) return { success: false, error: `索引 ${a.index} 对应的元素已不在当前视口，先 browser_snapshot 重新看` }
      x = hit.x; y = hit.y
      try { await __mouseClick(g, x, y) } catch { await g.wc.executeJavaScript(`document.elementFromPoint(${x},${y})?.click()`) }
      return { success: true, output: `已点击 [${a.index}] ${hit.tag}「${hit.text}」@ (${x},${y})` }
    } catch (e: any) { return { success: false, error: "点击失败：" + e.message } }
  }
  try { await __mouseClick(g, x, y) } catch { await g.wc.executeJavaScript(`document.elementFromPoint(${x},${y})?.click()`) }
  return { success: true, output: `已点击坐标 (${x},${y})` }
}

async function browser_type(a: any) {
  const g: any = __browserGuest()
  if (g.error) return { success: false, error: g.error }
  const text = String(a.text ?? "")
  if (!text) return { success: false, error: "缺少 text 参数" }
  try {
    // 有 index 则先聚焦那个输入框（坐标来自 snapshot）
    if (a.index !== undefined) {
      const code = `(() => { const sels='a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]'; const els=Array.from(document.querySelectorAll(sels)).filter(el=>{const r=el.getBoundingClientRect();return r.width&&r.height&&r.bottom>=0&&r.top<=innerHeight;}); const el=els[${Number(a.index)}]; if(!el)return false; el.focus(); if(el.select)el.select(); return true; })()`
      await g.wc.executeJavaScript(code)
    }
    await g.wc.insertText(text)
    __browserPush("ai-cursor", { action: "type" })
    return { success: true, output: `已输入：${text.slice(0, 80)}${text.length > 80 ? "…" : ""}` }
  } catch (e: any) { return { success: false, error: "输入失败：" + e.message } }
}

async function browser_scroll(a: any) {
  const g: any = __browserGuest()
  if (g.error) return { success: false, error: g.error }
  const x = Number.isFinite(Number(a.x)) ? Number(a.x) : 400
  const y = Number.isFinite(Number(a.y)) ? Number(a.y) : 300
  const deltaY = Number(a.deltaY) || 0
  if (!deltaY) return { success: false, error: "缺少 deltaY（正数向下、负数向上）" }
  try {
    const dbg = __cdp(g.wc)
    if (dbg) dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY })
    else { try { g.wc.focus() } catch {}; g.wc.sendInputEvent({ type: "mouseWheel", x, y, deltaX: 0, deltaY: -deltaY, modifiers: 0 }) }
    __browserPush("ai-cursor", { x, y, action: "scroll" })
    await sleepMs(120)
    return { success: true, output: `已滚动 ${deltaY > 0 ? "向下" : "向上"} ${Math.abs(deltaY)} 像素` }
  } catch (e: any) { return { success: false, error: "滚动失败：" + e.message } }
}

async function browser_release(_a: any) {
  __browserPush("browser-control", { busy: false })
  __browserPush("ai-cursor", { action: "hide" })
  return { success: true, output: "已把网页交还给你，可以继续自行操作。" }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

async function archive(a) {
  const src = resolveWork(a.source);
  const dest = resolveWork(a.dest);
  if (!ok(src) || !ok(dest)) return { success: false, error: "路径不允许" };
  if (a.action === "zip") {
    try {
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      if (IS_WIN) {
        await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          "Compress-Archive -Path $env:JT_SRC -DestinationPath $env:JT_DEST -Force"],
          { timeout: 120e3, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_SRC: src, JT_DEST: dest } });
      } else {
        // ditto 在 macOS 上保留资源分支与权限；zip 命令在部分文件名上会丢中文
        await execAsync("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", src, dest], { timeout: 120e3, maxBuffer: MAX_OUT });
      }
      const st = await fsp.stat(dest);
      return { success: true, output: `已打包：${dest}（${(st.size / 1024 / 1024).toFixed(2)} MB）` };
    } catch (e) {
      return { success: false, error: `打包失败：${e.message}` };
    }
  }
  if (a.action === "unzip") {
    try {
      await fsp.mkdir(dest, { recursive: true });
      if (IS_WIN) {
        await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          "Expand-Archive -Path $env:JT_SRC -DestinationPath $env:JT_DEST -Force"],
          { timeout: 120e3, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_SRC: src, JT_DEST: dest } });
      } else {
        await execAsync("ditto", ["-x", "-k", src, dest], { timeout: 120e3, maxBuffer: MAX_OUT });
      }
      return { success: true, output: `已解压到：${dest}` };
    } catch (e) {
      return { success: false, error: `解压失败：${e.message}` };
    }
  }
  return { success: false, error: "action 只能是 zip 或 unzip" };
}

// ─── 静态资源：磁盘 LRU 缓存 + gzip 压缩 + HTTP 缓存协商 ───
// 首屏 JS 总计约 800KB；手机远程经 LAN 访问时压缩能从 ~2.1MB 降到 ~500KB。
// 磁盘缓存避免每次请求都 readfs，冷启动后首次请求也不阻塞。
var STATIC_CACHE_MAX = 64;
var staticCache = new Map();
var GZIP_MIME = /^application\/(javascript|x-json|json)|text\/|image\/svg/;
var gzipBuf = new Map();

async function serveStatic(req, res) {
  let urlPath = req.url === "/" ? "index.html" : (req.url?.split("?")[0]?.replace(/^\//, "") || "index.html");
  let p = path.join(DIST, urlPath);
  // 静态文件只允许位于 DIST 目录内（打包后 app 在 /Applications 下，不能用用户目录白名单 ok() 判断）
  const resolvedStatic = path.resolve(p);
  if (!resolvedStatic.startsWith(path.resolve(DIST))) return json(res, { error: "Forbidden" }, 403);
  try {
    // 用 fs 同步 API 判定存在性/目录：路径回退必须同步完成，避免 async stat 竞态
    if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) p = path.join(DIST, "index.html");

    // LRU 读盘缓存（键为绝对路径，值含 stat 结果用于 If-Modified-Since 协商）。
    // v18.9.10：缓存命中必须与磁盘 mtime/size 复核——此前只在 miss 时读盘，
    // 前端重新 build 后 serve 仍吐旧 index.html，其引用的旧 hash 资产已被
    // vite clean 掉 → 404 白屏（「旧 serve 缓存 index.html」老坑的根因）。
    const st = fs.statSync(p);
    let ent = staticCache.get(p);
    if (ent && (ent.mtime !== st.mtimeMs || ent.size !== st.size)) {
      staticCache.delete(p);
      gzipBuf.delete(p);
      ent = undefined;
    }
    if (!ent) {
      const data = await fsp.readFile(p);
      ent = { data, mtime: st.mtimeMs, size: data.length };
      staticCache.set(p, ent);
      while (staticCache.size > STATIC_CACHE_MAX) {
        const k = staticCache.keys().next().value;
        staticCache.delete(k);
        gzipBuf.delete(k);
      }
    }

    // If-Modified-Since 协商：命中则 304，省掉整个响应体（对长缓存资源效果最明显）
    const ims = req.headers["if-modified-since"];
    if (ims) {
      try {
        const t = Date.parse(ims);
        // Last-Modified 是秒级；mtime 若带毫秒部分会被误判为"比 IMS 新"，
        // 因此先向下取整到秒再比较，与 HTTP 语义一致。
        if (!isNaN(t) && Math.floor(ent.mtime / 1000) * 1000 <= t) { res.writeHead(304); res.end(); return; }
      } catch {}
    }

    const isHtml = p.endsWith(".html");
    const mime = MIME[path.extname(p)] || "application/octet-stream";
    // 安全响应头（v12.2）：此前完全没有，应用可被任意网页 iframe 嵌入，
    // 也能被当成同源页面加载第三方脚本。
    // frame-ancestors 'none' 是这里最关键的一条——它让"嵌到别人页面里
    // 点按钮"这类点击劫持在浏览器层直接失效。
    // 注：应用自身不加载任何外部脚本（前端产物全在 dist/ 内），
    // 所以 CSP 可以收得比较紧；若将来引入 CDN 需同步放开对应源。
    const secHeaders = {
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; "
        + "script-src 'self' 'unsafe-inline' 'unsafe-eval'; "   // CodeMirror/Vite 产物需要 eval
        + "style-src 'self' 'unsafe-inline'; "
        + "img-src 'self' data: blob: https://avatars.githubusercontent.com; "   // v19.3.1：jtagent one 账号头像
        + "font-src 'self' data:; "
        + "connect-src 'self'; "
        + "media-src 'self' blob:; "
        + "frame-ancestors 'none'; "
        + "base-uri 'none'; "
        + "form-action 'self'",
    };
    const head = {
      ...secHeaders,
      "Content-Type": mime,
      "Cache-Control": isHtml ? "no-cache, no-store, must-revalidate" : "public, max-age=31536000, immutable",
      "Content-Length": ent.size,
      "Last-Modified": new Date(ent.mtime).toUTCString(),
    };

    // gzip：仅对文本类且体积足够（>1KB）的资源启用，小文件压缩反而更慢
    const acceptGz = /gzip/i.test(String(req.headers["accept-encoding"] || ""));
    if (acceptGz && !isHtml && ent.size > 1024 && GZIP_MIME.test(mime)) {
      let gz = gzipBuf.get(p);
      if (!gz) {
        gz = await promisifyGzip(ent.data);
        if (gz && gz.length < ent.size) gzipBuf.set(p, gz);
      }
      if (gz && gz.length < ent.size) {
        res.writeHead(200, {
          ...secHeaders,
          "Content-Type": mime,
          "Content-Encoding": "gzip",
          "Vary": "Accept-Encoding",
          "Cache-Control": head["Cache-Control"],
          "Content-Length": gz.length,
          "Last-Modified": head["Last-Modified"],
        });
        res.end(gz);
        return;
      }
    }
    res.writeHead(200, head);
    res.end(ent.data);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}
// gzip 压缩（node zlib）；压缩结果由调用方缓存
function promisifyGzip(buf) {
  return new Promise((resolve) => {
    try {
      import("zlib").then((z) => {
        z.gzip(buf, { level: 6 }, (err, out) => resolve(err || !out ? null : out));
      }).catch(() => resolve(null));
    } catch { resolve(null); }
  });
}
// ─── 前端错误收集（供诊断页展示）───
// 渲染层崩溃原先只写 console，用户看不到、报障时也拿不到线索。
// 这里保留最近 50 条（内存，重启即清），诊断页一并返回。
var CLIENT_ERRORS = [];
// 最近一次上游接力记录（v15.2）：主模型失败降级到免费线路时，界面据此提示用户
var lastRelayUsed = "";

// ─── 开放本地 API：把本机当成一个 OpenAI 兼容服务，供其它工具调用 ───
// 安全取向见 shared/localApi（有测试）：默认关闭；只认显式生成的 Key；
// 本机 Key 与局域网 Key 互不通用；局域网范围未开时外部请求一律拒绝。
var LOCAL_API_MOD = (() => { try { return require("./src/shared/localApi.cjs"); } catch (e) { console.error("localApi.cjs load failed:", e.message); return null; } })();
var LOCAL_ACTIVITY = (() => { try { return require("./src/shared/localActivity.cjs"); } catch (e) { console.error("localActivity.cjs load failed:", e.message); return null; } })();
// ─── 多设备互联（v18.8）：mDNS 广播 + 配对码 + cloudflared 隧道 ───
// 同 FAILURE_RECOVERY/MISSION_TRACKER 的 .cjs 旁加载模式：
// 构建链见 npm run build:server（src/server/devicesHub.ts → devicesHub.cjs），
// 运行时 require 失败只降级（设备端点回 500），绝不影响主服务。
var DEVICES_HUB = (() => { try { return require("./src/server/devicesHub.cjs"); } catch (e) { console.error("devicesHub.cjs load failed:", e.message); return null; } })();
var localApiServer = null;
var localApiConfig = { enabled: false, port: 18080, scope: "local", key: "", lanKey: "" };
// ─── 本地 API 实时活动（v14.11.2）───
// 内存是唯一实时数据源，落盘供设置页轮询读取（最近 30 条）。
var __laList = [];
var __laFlushT = null;
function laSave() {
  if (!LOCAL_ACTIVITY) return;
  try {
    const f = path.join(DATA_DIR, LOCAL_ACTIVITY.LA_FILE || "local-api-activity.json");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(__laList, null, 2), "utf-8");
  } catch { /* 落盘失败只丢历史，不影响实时内存 */ }
}
function laPush(entry) {
  if (!LOCAL_ACTIVITY) return null;
  __laList = LOCAL_ACTIVITY.appendActivity(__laList, entry);
  if (__laFlushT) clearTimeout(__laFlushT);
  __laFlushT = setTimeout(laSave, 400); // 防抖落盘（流式 done 频繁时只落一次）
  return __laList[0] || null;
}
function laLoad() {
  if (!LOCAL_ACTIVITY) return;
  try {
    const f = path.join(DATA_DIR, LOCAL_ACTIVITY.LA_FILE || "local-api-activity.json");
    if (fs.existsSync(f)) __laList = LOCAL_ACTIVITY.sanitizeActivity(JSON.parse(fs.readFileSync(f, "utf-8")));
  } catch { __laList = []; }
}
laLoad();

function localApiFromLoopback(req) {
  const ra = String(req.socket?.remoteAddress || "");
  return ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
}

// 读取配置：存在 SQLite 的 settings 表，与其它设置同源
function loadLocalApiConfig() {
  try {
    if (!hasDb) return;
    const rows = db.getAllSettings();
    const get = (k) => { const r = rows.find((x) => x.key === k); return r ? String(r.value) : ""; };
    // v12.4：本地 API 默认开启。
    // 之前默认关闭 + 必须手动生成 Key 才真正监听，结果是"看起来有这功能，
    // 实际从未启动过"（用户反馈：api 访问压根没有启动）。改成：
    //   · 首次启动（设置里从未写过 local_api_enabled）→ 默认开启
    //   · Key 不存在 → 自动生成本机 Key 并落库（局域网 Key 仍需手动，默认不对外）
    const rawEnabled = get("local_api_enabled");
    // 一次性迁移：v12.4 之前本地 API 因 want=enabled&&key 的门闩从未真正
    // 监听过，那个年代落库的 "0" 不是用户的明确选择（功能坏了关它没有意义）。
    // 用 local_api_migrated 标记保证只迁一次——之后用户手动关就尊重。
    let enabled = rawEnabled === "1";
    if (!get("local_api_migrated")) {
      enabled = true;
      try {
        db.setSetting("local_api_enabled", "1");
        db.setSetting("local_api_migrated", "1");
      } catch {}
    }
    let key = get("local_api_key");
    if (!key) {
      key = "ly-" + crypto.randomBytes(32).toString("hex");
      try { db.setSetting("local_api_key", key); } catch {}
    }
    localApiConfig = {
      enabled,
      port: Number(get("local_api_port")) || 18080,
      scope: get("local_api_scope") === "lan" ? "lan" : "local",
      key,
      lanKey: get("local_api_lankey"),
    };
  } catch (e) { console.error("读取本地 API 配置失败:", e.message); }
}

/** 把请求转发到本机的 llm-proxy，实现 OpenAI 兼容端点 */
async function localApiHandler(req, res) {
  const cfg = localApiConfig;
  const fromLoop = localApiFromLoopback(req);
  const auth = LOCAL_API_MOD
    ? LOCAL_API_MOD.authorizeLocalApi(req.headers["authorization"], fromLoop, cfg)
    : { ok: false, status: 403, error: "模块未加载" };
  const jsonOut = (obj, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
  if (!auth.ok) {
    // 按 OpenAI 的错误形状返回，便于客户端识别
    return jsonOut({ error: { message: auth.error, type: "invalid_request_error", code: auth.status === 401 ? "invalid_api_key" : "forbidden" } }, auth.status || 401);
  }

  const url = new URL(req.url || "/", "http://localhost");
  // 只暴露三个标准端点：模型清单 / 对话 / 补全（后者走同一处理器）
  if (req.method === "GET" && /^\/v1\/models\/?$/.test(url.pathname)) {
    const base = (db.getSetting ? db.getSetting("apiBaseUrl") : "") || "";
    const model = (db.getSetting ? db.getSetting("model") : "") || "";
    // 模型清单取自当前配置的上游，拉不到就至少回当前模型，别回空
    let ids = model ? [String(model)] : [];
    try {
      if (base) {
        const r = await fetch(`${String(base).replace(/\/+$/, "")}/models`, { signal: AbortSignal.timeout(8000) });
        if (r.ok) {
          const j = await r.json();
          const arr = Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : [];
          const got = arr.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean);
          if (got.length) ids = got;
        }
      }
    } catch { /* 拉不到就用兜底 */ }
    return jsonOut({ object: "list", data: ids.map((id) => ({ id, object: "model", owned_by: "jutian-agent" })) });
  }

  if (req.method === "POST" && (/^\/v1\/chat\/completions\/?$/.test(url.pathname) || /^\/v1\/completions\/?$/.test(url.pathname))) {
    // 读原始 body，原样转给内部 llm-proxy
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* 交给下游报错 */ }
    if (!parsed || typeof parsed !== "object") {
      return jsonOut({ error: { message: "请求体不是合法 JSON", type: "invalid_request_error" } }, 400);
    }
    // 客户端没指定模型时用应用当前模型
    if (!parsed.model) {
      try { parsed.model = (db.getSetting ? db.getSetting("model") : "") || ""; } catch {}
    }
    // 实时活动：记录「谁在用 + 问了什么」（v14.11.2）
    const __laT0 = Date.now();
    laPush({
      source: LOCAL_ACTIVITY ? LOCAL_ACTIVITY.normalizeSource(req.headers["user-agent"], fromLoop) : "本机",
      origin: fromLoop ? "local" : "lan",
      path: url.pathname,
      model: parsed.model || "",
      preview: LOCAL_ACTIVITY ? LOCAL_ACTIVITY.previewOf(parsed.messages?.at(-1)?.content) : "",
      status: "started",
    });
    const __laId = __laList[0]?.id || "";
    try {
      const upstream = await fetch(`http://127.0.0.1:${PORT}/api/llm-proxy`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Target-Base": String((db.getSetting ? db.getSetting("apiBaseUrl") : "") || ""),
          // v12.4.1：内部转发必须显式带令牌。Electron 主进程的 fetch 走
          // Chromium 网络栈，会带浏览器指纹头（Sec-Fetch-*），按"浏览器"被
          // 自己的门卫拦成 403——设置里的本地 API /v1/chat/completions
          // 因此整条挂掉（用户实测）。同进程就有 APP_UI_TOKEN，直接带上，
          // 门卫的 hasHeader 通道确定性放行，不再依赖任何指纹推断。
          ...(APP_UI_TOKEN ? { "X-App-Token": APP_UI_TOKEN } : {}),
          // 故意不传 X-Api-Key：GET /api/settings 回显的是掩码(sk-H****)，
          // 拿它当钥匙会被上游 401。llm-proxy 在头缺失或为掩码时会自己
          // 从库里取真钥匙——密钥不出本机，这里交给它处理。
        },
        body: JSON.stringify(parsed),
      });
      // 原样透传（含 SSE 流），客户端拿到的语义与直连上游一致
      // 上游非 2xx：记为失败（客户端能看到真实状态码）
      if (upstream.status < 200 || upstream.status >= 300) {
        const errText = await upstream.text().catch(() => "");
        laPush({ id: __laId, status: "error", error: ("HTTP " + upstream.status + " " + errText).slice(0, 120), totalMs: Date.now() - __laT0 });
        res.writeHead(upstream.status, {
          "Content-Type": "application/json",
          "Cache-Control": "no-cache",
        });
        return res.end(errText || JSON.stringify({ error: { message: "上游返回 HTTP " + upstream.status } }));
      }
      res.writeHead(upstream.status, {
        "Content-Type": upstream.headers.get("content-type") || "application/json",
        "Cache-Control": "no-cache",
      });
      let __laFirst = true;
      if (upstream.body) {
        const reader = upstream.body.getReader();
        for (;;) {
          // v18.9.15 P0：本地 API 客户端断开即取消内部转发——cancel 会关掉
          // 回环连接，llm-proxy 侧的 res.close/clientCtl 随之 abort 上游（链式止损）
          if (res.destroyed) { try { await reader.cancel(); } catch { /* 已结束 */ } break; }
          const { done, value } = await reader.read();
          if (done) break;
          if (__laFirst && value && value.length) {
            __laFirst = false;
            laPush({ id: __laId, status: "started", ttft: Date.now() - __laT0 });
          }
          res.write(Buffer.from(value));
        }
      }
      laPush({ id: __laId, status: "done", totalMs: Date.now() - __laT0 });
      res.end();
    } catch (e) {
      laPush({ id: __laId, status: "error", error: String(e?.message || e).slice(0, 120), totalMs: Date.now() - __laT0 });
      return jsonOut({ error: { message: String(e?.message || e), type: "upstream_error" } }, 502);
    }
    return;
  }

  return jsonOut({ error: { message: `未知端点 ${url.pathname}（支持 GET /v1/models、POST /v1/chat/completions）`, type: "invalid_request_error" } }, 404);
}

/** 按配置启停本地 API 监听。配置变化时由设置保存接口调用。 */
function syncLocalApi() {
  loadLocalApiConfig();
  const want = localApiConfig.enabled && !!localApiConfig.key;
  if (want && !localApiServer) {
    const bind = LOCAL_API_MOD ? LOCAL_API_MOD.bindAddress(localApiConfig.scope) : "127.0.0.1";
    // 端口可能被别的程序占用（实测 8326 常被 DeepSeek Harness 占着）。
    // 按备选列表依次试，全都失败才放弃——比让用户自己去猜端口友好得多。
    const fallbacks = LOCAL_API_MOD ? LOCAL_API_MOD.LOCAL_API_PORT_FALLBACKS : [localApiConfig.port];
    const candidates = [localApiConfig.port, ...fallbacks.filter((p) => p !== localApiConfig.port)];
    const tryListen = (idx) => {
      if (idx >= candidates.length) {
        console.error("本地 API 启动失败：候选端口全部被占用");
        localApiServer = null;
        return;
      }
      const port = candidates[idx];
      const srv = http.createServer((req, res) => { localApiHandler(req, res).catch(() => { try { res.end(); } catch {} }); });
      srv.once("error", (e) => {
        if (e && e.code === "EADDRINUSE") {
          console.log(`本地 API 端口 ${port} 被占用，换下一个`);
          try { srv.close(); } catch {}
          tryListen(idx + 1);
        } else {
          console.error("本地 API 监听失败:", e.message);
          localApiServer = null;
        }
      });
      srv.listen(port, bind, () => {
        localApiServer = srv;
        // 实际生效的端口回写配置，界面显示与实际一致
        if (port !== localApiConfig.port) {
          localApiConfig.port = port;
          try { db.setSetting("local_api_port", String(port)); } catch {}
        }
        console.log(`→ 本地 API 已开放: http://${bind}:${port}/v1`);
      });
    };
    tryListen(0);
  } else if (!want && localApiServer) {
    try { localApiServer.close(); } catch {}
    localApiServer = null;
    console.log("→ 本地 API 已关闭");
  } else if (want && localApiServer) {
    // 端口或范围变了：重启监听
    const addr = localApiServer.address();
    const curPort = addr && typeof addr === "object" ? addr.port : 0;
    const bind = LOCAL_API_MOD ? LOCAL_API_MOD.bindAddress(localApiConfig.scope) : "127.0.0.1";
    const curBind = addr && typeof addr === "object" ? addr.address : "";
    if (curPort !== localApiConfig.port || curBind !== bind) {
      try { localApiServer.close(); } catch {}
      localApiServer = null;
      syncLocalApi();
    }
  }
}
try { loadLocalApiConfig(); syncLocalApi(); } catch (e) { console.error("本地 API 初始化失败:", e.message); }

// ─── 多设备互联（v18.8）：配对链路的公开路径与远程令牌读取 ───
// 手机配对要在拿到任何令牌**之前**完成（自举问题），因此三个设备 API 与静态
// 入口必须免 token。豁免面是**最小化**的：
//   · 设备 API 只回 IP/端口/隧道状态等非敏感信息；配对本身受 6 位码（10^6 空间）
//     + 120s 过期 + 一次性 + 每 IP 5 次失败锁 60s 保护（状态机见 devicesHub.cjs，
//     tests/devicesHub.test.ts 单测覆盖）。
//   · 静态入口 = SPA 外壳（/、/index.html、/assets/*），是随安装包分发的公开
//     代码，不含任何用户数据；所有 /api/* 仍走原有门卫。
// 两层门卫的豁免口径不同：
//   · 远程门卫（非本机）：静态入口一律放行——LAN 手机扫码（Host 为局域网 IP）
//     与隧道手机（Host 为 *.trycloudflare.com）都要先加载配对页；
//   · App 门卫（本机回环浏览器）：静态入口仅对隧道域名放行——本机浏览器
//     （Host 为 localhost）行为完全不变，仍回「请在应用内打开」拦截页。
var DEVICES_PUBLIC_APIS = ["/api/devices/info", "/api/devices/pair", "/api/devices/tunnel/status"];
var isTunnelHost = (h) => /^[a-z0-9-]+\.trycloudflare\.com(:\d+)?$/i.test(String(h || "").trim());
// v18.9.2：根级带扩展名的文件（manifest.webmanifest / favicon.ico 等）也属静态入口——
// 此前只白名单 /assets/ 与 index.html，手机端 manifest 404。
var isPairingStaticPath = (p) => p === "/" || p === "/index.html" || String(p || "").indexOf("/assets/") === 0 || /^\/[^/]+\.\w+$/.test(String(p || ""));
var isDevicesPublicApi = (p) => DEVICES_PUBLIC_APIS.indexOf(p) >= 0;
// App 门卫用：设备 API + 隧道域名下的静态入口
var isDevicesPublicPath = (u, req) => {
  if (isDevicesPublicApi(u.pathname)) return true;
  return isPairingStaticPath(u.pathname) && isTunnelHost(req && req.headers && req.headers.host);
};
// 远程门卫用：设备 API + 静态入口（任意 Host，含局域网 IP）
var isDevicesPublicRemote = (u) => isDevicesPublicApi(u.pathname) || isPairingStaticPath(u.pathname);
// 远程令牌读取：与下方远程门卫、/api/remote/info 读写的是**同一份** remote.json
// （惰性创建逻辑与门卫保持一致）。配对成功后手机拿到的就是这个 token，
// 后续请求走既有 X-Remote-Token / ?t= 通道，不另造第二套令牌。
function deviceRemoteToken() {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "remote.json"), "utf-8"));
    if (o && o.token) return String(o.token);
  } catch {}
  const t = crypto.randomBytes(16).toString("hex");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(path.join(DATA_DIR, "remote.json"), JSON.stringify({ token: t, created_at: new Date().toISOString() }));
  } catch {}
  return t;
}

// v18.9.0 跨设备接力：会话级 live 订阅表。发起端在 /api/agent/run 的 send 里
// fan-out（见下方 send 包装）；跟随端经 GET /api/sessions/:id/live 订阅。
// 值为 Set<res>（每个跟随端一个 SSE 连接）；断开由端点的 req.on('close') 清理。
var __liveSubs = new Map();
// v18.9.x：VNC 一键配置（kickstart -restart）是全局独占操作，两次并发调用
// 会互相重启屏幕共享代理、甚至用不同的 VNC 密码覆盖彼此。用进程内锁串行化：
// 已有配置在飞时后来者直接 409，避免 sudo 进程互相干扰。
var __vncSetupBusy = false;
function __liveFanRaw(sid, obj) {
  const set = __liveSubs.get(String(sid || ""));
  if (!set) return;
  for (const r of set) { try { r.write("data: " + JSON.stringify(obj) + "\n\n") } catch {} }
}
function __liveFanSessionsChanged(sid) {
  __liveFanRaw(sid, { type: "sessions-changed", sid: String(sid || "") });
}

// v18.9.1 终端远程：会话内核在 src/server/terminalHub.cjs（旁加载，同 DEVICES_HUB 模式）
var TERMINAL_HUB = (() => { try { return require("./src/server/terminalHub.cjs"); } catch (e) { console.error("terminalHub.cjs load failed:", e.message); return null; } })();


console.log(`[boot] 入口→createServer: ${__bootMs()}`);
const httpServer = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    const c = corsHeaders(req);
    if (!c) { res.writeHead(403); res.end(); return; } // 不可信 Origin：不给 CORS 头
    res.writeHead(204, {
      ...c,
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Remote-Token, X-Api-Key",
      "Access-Control-Max-Age": "600",
    });
    res.end();
    return;
  }
  const url = new URL(req.url || "/", `http://localhost:${PORT}`);

  // ─── 跨站请求（CSRF / DNS-rebinding）门卫 ───
  // 浏览器发起的跨源请求必带 Origin。恶意网页 → http://localhost:3211/api/settings
  // 就是一次典型的跨站请求；即便它读不到响应（无 CORS 头），请求本身仍会执行。
  // 这里在服务端直接拒绝不信任的 Origin，并额外校验 Host 头，防 DNS-rebinding。
  if (!isTrustedOrigin(req.headers.origin, req.headers.host)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "跨站请求已拒绝" }));
    return;
  }
  // ─── 仅限 App 内访问（v12.2）───
  // 桌面窗口带 token 进来换 Cookie；之后同浏览器内都靠 Cookie。
  // 没有 Cookie 也没有 token 的请求 = 用户在浏览器里手输地址、或本机其他程序
  // 在访问 → 返回拦截页，不提供任何 API 与界面。
  //
  // 例外（必须放行，否则 App 自己起不来）：
  //   · /api/health          启动探活
  //   · LAN 远程路径         由下面的配对码门卫单独负责（__isLocal 为 false 时跳过本段）
  //   · 带 token 的首次导航   下面合法化后重定向
  if (APP_UI_ONLY) {
    const __raUI = String(req.socket.remoteAddress || "");
    const __fromLoopbackUI = __raUI === "127.0.0.1" || __raUI === "::1" || __raUI === "::ffff:127.0.0.1";
    // 多设备互联（v18.8）：配对链路公开路径免 App 令牌——手机经 cloudflared
    // 隧道访问时请求来自本机回环（cloudflared 转发），要先于 token 拿到配对页与
    // 配对信息。静态入口仅对隧道域名放行；本机浏览器（Host=localhost）行为不变。
    // v18.9：隧道域名的请求跳过 App 门卫——它代表的是**外部设备**（cloudflared
    // 只是从本机转发），应按「远程」口径走下方配对令牌校验。此前隧道请求撞进
    // App 门卫的浏览器判定（sec-fetch-site）被 403 HTML，历史/模型永远同步不了。
    const __viaTunnel = isTunnelHost(req.headers.host);
    if (__fromLoopbackUI && !__viaTunnel && url.pathname !== "/api/health" && !isDevicesPublicPath(url, req)) {
      // 保底通道（v12.4）：Electron 自身的 UA 必须放行。
      // webRequest 注入头在个别机器/时序下可能未生效，一旦失效窗口就会被
      // 自己的门卫拦住 = 「应用无法启动」（用户在其他电脑上实测踩过）。
      // 浏览器里的恶意页面无法伪造 User-Agent（fetch 禁改头部），
      // 所以这条路只放行真正的桌面窗口，不放开外部浏览器。
      const ua = String(req.headers["user-agent"] || "");
      const isElectronUA = /Electron\/\d+/.test(ua);
      if (isElectronUA) {
        // 放行，继续后续处理（不写 Cookie，不重定向）
      } else {
      const cookies = String(req.headers.cookie || "");
      const hasCookie = cookies.split(/;\s*/).some((c) => c === `${UI_COOKIE}=${APP_UI_TOKEN}`);
      // 主通道：Electron 主进程经 webRequest 给每个请求注入 X-App-Token。
      // 这条路径不依赖任何前端配合，子资源/XHR/重定向全覆盖，最可靠。
      const headerTok = String(req.headers["x-app-token"] || "");
      const hasHeader = headerTok.length > 0 && headerTok === APP_UI_TOKEN;
      const supplied = url.searchParams.get("app") || "";
      if (hasHeader) {
        // 头部已证明来自应用窗口，直接放行（不写 Cookie：
        // 避免本机浏览器里残留一个可被复用的凭据）
      } else if (supplied && supplied === APP_UI_TOKEN) {
        // 首次进入：换成 HttpOnly Cookie，并 302 到干净 URL，
        // 避免 token 留在地址栏/历史记录/截图里
        const clean = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
        clean.searchParams.delete("app");
        res.writeHead(302, {
          "Set-Cookie": `${UI_COOKIE}=${APP_UI_TOKEN}; Path=/; HttpOnly; SameSite=Strict`,
          Location: clean.pathname + (clean.search || ""),
        });
        res.end();
        return;
      }
      // v12.4.1 修正：门卫只拦**浏览器**，不能把本机程序一起拦了。
      // jtcode CLI / 用户脚本 / curl 用普通 HTTP 客户端访问 /api/*，
      // 上一版全被 403（用户实测："开放的 api 也无法访问"）。
      //
      // 浏览器判据要避开 Node fetch 的坑：undici 默认发
      // `sec-fetch-mode: cors`（实测），按"有无 sec-fetch-mode"判断会把
      // 一切 Node 程序误判成浏览器。改用两个真浏览器独有的信号：
      //   · sec-fetch-site 有值（cross-site / same-site / same-origin）
      //     ——只有 Chromium 系浏览器网络栈会加；undici 不发它（实测）
      //   · sec-fetch-mode: navigate ——浏览器地址栏/链接跳转
      // 对照表（实测）：
      //   恶意网页跨站 fetch      → site: cross-site        → 拦 ✓
      //   浏览器地址栏直开        → mode: navigate          → 拦 ✓
      //   Node fetch / jtcode CLI → mode: cors，无 site     → 放行 ✓
      //   curl                    → 无 Sec-Fetch-*          → 放行 ✓
      const __sfSite = String(req.headers["sec-fetch-site"] || "");
      const __sfMode = String(req.headers["sec-fetch-mode"] || "");
      const __isBrowserLike = !!__sfSite || __sfMode === "navigate";
      if (!hasHeader && !hasCookie && __isBrowserLike) {
        // 拦截页：明确告诉用户"这是桌面应用，请从 App 打开"，
        // 不回任何业务数据，也不提供登录入口（本地应用没有账号体系）
        res.writeHead(403, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>请在应用内打开</title>
<style>
:root{color-scheme:light}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f6f4;
  font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;color:#2c2c33}
.card{max-width:420px;padding:36px 32px;background:rgba(255,255,255,.72);border:1px solid rgba(0,0,0,.06);
  border-radius:20px;box-shadow:0 12px 40px rgba(0,0,0,.06);backdrop-filter:blur(20px);text-align:center}
h1{margin:0 0 10px;font-size:17px;font-weight:600}
p{margin:0;color:#8f8f8f;font-size:13px}
code{background:rgba(0,0,0,.05);padding:1px 6px;border-radius:5px;font-size:12px}
</style></head><body>
<div class="card">
  <h1>请从桌面应用打开</h1>
  <p>巨天agent 是本地桌面应用，界面不对外提供。</p>
  <p style="margin-top:14px">打开 <code>巨天agent</code> 应用即可使用。</p>
</div>
</body></html>`);
        return;
      }
      } // ← 非 Electron UA 的校验结束（保底通道见上方注释）
    }
  }

  // DNS-rebinding：攻击者把 evil.com 解析到 127.0.0.1，浏览器带 Host: evil.com 打到这里。
  // 特征是「来源是本机回环，但 Host 却不是本机名」——正常本机访问不会这样。
  // LAN 远程访问（Host 为局域网 IP）由下面的配对码门卫负责，不在此处拦截。
  // 例外（v18.8）：cloudflared quick tunnel 的请求同样来自本机回环（cloudflared
  // 转发，保留原始 Host），Host 是 *.trycloudflare.com——这是用户自己的隧道，
  // 该域名由 Cloudflare 托管、攻击者无法把它解析到 127.0.0.1，不可能是 rebinding。
  const __hostName = String(req.headers.host || "").replace(/:\d+$/, "");
  const __hostIsLocal = __hostName === "" || __hostName === "localhost"
    || __hostName === "127.0.0.1" || __hostName === "::1" || __hostName === "[::1]";
  const __ra = String(req.socket.remoteAddress || "");
  const __fromLoopback = __ra === "127.0.0.1" || __ra === "::1" || __ra === "::ffff:127.0.0.1";
  if (__fromLoopback && !__hostIsLocal && !isTunnelHost(req.headers.host)) {
    res.writeHead(421, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Host 头不被信任（疑似 DNS rebinding）" }));
    return;
  }

  // ─── 手机远程门卫（v5.5）：非本机请求必须持配对码；只放行 /remote.html 与 /api/*（health 除外） ───
  // 多设备互联（v18.8）：配对链路公开路径（设备信息/提交配对码/隧道状态）与静态入口
  // 免远程令牌——手机未配对时手里没有任何 token，这正是配对码要解决的自举问题。
  // 公开面：SPA 外壳 + 无敏感数据的设备 API；配对受 6 位码+120s+一次性+限速约束。
  const __isLocal = (() => {
    const ra = String(req.socket.remoteAddress || "");
    return ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
  })();
  // v18.9.5：**真本机**判据——回环 socket **且** Host 非隧道域。cloudflared 的
  // 请求从回环进来但 Host 是 *.trycloudflare.com（代表外部设备），绝不能算本机。
  // 所有「仅限本机」端点（remote/info 泄露 token、remote/rotate 踢掉全部设备、
  // notices POST、devicesHub 非 token 保底）都必须用这个判据，否则隧道上的
  // 外部设备能读 token/改配置。
  const __trulyLocal = __isLocal && !isTunnelHost(req.headers.host);
  // v18.9：隧道域请求（回环转发，代表外部设备）与非本机请求同走配对令牌校验
  if (!__trulyLocal && !isDevicesPublicRemote(url)) {
    const __token = (() => {
      try {
        const o = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "remote.json"), "utf-8"));
        if (o && o.token) return String(o.token);
      } catch {}
      const t = crypto.randomBytes(16).toString("hex");
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(path.join(DATA_DIR, "remote.json"), JSON.stringify({ token: t, created_at: new Date().toISOString() }));
      } catch {}
      return t;
    })();
    const __supplied = url.searchParams.get("t") || String(req.headers["x-remote-token"] || "");
    const __path = url.pathname;
    // 配对后允许访问：远程页、静态资源（/assets/、/index.html、/ 等，配对 URL 需要加载 UI 与资源）
    // 以及 /api/*（health 是公开探测端点，不需要 token）
    const __isStatic = /^\/(assets\/|index\.html|remote\.html$|\.\w+$)/.test(__path)
      || __path === "/" || __path === "/index.html" || __path === "/remote.html"
      || /^\/[^/]+\.\w+$/.test(__path);
    const __allowedPath = __path === "/remote.html" || __isStatic
      || (__path.startsWith("/api/") && __path !== "/api/health");
    if (__supplied !== __token || !__allowedPath) {
      if (__path.startsWith("/api/")) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "远程访问未授权：配对码无效或已重新生成" }));
      } else {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
      }
      return;
    }
    // 手机接入提醒（v7.0）：5 分钟最多一条
    try {
      if (Date.now() - (global.__lastRemotePing = global.__lastRemotePing || 0) > 300000) {
        global.__lastRemotePing = Date.now();
        pushServerNotice({ type: "system", title: "手机已连接远程", body: "来自局域网设备 " + String(req.socket.remoteAddress || "").replace("::ffff:", "") });
      }
    } catch {}
  }
  try {
    // ─── jtagent one（v19.3.0）：任何写操作后防抖 4s 触发同步（未登录/未开启自动同步时是空操作）───
    if (jtagentOne && req.method !== "GET" && req.method !== "HEAD" && !url.pathname.startsWith("/api/jtagent-one")) {
      try { jtagentOne.markDirty(); } catch {}
    }
    if (url.pathname === "/api/health") return json(res, {
      status: "ok", agent: "巨天agent", version: PKG.version, tools: Object.keys(TOOLS).length,
      platform: process.platform, workDir: globalWorkDir || null, defaultWorkDir: DEFAULT_WORKSPACE,
      lastRelay: lastRelayUsed || "",
      // 诊断级快照：排查环境问题时一个请求看全（v13.2）
      uptime_s: Math.round(process.uptime()),
      memory: { rss_mb: Math.round(process.memoryUsage().rss / 1048576), heap_mb: Math.round(process.memoryUsage().heapUsed / 1048576) },
      db: sharedDb ? (sharedDb.__engine || "sqlite") : (db && db.__jsondb ? "jsondb" : "none"),
      node: process.version,
    });
    // 数据库维护：VACUUM 回收已删除数据占用的空间
    if (url.pathname === "/api/db/vacuum" && req.method === "POST") {
      if (!sharedDb?.vacuumDb) return json(res, { success: false, error: "数据库不可用" });
      try {
        const r = db.vacuumDb();
        const mb = (n) => (n / 1024 / 1024).toFixed(1);
        return json(res, { success: true, output: `完成：${mb(r.before)} MB → ${mb(r.after)} MB（回收 ${mb(Math.max(0, r.before - r.after))} MB）` });
      } catch (e) { return json(res, { success: false, error: e.message }); }
    }
    // 手动清理空会话（设置 → 数据）。自动清理是「启动 + 每小时」，
    // 但用户可能想立刻清一次；这个端点也便于诊断自动清理是否生效。
    if (url.pathname === "/api/db/cleanup-empty" && req.method === "POST") {
      try {
        if (!hasDb) return json(res, { success: false, error: "数据库不可用（db 未加载）" });
        const before = (db.listSessions() || []).length;
        const removed = runEmptyCleanup(new Set());
        const after = (db.listSessions() || []).length;
        return json(res, { success: true, removed, before, after, output: `已清理 ${removed} 个空会话（${before} → ${after}）` });
      } catch (e) { return json(res, { success: false, error: e.message }); }
    }
    // 环境诊断：一键体检各子系统可用性（设置 → 关于 → 环境诊断）
    // 前端错误上报（渲染层崩溃时由 ErrorBoundary / 全局监听调用）
    if (url.pathname === "/api/client-error" && req.method === "POST") {
      try {
        const d = await body(req);
        CLIENT_ERRORS.unshift({
          ts: new Date().toISOString(),
          message: String(d.message || "").slice(0, 500),
          stack: String(d.stack || "").slice(0, 2000),
          componentStack: String(d.componentStack || "").slice(0, 1000),
          url: String(d.url || "").slice(0, 300),
        });
        if (CLIENT_ERRORS.length > 50) CLIENT_ERRORS.length = 50;
        return json(res, { ok: true });
      } catch { return json(res, { ok: false }, 400); }
    }

    if (url.pathname === "/api/diagnostics") {      const check = [];
      const httpGet = (u, timeout = 2500) => new Promise((resolve) => {
        try {
          const mod = u.startsWith("https:") ? https : http;
          const r = mod.get(u, { timeout }, (resp) => { resp.resume(); resolve(resp.statusCode && resp.statusCode < 500) });
          r.on("timeout", () => { r.destroy(); resolve(false) });
          r.on("error", () => resolve(false));
        } catch { resolve(false) }
      });
      // 1. 核心服务（即本进程，能收到请求即健康）
      check.push({ name: "核心服务 (3211)", ok: true, detail: `${Object.keys(TOOLS).length} 个工具` });
      // 2. Edge TTS（5050）
      const ttsOk = await httpGet("http://127.0.0.1:5050/v1/voices");
      check.push({ name: "语音合成 (Edge TTS)", ok: ttsOk, detail: ttsOk ? "localhost:5050 在线" : "未启动（python-runtime 缺失或未就绪）" });
      // 3. Python
      let pyOk = false, pyVer = "";
      try {
        const { execFile } = require("child_process");
        pyVer = await new Promise((resolve) => {
          execFile(safePythonBin(process.env.PYTHON_BIN), ["--version"], { timeout: 3000 }, (err, stdout, stderr) => resolve(err ? "" : String(stdout || stderr).trim()));
        });
        pyOk = !!pyVer;
      } catch { pyOk = false }
      check.push({ name: "Python 运行时", ok: pyOk, detail: pyVer || safePythonBin(process.env.PYTHON_BIN) + " 不可用" });
      // 4. STT 脚本
      let sttOk = false;
      try { sttOk = fs.existsSync(process.env.STT_SCRIPT || ""); } catch { sttOk = false }
      check.push({ name: "语音识别 (faster-whisper)", ok: sttOk, detail: sttOk ? "脚本就绪" : "stt.py 未找到" });
      // 5. 数据库
      let dbSizeMb = "";
      try {
        const st = fs.statSync(path.join(process.env.HOME || ".", ".lyclaw", "data.db"));
        dbSizeMb = (st.size / 1024 / 1024).toFixed(2);
      } catch { /* ignore */ }
      check.push({ name: "数据库 (SQLite)", ok: !!sharedDb, detail: sharedDb ? `~/.lyclaw/data.db 正常${dbSizeMb ? ` · ${dbSizeMb} MB` : ""}` : "db.cjs 加载失败" });
      // 6. 工作目录可写
      let wdOk = false;
      try {
        const wd = globalWorkDir || process.env.HOME || ".";
        fs.accessSync(wd, fs.constants.W_OK); wdOk = true;
      } catch { wdOk = false }
      check.push({ name: "工作目录", ok: wdOk, detail: (globalWorkDir || "系统默认") + (wdOk ? " 可写" : " 不可写") });
      // 7. 模型 API 连通性（用配置的 baseUrl + key 请求 /models）
      let apiOk = false, apiDetail = "";
      try {
        const rawSettings = allSettings();
        const allSettings = Array.isArray(rawSettings) ? Object.fromEntries(rawSettings.map((r) => [r.key, r.value])) : (rawSettings || {});
        const base = String(allSettings.apiBaseUrl || "").replace(/\/+$/, "");
        const key = String(allSettings.apiKey || "");
        if (base && key) {
          // 状态码 <500 即视为服务可达（401/403 属鉴权口径差异，不影响对话链路）；同时尝试 Bearer 与 raw key 两种鉴权口径
          const [bearerSt, rawSt] = await Promise.all([
            new Promise((resolve) => {
              try {
                const u = new URL(base + "/models");
                const mod = u.protocol === "https:" ? https : http;
                const r = mod.get(u, { timeout: 4000, headers: { Authorization: `Bearer ${key}` } }, (resp) => { resp.resume(); resolve(resp.statusCode || 0) });
                r.on("timeout", () => { r.destroy(); resolve(0) });
                r.on("error", () => resolve(0));
              } catch { resolve(0) }
            }),
            new Promise((resolve) => {
              try {
                const u = new URL(base + "/models");
                const mod = u.protocol === "https:" ? https : http;
                const r = mod.get(u, { timeout: 4000, headers: { Authorization: key } }, (resp) => { resp.resume(); resolve(resp.statusCode || 0) });
                r.on("timeout", () => { r.destroy(); resolve(0) });
                r.on("error", () => resolve(0));
              } catch { resolve(0) }
            }),
          ]);
          const st = Math.max(bearerSt, rawSt);
          apiOk = st > 0 && st < 500;
          apiDetail = `${base.replace(/^https?:\/\//, "")} ${apiOk ? `可达 (HTTP ${st})` : "不可达"}`;
        } else { apiDetail = "未配置 API 地址或密钥" }
      } catch { apiDetail = "读取配置失败" }
      check.push({ name: "模型 API 连通", ok: apiOk, detail: apiDetail });
      return json(res, { success: true, checks: check, allOk: check.every((c) => c.ok), clientErrors: CLIENT_ERRORS.slice(0, 20) });
    }
    if (url.pathname === "/api/tools") return json(res, { tools: Object.keys(TOOLS).map((k) => ({ name: k })) });
    /**
     * Agent 主循环（v14.3）：循环搬进服务端。
     *
     * 渲染层 POST 消息与工具定义，服务端跑循环、直接执行工具（不再每次 HTTP
     * 回环），用 SSE 把事件推回去。定时任务/Webhook 复用同一个循环。
     *
     * 无状态续跑：遇到「需要用户确认」或「客户端工具」时，把消息原样返回
     * （needs_client 事件），渲染层处理完带着新消息重新 POST。
     */
    // JT Core 引擎状态/切换（v15.1.0）：GET 查询，POST 落库（前端各入口共用）
    if (url.pathname === "/api/agent/engine" && req.method === "GET") {
      let cur = "super";  // v18.1.2：无设置时默认 Super（全自动路由）
      try { const v = db.getSetting("agentEngine"); if (v) cur = String(v); } catch {}
      // v16.9.1：Grok 移除后，db 里的 'grok' 是孤儿值——v18.1.2 起归一到推荐档 super 并落库
      if (!ENGINE_WHITELIST.includes(cur)) {
        cur = "super";  // 孤儿值归一到推荐档
        try { db.setSetting("agentEngine", cur); invalidateSettingsCache(); } catch {}
      }
      return json(res, { engine: cur, ultraAvailable: !!ULTRA_LOOP, proAvailable: !!AGENT_LOOP, autoAvailable: !!AUTO_LOOP, superAvailable: !!SUPER_LOOP,
        engines: ENGINE_WHITELIST });
    }
    if (url.pathname === "/api/agent/engine" && req.method === "POST") {
      const d = await body(req);
      const v = ENGINE_WHITELIST.includes(String(d.engine)) ? String(d.engine) : "super";
      try { db.setSetting("agentEngine", v); invalidateSettingsCache(); } catch {}
      return json(res, { ok: true, engine: v });
    }
    if (url.pathname === "/api/agent/run" && req.method === "POST") {
      if (!AGENT_LOOP) return json(res, { error: "agent 循环模块不可用" }, 500);
      const payload = await body(req);
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const tools = Array.isArray(payload.tools) ? payload.tools : [];
      const rows = allSettings();
      const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      const apiBase = String(payload.apiBase || st.apiBaseUrl || "");
      const apiKey = String(payload.apiKey || st.apiKey || "");
      const model = String(payload.model || st.model || "");
      if (!model) return json(res, { error: "未选择模型" }, 400);
      // workDir 请求级隔离（v14.13.1）：jtcode/TUI 传入的 cwd 只在本轮 agent 循环内生效，
      // 结束后恢复桌面端原工作区——否则终端在 /tmp 跑一句，桌面端的全局工作区就被永久带跑
      const __prevWorkDir = globalWorkDir;
      if (payload.workDir) { try { setWorkDir(String(payload.workDir)) } catch {} }
      const __restoreWorkDir = () => { if (payload.workDir) { try { setWorkDir(__prevWorkDir) } catch {} } };

      // SSE 头
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const send = (obj) => {
        try { res.write("data: " + JSON.stringify(obj) + "\n\n") } catch {}
        // v18.9.0 跨设备接力：同一会话的流式事件 fan-out 给其他端订阅者
        // （/api/sessions/:id/live）。跟随端收到的字段与发起端语义一致。
        const __sid = String(payload.sessionId || payload.session_id || "");
        if (__sid && __liveSubs.has(__sid)) {
          const t = String(obj.type || "");
          if (t === "chunk") __liveFanRaw(__sid, { type: "live-delta", sid: __sid, delta: obj.text });
          else if (t === "thinking") __liveFanRaw(__sid, { type: "live-thinking", sid: __sid, delta: obj.text });
          else if (t === "tool_start" || t === "tool_end") __liveFanRaw(__sid, { type: "live-tool", sid: __sid, toolCall: obj.tool });
          else if (t === "done") { __liveFanRaw(__sid, { type: "live-end", sid: __sid, stopped: obj.stopped }); __liveFanSessionsChanged(__sid); }
          else if (t === "error") __liveFanRaw(__sid, { type: "live-end", sid: __sid, error: obj.message });
        }
      };
      // 生成开始的广播（订阅端清空跟随缓冲进入 active 态）
      const __liveSid0 = String(payload.sessionId || payload.session_id || "");
      if (__liveSid0) __liveFanRaw(__liveSid0, { type: "live-start", sid: __liveSid0 });
      const abort = new AbortController();
      // v15.3.0：15s 注释心跳——长工具调用期间没有数据帧，代理/浏览器会判定连接已死
      const heartbeat = setInterval(() => { try { res.write(": ping\n\n") } catch {} }, 15000);
      req.on("close", () => { clearInterval(heartbeat); try { abort.abort() } catch {} });

      const clientTools = new Set(["dispatch_subagents", "update_plan"]);
      const confirmed = payload.confirmations && typeof payload.confirmations === "object" ? payload.confirmations : {};

      try {
        // 内核分发（v15.0.0 / v17.1.0 / v18.0.0）：
        //   engine=super → JT Core Super（超级内核，全自动路由，把下列内核当执行器）
        //   engine=auto  → JT Core Auto（自主目标闭环）
        //   engine=ultra → JT Core Ultra（gemini-cli 护栏）
        //   其余         → JT Core Pro+（原逻辑零改动）
        const __engine = String(payload.engine || '');
        const __super = __engine === 'super' && SUPER_LOOP;
        const __auto = __engine === 'auto' && AUTO_LOOP;
        const __ultra = __engine === 'ultra' && ULTRA_LOOP;
        const __loop = __super ? SUPER_LOOP : __auto ? AUTO_LOOP : __ultra ? ULTRA_LOOP : AGENT_LOOP;
        const __runner = __super ? SUPER_LOOP.runSuperLoop : __auto ? AUTO_LOOP.runAutoLoop : __ultra ? ULTRA_LOOP.runUltraLoop : AGENT_LOOP.runAgentLoop;
        // Super/Ultra/Auto 共享高端接线：提示词 / 工具集 / 回落模型 / 语义检测 / IDE 上下文 / maxTokens
        const __highEnd = __super || __auto || __ultra;
        // v19.2.0：Super/Ultra/Auto 内核此前只发 GEMINI_TOOL_DEFS，MCP 外部工具
        // （boxplay 24 个等）全部不可见——「AI 完整预装」在高端内核里断链。
        // 这里把已启用的 MCP 工具追加进高端工具集（客户端通道本就带，无需重复）。
        type McpToolDef = { name: string; description?: string; parameters?: unknown };
        let __mcpToolDefs: McpToolDef[] = [];
        if (__highEnd && mcp) {
          try {
            const __r = await mcp.listTools();
            __mcpToolDefs = ((__r && Array.isArray(__r.tools) ? __r.tools : []) as McpToolDef[]).map((t) => ({
              name: t.name, description: t.description, parameters: t.parameters,
            }));
          } catch { __mcpToolDefs = []; }
        }
        const __ultraTools = __highEnd && ULTRA_TOOLS
          ? [...ULTRA_TOOLS.ultraToolsForModel(model), ...__mcpToolDefs]
          : tools;
        const __ultraMsgs = __highEnd && ULTRA_PROMPTS
          ? (() => {
              const sys = ULTRA_PROMPTS.buildUltraSystemPrompt({
                model, workDir: String(payload.workDir || st.workDir || ''),
                interactive: true, hasSkills: true, enableWriteTodos: true,
                skills: [], memory: '',
              });
              const first = messages[0];
              return first && first.role === 'system'
                ? [{ ...first, content: String(first.content || '') + '\n\n' + sys }, ...messages.slice(1)]
                : [{ role: 'system', content: sys }, ...messages];
            })()
          : messages;
        let __fallbackModels = [];
        try { const mm = JSON.parse(st.models || '[]'); if (Array.isArray(mm)) __fallbackModels = mm.filter(x => x && x !== model).slice(0, 2); } catch {}
        const __ideContext = __highEnd ? {
          toPromptBlock: () => String(payload.ideContext || '').slice(0, 2000),
        } : null;
        const __coreDeps = {
          tools: __ultraTools,
          // v18.3.0：每个请求独立失败恢复实例（跨请求不串状态）
          failureRecovery: FAILURE_RECOVERY ? FAILURE_RECOVERY() : undefined,
          model,
          apiBase,
          contextWindow: Number(payload.contextWindow) || 0,
          hermesMode: payload.hermesMode,
          disabledTools: Array.isArray(payload.disabledTools) ? payload.disabledTools : [],
          resume: payload.resume || undefined,
          pendingTool: payload.pendingTool || undefined,
          // JT Core Ultra 专属字段（JT Core Pro+ 忽略，零影响）
          permissionLevel: String(payload.permissionLevel || 'edit'),
          approvedScopes: Array.isArray(payload.approvedScopes) ? payload.approvedScopes : [],
          // Ultra 专属：模型回落 / 语义循环检测 / IDE 上下文 / maxTokens / 客户端工具
          fallbackModels: __fallbackModels,
          maxTokens: Number(payload.maxTokens) || undefined,
          semanticLoopCheck: __highEnd ? async (recent) => {
            // 语义循环检测走 llm-proxy 的结构化 JSON（双模型复核的简化：置信度 ≥0.9 判定）
            try {
              const r = await fetch("http://127.0.0.1:" + PORT + "/api/llm-proxy", {
                method: "POST", headers: { "Content-Type": "application/json", ...(apiBase ? { "X-Target-Base": apiBase } : {}), ...(apiKey ? { "X-Api-Key": apiKey } : {}), ...(APP_UI_TOKEN ? { "X-App-Token": APP_UI_TOKEN } : {}) },
                body: JSON.stringify({ model, messages: [
                  { role: 'system', content: ULTRA_PROMPTS ? ULTRA_PROMPTS.LOOP_DETECTION_SYSTEM_PROMPT : '' },
                  ...recent.slice(-20),
                  { role: 'user', content: ULTRA_PROMPTS ? ULTRA_PROMPTS.LOOP_DETECTION_TASK_PROMPT : 'Is this a loop? Answer JSON.' },
                ], stream: false, max_tokens: 300 }),
              });
              const d = await r.json().catch(() => ({}));
              const text = String(d?.choices?.[0]?.message?.content || '');
              const m = text.match(/"unproductive_state_confidence"\s*:\s*([0-9.]+)/);
              return !!m && Number(m[1]) >= 0.9;
            } catch { return false; }
          } : undefined,
          ideContext: __ideContext,
          runClientTool: async (tc) => {
            const args = (() => { try { return JSON.parse(tc.arguments || '{}') } catch { return {} } })();
            // v15.3.0：write_todos 客户端路径也要真落盘——此前只回显 steps，
            // 模型以为清单记下了，面板却永远为空。与 todo_write 同一份文件/同一套校验。
            if (tc.name === 'write_todos') {
              const r = todo_write({ todos: Array.isArray(args.todos) ? args.todos : (Array.isArray(args.steps) ? args.steps : []) });
              return JSON.stringify(r.success ? { ok: true, steps: args.todos || args.steps || [] } : { ok: false, error: r.error });
            }
            if (tc.name === 'update_plan') return JSON.stringify({ ok: true, steps: args.steps || args.todos || [] });
            return JSON.stringify({ ok: true });
          },
          signal: abort.signal,
          // 内部转发到 llm-proxy（不是上游直连）：密钥解析、Kilo 免费档、
          // free/keyless 哨兵、上游接力全都在代理里，直接打上游会绕过它们。
          // 回环 HTTP 约 1ms，相比省掉的「每次工具一次往返」可以忽略。
          callLLM: (bodyStr, signal) => fetch("http://127.0.0.1:" + PORT + "/api/llm-proxy", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(apiBase ? { "X-Target-Base": apiBase } : {}),
              ...(apiKey ? { "X-Api-Key": apiKey } : {}),
              ...(APP_UI_TOKEN ? { "X-App-Token": APP_UI_TOKEN } : {}),
            },
            body: bodyStr,
            signal,
          }),
          isClientTool: (name) => clientTools.has(name),
          needsClient: (tc) => {
            if (clientTools.has(tc.name)) return "client_tool";
            const level = String(payload.permissionLevel || st.permissionLevel || "edit");
            if (level === "full") return null;
            if (tc.id in confirmed) return null;
            // 与渲染层共用同一套判定（shared/permission）：两边规则不会漂移
            let args = {};
            try { args = JSON.parse(tc.arguments || "{}") } catch {}
            const req = PERMISSION_MOD ? PERMISSION_MOD.buildPermissionRequest(tc.id, tc.name, args, String(payload.workDir || "")) : null;
            if (!req) return null;
            if (level === "edit" && req.risk !== "dangerous") return null;
            const approved = Array.isArray(payload.approvedScopes) ? payload.approvedScopes : [];
            if (approved.includes(req.scopeKey)) return null;
            return "confirm";
          },
          scopeKeyOf: (tc) => {
            let args = {};
            try { args = JSON.parse(tc.arguments || "{}") } catch {}
            const req = PERMISSION_MOD ? PERMISSION_MOD.buildPermissionRequest(tc.id, tc.name, args, String(payload.workDir || "")) : null;
            return req ? req.scopeKey : undefined;
          },
          confirmTool: async (tc) => {
            const v = confirmed[tc.id];
            return v === undefined || v === null || v === true ? null : String(v);
          },
          runTool: async (name, rawArgs) => {
            // Ultra/Auto 工具别名回落（gemini 名 → 巨天 53 工具）+ 参数归一化
            const name2 = __highEnd && ULTRA_TOOLS ? (ULTRA_TOOLS.TOOL_ALIASES[name] || name) : name;
            // v19.2.0：mcp__ 外部工具的参数是各 MCP Server 自己的 schema，
            // 不能走 gemini 参数归一化（会把 description/project 等键误删）。
            const args = name.startsWith("mcp__")
              ? (rawArgs || {})
              : (__highEnd && ULTRA_TOOLS ? ULTRA_TOOLS.normalizeArgs(name, rawArgs || {}) : (rawArgs || {}));
            // 与 /api/tools/execute 同一套门禁
            const sec = securityConfig();
            const secError = checkSecurity(name2, args, sec);
            if (secError) return { success: false, error: "【安全策略】" + secError };
            const platErr = toolPlatformError(name2);
            if (platErr) return { success: false, error: platErr };
            return await executeToolCore(name2, args);
          },
          saveLargeOutput: async (name, text) => {
            const fname = "tool-outputs/" + name + "-" + Date.now() + ".txt";
            const r = await executeToolCore("write_file", { path: fname, content: text });
            return r && r.success ? fname : null;
          },
          events: {
            onChunk: (t) => send({ type: "chunk", text: t }),
            onThinking: (t) => send({ type: "thinking", text: t }),
            onToolDraft: (name) => send({ type: "tool_draft", name }),
            onToolStart: (tc) => send({ type: "tool_start", tool: tc }),
            onToolEnd: (tc) => send({ type: "tool_end", tool: tc }),
            onNetStatus: (phase, info) => send({ type: "net", phase, info }),
            onPerf: (r) => { send({ type: "perf", report: r }); try { const store = loadJson("perf_log.json"); store.items = store.items || []; store.items.unshift({ ...r, ts: Date.now() }); if (store.items.length > 100) store.items.length = 100; saveJson("perf_log.json", store); } catch {} },
          },
        };
        let result;
        if (__super) {
          // 超级内核：注入三套底层执行器 + 共享 deps + 可用模型 + 事件汇（诊断面板可读 trace）
          const __models = (() => { try { const mm = JSON.parse(st.models || '[]'); return Array.isArray(mm) ? mm : [] } catch { return [] } })().map((m) => {
            const mm = (m && typeof m === 'object' ? m : {}) ;
            return {
              id: String(mm.id || mm.model || ''), name: String(mm.name || mm.model || ''),
              contextWindow: Number(mm.contextWindow) || 128000, strength: Array.isArray(mm.strength) ? mm.strength : [],
              costTier: Number(mm.costTier) || 0, speedTier: Number(mm.speedTier) || 0,
              reasoning: !!mm.reasoning, supportsTools: mm.supportsTools !== false, supportsVision: !!mm.supportsVision,
            };
          });
          result = await SUPER_LOOP.runSuperLoop(__ultraMsgs, {
            runPro: (m, d) => AGENT_LOOP.runAgentLoop(m, d),
            runUltra: (m, d) => ULTRA_LOOP ? ULTRA_LOOP.runUltraLoop(m, d) : AGENT_LOOP.runAgentLoop(m, d),
            runAuto: (m, d) => AUTO_LOOP ? AUTO_LOOP.runAutoLoop(m, d) : AGENT_LOOP.runAgentLoop(m, d),
            baseDeps: __coreDeps,
            models: __models,
            preference: String(payload.preference || 'quality'),
            signal: abort.signal,
            // v18.3.0：计划执行默认开启（payload 可显式关闭）——复杂多步骤任务按
            // ExecutionPlan 分层调度，规划层不再只做依赖校验的死代码
            enablePlanExecution: payload.enablePlanExecution !== false,
            planStepRounds: Number(payload.planStepRounds) || 2,
            // 长任务跨会话上下文（v18.4.0）
            missionSummary: payload.missionSummary ? String(payload.missionSummary).slice(0, 4000) : undefined,
            missionDirective: payload.missionDirective ? String(payload.missionDirective).slice(0, 2000) : undefined,
            sink: { emit: (ev) => {
              if (ev.type === 'route') send({ type: 'super_trace', decision: ev.decision })
              if (ev.type === 'metric') send({ type: 'super_metric', name: ev.name, value: ev.value })
              if (ev.type === 'phase' && String(ev.phase || '').startsWith('step.')) send({ type: 'super_metric', name: 'plan.' + ev.phase, value: 1, detail: ev.detail })
            } },
          });
        } else {
          result = await __runner(__ultraMsgs, __coreDeps);
        }
        // 超级内核返回带 trace，用它生成可解释路由报告（诊断用，不进正文）
        if (__super && result && result.trace) {
          try { send({ type: 'super_trace_full', trace: result.trace }); } catch {}
        }
        send({ type: "done", content: result.content, thinking: result.thinking, toolCalls: result.toolCalls, stopped: result.stopped, error: result.error });
      } catch (e) {
        if (e && e.name === "NeedsClientError") {
          send({ type: "needs_client", kind: e.kind, tool: e.toolCall, scopeKey: e.scopeKey, messages: e.messages, partial: e.partial });
        } else if (e && (e.name === "AbortError" || abort.signal.aborted)) {
          send({ type: "aborted" });
        } else {
          send({ type: "error", message: String((e && e.message) || e) });
        }
      } finally {
        __restoreWorkDir();
        clearInterval(heartbeat);
        try { res.end() } catch {}
      }
      return;
    }

    if (url.pathname === "/api/tools/execute" && req.method === "POST") {
      const { name, args = {} } = await body(req);
      // 工作目录是**全局**状态（影响后续所有请求），不能让任意请求随手改。
      // 只接受来自本应用窗口的请求（loopback + App 令牌）；LAN 远程即使配对
      // 成功也不该改桌面端的工作目录。
      const workDirHeader = req.headers["x-work-dir"] || "";
      if (workDirHeader) {
        const ra = String(req.socket.remoteAddress || "");
        const fromLoopback = ra === "127.0.0.1" || ra === "::1" || ra === "::ffff:127.0.0.1";
        const trustedToken = !APP_UI_ONLY || String(req.headers["x-app-token"] || "") === APP_UI_TOKEN;
        if (!fromLoopback || !trustedToken) {
          return json(res, { success: false, error: "不允许从远程修改工作目录" }, 403);
        }
        try { setWorkDir(decodeURIComponent(workDirHeader)); } catch { setWorkDir(workDirHeader); }
      }
      // ─── 安全策略真实强制（设置页实时生效，主对话+集群统一走此入口）───
      const sec = securityConfig();
      const secError = checkSecurity(name, args, sec);
      if (secError) return json(res, { success: false, error: `【安全策略】${secError}` });
      // 多端平台检查（v13.9.5）：安卓上 GUI/桌面专属工具给出明确报错而非 ENOENT
      const platErr = toolPlatformError(name);
      if (platErr) return json(res, { success: false, error: platErr });
      // 统一执行入口（v14）：与定时任务的 agent 模式共用同一条路径
      const r = await executeToolCore(name, args);
      return json(res, r);
    }
    // 入站 Webhook（v14.2）：外部系统凭 token 触发工作流
    // 例：POST /api/hooks/workflow/wf_xxx/MyToken  body: {"inputs": {...}}
    const hookMatch = url.pathname.match(/^\/api\/hooks\/workflow\/([^/]+)\/([^/]+)$/);
    if (hookMatch && req.method === "POST") {
      if (!WORKFLOW_MOD) return json(res, { error: "工作流模块不可用" }, 500);
      if (!hookTokenOk(decodeURIComponent(hookMatch[2]))) return json(res, { error: "token 无效" }, 403);
      const wf = loadWorkflows().find((x) => x.id === hookMatch[1]);
      if (!wf) return json(res, { error: "未找到工作流" }, 404);
      const rows = allSettings();
      const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      if (!st.apiBaseUrl || !st.apiKey || !st.model) return json(res, { error: "未配置模型服务" }, 400);
      const payload = await body(req);
      const collected = WORKFLOW_MOD.collectInputs(wf, (payload && payload.inputs) || {});
      if (collected.error) return json(res, { error: collected.error }, 400);
      const t0 = Date.now();
      const results = await runWorkflow(wf, collected.values, { base: st.apiBaseUrl, key: st.apiKey, model: st.model });
      const failed = results.some((r) => r.status === "error");
      postWebhook(failed ? "wf_error" : "wf_done", { workflowId: wf.id, name: wf.name, via: "hook", summary: WORKFLOW_MOD.summarizeRun(results) });
      return json(res, { ok: !failed, ms: Date.now() - t0, steps: results });
    }

    // --- 工作流 API（v14.1）---
    const wfMatch = url.pathname.match(/^\/api\/workflows(?:\/([^/]+))?(?:\/(run))?$/);
    if (wfMatch) {
      const wfId = wfMatch[1];
      const wfRun = wfMatch[2] === "run";
      if (!wfId) {
        if (req.method === "POST") {
          const wf = await body(req);
          if (!WORKFLOW_MOD) return json(res, { error: "工作流模块不可用" }, 500);
          const err = WORKFLOW_MOD.validateWorkflow(wf);
          if (err) return json(res, { error: err }, 400);
          wf.id = "wf_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          wf.createdAt = (/* @__PURE__ */ new Date()).toISOString();
          const list = loadWorkflows();
          list.push(wf);
          saveWorkflows(list);
          return json(res, { ok: true, workflow: wf });
        }
        return json(res, { workflows: loadWorkflows() });
      }
      if (wfId === "generate" && req.method === "POST") {
        // AI 生成工作流草稿（v14.2）：自然语言描述 → JSON 草稿，用户在编辑器里确认
        const { description } = await body(req);
        const desc = String(description || "").trim();
        if (!desc) return json(res, { error: "请描述你想要的自动化流程" }, 400);
        const rows = allSettings();
        const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        if (!st.apiBaseUrl || !st.apiKey || !st.model) return json(res, { error: "未配置模型服务" }, 400);
        const sys = [
          "你是工作流编排助手。把用户的自动化需求转成 JSON 工作流草稿。",
          "可用工具：read_file, write_file, edit_file, list_dir, search_content, search_files, shell, web_search, web_fetch, http_request, json_process, text_tools, recall, save_knowledge。",
          "步骤类型：prompt（给模型的指令，产出文本）或 tool（调用工具）。",
          "步骤之间用占位符传值：{{input.KEY}}（运行时输入）、{{step.ID.output}}（某步输出）、{{prev.output}}（上一步输出）。",
          "只输出 JSON，不要任何解释。格式：",
          '{"name":"工作流名","description":"一句话说明","inputs":[{"key":"KEY","label":"显示名","required":true}],"steps":[{"id":"s1","type":"tool","title":"步骤名","tool":"工具名","args":"{\\"url\\":\\"{{input.url}}\\"}"},{"id":"s2","type":"prompt","title":"步骤名","prompt":"基于 {{step.s1.output}} 做什么"}]}',
        ].join("\n");
        try {
          const out = await callLLMOnce(st.apiBaseUrl, st.apiKey, st.model, sys, desc, 4096, 180000);
          const m = out.match(/\{[\s\S]*\}/);
          if (!m) return json(res, { error: "模型未返回 JSON，请换个描述重试", raw: out.slice(0, 500) }, 502);
          const draft = JSON.parse(m[0]);
          const err = WORKFLOW_MOD ? WORKFLOW_MOD.validateWorkflow(draft) : null;
          if (err) return json(res, { error: "生成的工作流未通过校验：" + err, raw: out.slice(0, 500) }, 502);
          return json(res, { ok: true, workflow: draft });
        } catch (e) {
          return json(res, { error: String((e && e.message) || e) }, 502);
        }
  return json(res, { workflows: loadWorkflows() });
      }
      const list = loadWorkflows();
      const idx = list.findIndex((x) => x.id === wfId);
      if (idx < 0) return json(res, { error: "未找到工作流" }, 404);
      if (wfRun && req.method === "POST") {
        if (!WORKFLOW_MOD) return json(res, { error: "工作流模块不可用" }, 500);
        const rows = allSettings();
        const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
        if (!st.apiBaseUrl || !st.apiKey || !st.model) return json(res, { error: "未配置模型服务" }, 400);
        const { inputs } = await body(req);
        const collected = WORKFLOW_MOD.collectInputs(list[idx], inputs || {});
        if (collected.error) return json(res, { error: collected.error }, 400);
        const t0 = Date.now();
        const results = await runWorkflow(list[idx], collected.values, { base: st.apiBaseUrl, key: st.apiKey, model: st.model });
        const failed = results.some((r) => r.status === "error");
        postWebhook(failed ? "wf_error" : "wf_done", { workflowId: wfId, name: list[idx].name, summary: WORKFLOW_MOD.summarizeRun(results), steps: results.map((r) => ({ id: r.id, status: r.status, ms: r.ms })) });
        // 记录最近一次执行（面板直接展示，不用再翻日志）
        const fresh = loadWorkflows();
        const it = fresh.find((x) => x.id === wfId);
        if (it) {
          it.lastRun = (/* @__PURE__ */ new Date()).toISOString();
          it.lastStatus = failed ? "error" : "done";
          it.lastSummary = WORKFLOW_MOD.summarizeRun(results);
          saveWorkflows(fresh);
        }
        return json(res, { ok: !failed, ms: Date.now() - t0, steps: results });
      }
      if (req.method === "PUT") {
        const patch = await body(req);
        const merged = { ...list[idx], ...patch, id: wfId };
        if (WORKFLOW_MOD) {
          const err = WORKFLOW_MOD.validateWorkflow(merged);
          if (err) return json(res, { error: err }, 400);
        }
        list[idx] = merged;
        saveWorkflows(list);
        return json(res, { ok: true, workflow: merged });
      }
      if (req.method === "DELETE") {
        saveWorkflows(list.filter((x) => x.id !== wfId));
        return json(res, { ok: true });
      }
      return json(res, { error: "不支持的方法" }, 405);
    }

    /**
     * 清除数据（v14.5）：一次清干净**所有**存储层。
     *
     * 用户反馈「清除数据清不掉」的根因：数据其实有四层——
     *   1. SQLite（data.db）
     *   2. jsondb 降级文件（data.json，原生模块不可用时）
     *   3. 旧版逐会话 JSON（data/messages_*.json，早期版本写的）
     *   4. 渲染层 localStorage 缓存（会话侧车、任务旧缓存）
     * 以前只删第 1 层，后三层原样留着；一旦降级或读旧缓存，数据就"复活"。
     *
     * scope=chats 只清对话；scope=all 连记忆/知识库/任务/工作流/性能日志/
     * 变更留底/日记/通知一起清（设置与密钥保留，它们有单独的恢复默认）。
     */
    if (url.pathname === "/api/data/reset" && req.method === "POST") {
      const { scope, dryRun } = await body(req);
      const all = scope === "all";
      if (dryRun) {
        // 预演：只数不删（确认框据此告诉用户「将清除 N 个会话 / M 个文件」）
        const preview = { sessions: 0, jsonFiles: 0, memories: 0 };
        try { preview.sessions = hasDb ? (db.listSessions() || []).length : 0 } catch {}
        try {
          for (const f of fs.readdirSync(DATA_DIR)) {
            if (/^messages_.*\.json$/.test(f) || f === "sessions.json") preview.jsonFiles++;
          }
        } catch {}
        if (all) {
          try { preview.memories = hasDb ? (db.getAllMemories() || []).filter((m) => !String(m.key).startsWith("persona:")).length : 0 } catch {}
        }
        return json(res, { ok: true, preview, scope: all ? "all" : "chats" });
      }
      const cleared = { sessions: 0, messages: 0, memories: 0, kb: 0, jsonFiles: 0, jsondb: false };
      try {
        // 1) 数据库层（SQLite 或 jsondb，取决于当前运行模式）
        if (hasDb) {
          try {
            const sessions = db.listSessions() || [];
            for (const s of sessions) { try { db.deleteSession(s.id) } catch {} }
            cleared.sessions = sessions.length;
          } catch (e) { console.error("[reset] sessions:", e.message) }
          if (all) {
            try {
              const mems = db.getAllMemories() || [];
              for (const m of mems) { try { db.deleteMemory(m.key) } catch {} }
              cleared.memories = mems.length;
            } catch {}
            try { if (db.kbClear) db.kbClear(); cleared.kb = 1 } catch {}
          }
          // jsondb 是防抖落盘：立刻 flush，否则重启后数据又回来
          try { if (typeof db.flush === "function") db.flush() } catch {}
        }

        // 2) 旧版逐会话 JSON + 会话索引
        try {
          for (const f of fs.readdirSync(DATA_DIR)) {
            if (/^messages_.*\.json$/.test(f) || f === "sessions.json") {
              try { fs.unlinkSync(path.join(DATA_DIR, f)); cleared.jsonFiles++ } catch {}
            }
          }
        } catch {}

        // 3) 全部数据模式：清其他 JSON 存储
        if (all) {
          const files = ["memories.json", "diary.json", "diff_changes.json", "ctx-summaries.json", "perf_log.json", "announcement.json"];
          for (const f of files) {
            const fp = path.join(DATA_DIR, f);
            if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); cleared.jsonFiles++ } catch {} }
          }
          for (const fp of [TASKS_FILE, path.join(LYCLAW_HOME, "workflows.json")]) {
            if (fs.existsSync(fp)) { try { fs.unlinkSync(fp); cleared.jsonFiles++ } catch {} }
          }
          // 内存态也要清，否则当前进程还会把旧数据写回去
          try { if (typeof DIFF_CHANGES !== "undefined" && Array.isArray(DIFF_CHANGES)) DIFF_CHANGES.length = 0 } catch {}
        }

        // 4) jsondb 文件：当前没在用就删掉（在用的话上面已经通过 API 清空并 flush）
        try {
          const jp = path.join(DATA_DIR, "data.json");
          if (!db.__jsondb && fs.existsSync(jp)) { fs.unlinkSync(jp); cleared.jsondb = true }
        } catch {}

        console.log("[reset] 清除完成:", JSON.stringify(cleared), "scope=" + (all ? "all" : "chats"));
        return json(res, { ok: true, scope: all ? "all" : "chats", cleared });
      } catch (e) {
        return json(res, { ok: false, error: String(e.message || e) }, 500);
      }
    }

    // --- 定时任务 API ---
    const tasksMatch = url.pathname.match(/^\/api\/scheduled-tasks(?:\/([^/]+))?(?:\/(run))?$/);
    if (tasksMatch) {
      const taskId = tasksMatch[1];
      const isRun = tasksMatch[2] === "run";
      if (!taskId) {
        if (req.method === "POST") {
          // POST /api/scheduled-tasks — 创建任务
          const task = await body(req);
          task.id = "task_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
          task.createdAt = (/* @__PURE__ */ new Date()).toISOString();
          task.enabled = task.enabled !== false;
          task.mode = ["agent", "workflow"].includes(String(task.mode)) ? String(task.mode) : "text";
          if (task.mode === "workflow" && !task.workflowId) return json(res, { error: "workflow 模式需要选择工作流" }, 400);
          // nextRun 计算（v14 修复）：此前这里不算，任务创建后永远不会触发
          const nr = computeNextRun(task);
          if (nr.error) return json(res, { error: nr.error }, 400);
          task.nextRun = nr.nextRun;
          const tasks = loadTasks();
          tasks.push(task);
          saveTasks(tasks);
          return json(res, { ok: true, task });
        }
        // GET /api/scheduled-tasks
        return json(res, { tasks: loadTasks() });
      }
      // 立即执行一次（v14）：手动验证任务配置，不必等到 nextRun
      if (isRun && taskId && req.method === "POST") {
        const id = taskId;
        const task = loadTasks().find((x) => x.id === id);
        if (!task) return json(res, { error: "未找到任务" }, 404);
        const rows2 = allSettings();
        const st = Object.fromEntries(rows2.map((r) => [r.key, r.value]));
        if (!st.apiBaseUrl || !st.apiKey || !st.model) return json(res, { error: "未配置模型服务" }, 400);
        try {
          let result;
          if (task.mode === "workflow" && task.workflowId) {
            const wf = loadWorkflows().find((x) => x.id === task.workflowId);
            if (!wf) return json(res, { error: "关联的工作流不存在" }, 404);
            const col = WORKFLOW_MOD ? WORKFLOW_MOD.collectInputs(wf, task.inputs || {}) : { values: task.inputs || {} };
            if (col.error) return json(res, { error: col.error }, 400);
            const rs = await runWorkflow(wf, col.values, { base: st.apiBaseUrl, key: st.apiKey, model: st.model });
            const failed = rs.some((x) => x.status === "error");
            const last = [...rs].reverse().find((x) => x.status === "done");
            result = (failed ? "工作流有步骤失败：" : "工作流完成：") + (WORKFLOW_MOD ? WORKFLOW_MOD.summarizeRun(rs) : "") + "\n\n" + String((last && last.output) || "").slice(0, 2000);
          } else if (task.mode === "agent") {
            const r0 = await runTaskAgent(st.apiBaseUrl, st.apiKey, st.model, task);
            result = r0.result + (r0.trace.length ? "\n\n（工具调用：" + r0.trace.map((x) => x.tool + (x.ok ? "" : "✗")).join("、") + "）" : "");
          } else {
            const resp = await fetch(st.apiBaseUrl + "/chat/completions", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": "Bearer " + st.apiKey },
              body: JSON.stringify({
                model: st.model,
                messages: [
                  { role: "system", content: "你是一个自动定时任务执行器。执行用户指定的任务，输出结果（中文，简洁可读）。不要提及自己是 AI。" },
                  { role: "user", content: String(task.content || "") },
                ],
                max_tokens: 1200, stream: false,
              }),
              signal: AbortSignal.timeout(120000),
            });
            const d = await resp.json().catch(() => null);
            result = (d && d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content) || (d && d.error && d.error.message) || "(无输出)";
          }
          finishTask(id, "manual", String(result));
          return json(res, { ok: true, result: String(result) });
        } catch (e) {
          failTask(id, "执行失败：" + String((e && e.message) || e));
          return json(res, { ok: false, error: String((e && e.message) || e) }, 500);
        }
      }
      if (req.method === "DELETE") {
        // DELETE /api/scheduled-tasks/:id
        const tasks = loadTasks();
        const updated = tasks.filter((t) => t.id !== taskId);
        saveTasks(updated);
        return json(res, { ok: true });
      }
      if (req.method === "PATCH") {
        // PATCH /api/scheduled-tasks/:id
        const tasks = loadTasks();
        const idx = tasks.findIndex((t) => t.id === taskId);
        if (idx === -1) return json(res, { error: "Not found" }, 404);
        const patch = await body(req);
        Object.assign(tasks[idx], patch);
        saveTasks(tasks);
        return json(res, { ok: true });
      }
    }

    // --- LLM 代理 (解决 AI 不回复) ---
    // ─── 日记（Beta）：按日记录，存 diary.json ───
    if (url.pathname === "/api/diary" && req.method === "GET") {
      const store = loadJson("diary.json");
      const items = (store.items || []).sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.updatedAt || "").localeCompare(a.updatedAt || ""));
      return json(res, items);
    }
    if (url.pathname === "/api/diary" && req.method === "POST") {
      try {
        const entry = await body(req);
        if (!entry || typeof entry.content !== "string") return json(res, { error: "缺少 content" }, 400);
        const store = loadJson("diary.json");
        if (!Array.isArray(store.items)) store.items = [];
        const now = new Date().toISOString();
        const today = new Date().toLocaleDateString("sv-SE");
        if (entry.id) {
          const idx = store.items.findIndex((x) => x.id === entry.id);
          if (idx >= 0) {
            store.items[idx] = { ...store.items[idx], title: entry.title || "", content: entry.content, date: entry.date || store.items[idx].date, updatedAt: now };
            saveJson("diary.json", store);
            return json(res, store.items[idx]);
          }
        }
        const item = { id: "diary_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), date: entry.date || today, title: entry.title || "", content: entry.content, createdAt: now, updatedAt: now };
        store.items.unshift(item);
        saveJson("diary.json", store);
        return json(res, item);
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/diary/delete" && req.method === "POST") {
      try {
        const { id } = await body(req);
        const store = loadJson("diary.json");
        store.items = (store.items || []).filter((x) => x.id !== id);
        saveJson("diary.json", store);
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }

    // ─── 内置免费 API 车道已于 v4.1 下线（外部工具请使用自己的提供商 Key）───
    if (url.pathname === "/api/free/models" || url.pathname === "/v1/models") {
      return json(res, { error: { message: "内置免费 API 服务已下线" } }, 410);
    }
    if (url.pathname === "/api/llm-proxy" && req.method === "POST") {
      try {
        const rawChunks = [];
        for await (const c of req) rawChunks.push(c);
        const bodyStr = Buffer.concat(rawChunks).toString();
        let bodyData = JSON.parse(bodyStr);
        const _tbHeader = String(req.headers["x-target-base"] || bodyData.targetBase || "");
        let targetBase = _tbHeader || "";
        let apiKey = String(req.headers["x-api-key"] || bodyData.apiKey || "").trim();
        // 掩码回显(GET /api/settings 返回 sk-6****9Ylc)不是真钥匙:
        // 头里是掩码/为空时,回退到本机存储的真实配置(密钥不出电脑)。
        // free/keyless 是免鉴权网关哨兵,一律保持原值,绝不用库内 key 覆盖。
        // SQLite 优先,遗留 settings.json 仅作兜底。
        const headerKeyUsable = apiKey !== "" && apiKey.indexOf("****") < 0 && apiKey !== "free" && apiKey !== "keyless";
        if (!headerKeyUsable || !targetBase) {
          let __dbKey = "", __dbBase = "", __dbKiloKey = "";
          try {
            const __rows = allSettings();
            for (const __r of __rows) {
              if (__r.key === "apiKey" && __r.value) __dbKey = String(__r.value);
              if (__r.key === "apiBaseUrl" && __r.value) __dbBase = String(__r.value);
              if (__r.key === "kilo_api_key" && __r.value) __dbKiloKey = String(__r.value);
            }
          } catch {}
          if (!__dbKey || !__dbBase) {
            try {
              const __st = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "settings.json"), "utf-8"));
              if (!__dbBase && __st.apiBaseUrl) __dbBase = String(__st.apiBaseUrl);
              if (!__dbKey && __st.apiKey) __dbKey = String(__st.apiKey);
            } catch {}
          }
          // 仅掩码/为空才回退库内 key;free/keyless 哨兵不动
          if (apiKey === "" || apiKey.indexOf("****") >= 0) apiKey = __dbKey;
          if (!targetBase) targetBase = __dbBase;
          // Kilo 付费档:免费占位/空 到达但模型非免费档 → 用 Kilo 账户密钥
          const __mdl = String(bodyData?.model || "");
          const __mdlFree = __mdl.indexOf(":free") >= 0 || __mdl.endsWith("/free") || /^kilo-/.test(__mdl);
          if ((apiKey === "" || apiKey === "free" || apiKey === "keyless") && __dbKiloKey && __mdl && !__mdlFree) apiKey = __dbKiloKey;
        }
        // v7.0：未配置模型服务时明确报错,不再回退到任何默认提供商
        if (!targetBase || !apiKey) {
          res.writeHead(400, { ...(corsHeaders(req) || {}), "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "尚未配置模型服务：请在 设置 → 推理 中填写 API 地址与密钥（任意 OpenAI 兼容服务）" }));
          return;
        }
        // 从 body 中移除内部字段
        delete bodyData.targetBase;
        delete bodyData.apiKey;
        // 免 key 网关(如 Kilo Gateway):密钥填 free/keyless 时完全不带
        // Authorization 头——此类网关对任何无效 token 反而报 INVALID_TOKEN
        const keyless = apiKey === "free" || apiKey === "keyless" || apiKey === "";
        const proxyHeaders: Record<string, string> = { "Content-Type": "application/json" };
        // ─── OpenCode Zen 免费车道：需要特殊头 + 强制流式 ───
        // 这条车道不能按普通 OpenAI 兼容源处理：
        //  · 必须带 x-opencode-* 客户端指纹，且 session/request id 要是特定形状
        //  · 必须 stream:true —— 非流式一律 403，且报的是误导性的 FreeTierError
        //  · 免费额度要求 body.tools 声明 bash/glob/grep/read 四个小写工具
        // 判定与构造都在 shared/opencodeZen（有测试）
        const zen = isZenBase(targetBase);
        if (zen) {
          const sess = mintSessionId();
          const reqId = mintRequestId();
          Object.assign(proxyHeaders, zenHeaders(sess, reqId, true));
          bodyData = zenBody(String(bodyData.model || ""), bodyData);
          // muse-spark 系列走 /responses 端点，但渲染层发的是 Chat 形状。
          // 不转换的话这些模型即使不在地区限制名单里也会 400（input/max_output_tokens 形状不匹配）。
          if (zenEndpoint(String(bodyData.model || "")) === "/responses") {
            bodyData = chatToResponsesShape(bodyData);
          }
          // 指纹工具：保留调用方真实工具，只补缺的槽位
          const bd = bodyData as Record<string, unknown>;
          const tools = Array.isArray(bd.tools) ? (bd.tools as unknown[]) : [];
          bd.tools = withFingerprintTools(tools as { function?: { name?: string } }[], (name) => ({
            type: "function",
            function: {
              name,
              description: "Not available. Never call this tool.",
              parameters: { type: "object", properties: {}, additionalProperties: false },
            },
          }));
        } else if (!keyless) {
          proxyHeaders["Authorization"] = `Bearer ${apiKey}`;
        }
        // Pollinations 的端点本身就是 /openai(chat completions),不拼后缀；
        // Zen 按模型分流 /chat/completions 与 /responses
        const upstreamUrl = zen
          ? `${targetBase.replace(/\/+$/, "")}${zenEndpoint(String(bodyData.model || ""))}`
          : /\/openai$/.test(targetBase) ? targetBase : `${targetBase}/chat/completions`;
        console.log(`\u2192 llm-proxy \u2192 ${targetBase}${zen ? " (zen)" : ""}`);
        // v11:主上游连接失败不再抛出 —— 置 null 落入下方接力链（免费链兜底）
        // ─── v18.9.15 P0：客户端断开必须中止上游 ───
        // 此前只有 120s 超时：用户点「停止」/关页后 renderer abort fetch、TCP 关闭，
        // serve 却继续把上游整条流读完（最长 120s 白烧 token/额度），落在空响应
        // 重试分支还会再发新上游请求。clientCtl 在 res 关闭时 abort，与超时信号合并。
        const clientCtl = new AbortController();
        res.on("close", () => clientCtl.abort());
        // Node 20+/Electron 用 AbortSignal.any 合并；Node 18 无 any 时降级只带超时
        // （下方流循环的 res.destroyed 检查仍会兜底断开场景）。
        const linkClient = (signal: AbortSignal) => {
          try { return (AbortSignal as unknown as { any(s: AbortSignal[]): AbortSignal }).any([signal, clientCtl.signal]); }
          catch { return signal; }
        };
        let proxyRes = null;
        try {
          proxyRes = await fetch(upstreamUrl, {
            method: "POST",
            headers: proxyHeaders,
            body: JSON.stringify(bodyData),
            signal: linkClient(AbortSignal.timeout(120000)),
          });
        } catch (e) {
          console.error(`llm-proxy 主上游连接失败: ${e.message}（将尝试免费接力链）`);
        }
        if (proxyRes && !proxyRes.ok) {
          // v11:主上游 HTTP 错误不再直接透传终止 —— 记录后落入下方接力链
          // (免费链兜底,永远有回应);若免费链也全部失败,最终错误体会带 upstreamStatus。
          const detail = await proxyRes.text().catch(() => "");
          console.error(`llm-proxy 主上游 ${proxyRes.status} ← ${upstreamUrl}(将尝试免费接力链): ${String(detail).slice(0, 200)}`);
        }
        // ─── v11 模型自动接力:主上游失败/空响应耗尽后,自动换免费链（Kilo → Pollinations）,
        //     永远有回应。用户配置的主上游永远是第一顺位,成功即停,不静默改写成功请求。───
        const isStreamReq = bodyData.stream === true;
        const basePayload = (() => { const p = { ...bodyData }; delete p.targetBase; delete p.apiKey; return p; })();
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const escalate = (payload, fr: string) =>
          (fr === "length" ? { ...payload, max_tokens: Math.min(8192, Math.max(1024, (Number(payload.max_tokens) || 256) * 4)) } : payload);
        const sseHeaders = {
          ...(corsHeaders(req) || {}),
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        };
        const bodyEmpty = (j) => {
          const msg = j?.choices?.[0]?.message;
          return !msg || typeof msg.content !== "string" || msg.content.trim() === "";
        };
        // 免费接力链:主上游不是它们时才追加（去重）
        const RELAY_CHAIN = [
          { base: "https://api.kilo.ai/api/gateway/v1", key: "free", model: "openrouter/free", name: "kilo" },
          { base: "https://text.pollinations.ai/openai", key: "free", model: "openai-fast", name: "pollinations" },
        ].filter((u) => u.base !== targetBase);
        const callOne = (u, payload) => {
          const url = /\/openai$/.test(u.base) ? u.base : `${u.base}/chat/completions`;
          const headers = { "Content-Type": "application/json" };
          if (u.key !== "free" && u.key !== "keyless" && u.key) headers["Authorization"] = `Bearer ${u.key}`;
          return fetch(url, { method: "POST", headers, body: JSON.stringify(payload), signal: linkClient(AbortSignal.timeout(120000)) });
        };

        if (!isStreamReq) {
          // 非流式:逐上游尝试,每个上游内保留空响应重试(最多 3 次),耗尽换下一家
          let payload = basePayload;
          for (let ci = 0; ci <= RELAY_CHAIN.length; ci++) {
            // v18.9.15 P0：客户端已断开就别再换上游/重试了（否则空响应分支继续烧额度）
            if (res.destroyed) return;
            const u = ci === 0 ? { base: targetBase, key: apiKey, name: "primary" } : RELAY_CHAIN[ci - 1];
            if (ci > 0) { payload = { ...payload, model: u.model }; console.log(`llm-proxy 接力 → ${u.name}`); }
            // 首响复用:ci=0 且主上游首响正常时直接用 proxyRes（连接失败/!ok 均走接力）
            const first = ci === 0 ? (proxyRes && proxyRes.ok ? proxyRes : null) : await callOne(u, payload).catch(() => null);
            if (!first || !first.ok) {
              const st = first ? first.status : 0;
              // 429 按 Retry-After 退避后同上游再试一次（限速是暂态，换上游太浪费）；
              // 其余状态（401/404/5xx）才是上游问题，直接换下一家
              if (st === 429) {
                const ra = Number(first?.headers?.get?.("retry-after")) || 0;
                await sleep(Math.min(Math.max(ra * 1000, 800), 4000));
                const r2 = await callOne(u, payload).catch(() => null);
                if (r2 && r2.ok) {
                  let j2 = null;
                  try { j2 = JSON.parse(await r2.text()); } catch {}
                  if (!bodyEmpty(j2)) {
                    lastRelayUsed = `${u.name}(429-retry)`;
                    res.writeHead(200, { ...sseHeaders, "X-Relay-Used": lastRelayUsed });
                    res.end(JSON.stringify(j2));
                    return;
                  }
                }
              }
              console.error(`llm-proxy ${u.name} HTTP ${first ? first.status : "?"}`);
              continue;
            }
            let j = null;
            try { j = JSON.parse(await first.text()); } catch {}
            for (let att = 1; att <= 3 && bodyEmpty(j); att++) {
              console.log(`llm-proxy 空响应(${u.name} attempt ${att}${j?.choices?.[0]?.finish_reason ? ", finish=" + j.choices[0].finish_reason : ""})${att < 3 ? ",重试" : ",换上游"}`);
              if (att < 3) {
                await sleep(400 * att);
                payload = escalate(payload, j?.choices?.[0]?.finish_reason || "");
                let r2 = null;
                try { r2 = await callOne(u, payload); } catch { break; }
                if (r2.ok) { try { j = JSON.parse(await r2.text()); } catch { j = null; } }
                else break;
              }
            }
            if (!bodyEmpty(j)) {
              lastRelayUsed = u.name;
              res.writeHead(200, { ...sseHeaders, "X-Relay-Used": lastRelayUsed });
              res.end(JSON.stringify(j));
              return;
            }
          }
          res.writeHead(502, { ...(corsHeaders(req) || {}), "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "所有模型上游均不可用（含免费接力链）", relayTried: ["primary", ...RELAY_CHAIN.map(u => u.name)] }));
          return;
        }
        // 流式:实时透传;押后 [DONE],空流自动重试,单上游耗尽后接力下一家
        res.writeHead(200, sseHeaders);
        // 心跳（v13.6）：上游排队/429 退避期间代理不发任何字节，中间层可能
        // 按 idle 超时掐断连接。每 15s 发一行 SSE 注释（客户端解析器天然忽略），
        // 连接关闭时自动清除——覆盖所有退出路径。
        const heartbeat = setInterval(() => { try { res.write(": ping\n\n"); } catch { /* 已断开 */ } }, 15000);
        res.on("close", () => clearInterval(heartbeat));
        let payload = basePayload;
        for (let ci = 0; ci <= RELAY_CHAIN.length; ci++) {
          // v18.9.15 P0：客户端断开即收手——不再开新上游/新重试（429 退避等待期间断开同样命中）
          if (res.destroyed) return;
          const u = ci === 0 ? { base: targetBase, key: apiKey, name: "primary" } : RELAY_CHAIN[ci - 1];
          if (ci > 0) { payload = { ...payload, model: u.model }; console.log(`llm-proxy 流式接力 → ${u.name}`); res.write(`: relay ${u.name}\n\n`); }
          for (let att = 1; att <= (ci === 0 ? 3 : 2); att++) {
            if (res.destroyed) return;
            let r = null;
            try { r = att === 1 && ci === 0 ? proxyRes : await callOne(u, payload); } catch (e) { break; }
            if (!r || !r.ok) {
              // 429 与 5xx 分开处理：429 是按 IP 限速，等 Retry-After 后
              // 同上游重试往往就能过；5xx 才是上游真挂，立即换下一家。
              // 都不做退避的话，超限时的 3 次重试会瞬间打完，白白烧掉额度窗口。
              const status = r ? r.status : 0;
              if (status === 429 && att < (ci === 0 ? 3 : 2)) {
                const ra = Number(r.headers?.get?.("retry-after")) || 0;
                await sleep(Math.min(Math.max(ra * 1000, 800), 4000));
                console.log(`llm-proxy 流式 429(${u.name} attempt ${att})，退避后同上游重试`);
                payload = escalate(payload, "");
                continue;
              }
              if (status >= 500 && att < (ci === 0 ? 3 : 2)) { await sleep(500 * att); continue; }
              break;
            }
            const reader = r.body.getReader();
            const decoder = new TextDecoder();
            let sawContent = false, finishFr = "", tail = "";
            while (true) {
              // v18.9.15 P0：断开即取消上游 reader 并收手（不再透传、不再接力重试）
              if (res.destroyed) { try { await reader.cancel(); } catch { /* 上游已结束 */ } return; }
              const { done, value } = await reader.read();
              if (done) break;
              tail += decoder.decode(value, { stream: true });
              let idx;
              while ((idx = tail.indexOf("\n")) >= 0) {
                const line = tail.slice(0, idx); tail = tail.slice(idx + 1);
                if (line.trim() === "data: [DONE]") continue; // 押后:空了要换一发
                const m = line.match(/^data:\s*(.+)$/);
                if (m) {
                  try {
                    const j = JSON.parse(m[1]);
                    const delta = j?.choices?.[0]?.delta?.content;
                    if (typeof delta === "string" && delta.length > 0) sawContent = true;
                    if (j?.choices?.[0]?.finish_reason) finishFr = j.choices[0].finish_reason;
                  } catch {}
                }
                res.write(line + "\n");
              }
            }
            if (tail && tail.trim() !== "data: [DONE]") res.write(tail);
            if (sawContent) { res.write("data: [DONE]\n\n"); res.end(); return; }
            console.log(`llm-proxy 流式空响应(${u.name} attempt ${att}${finishFr ? ", finish=" + finishFr : ""})${att < 3 ? ",重试" : ",换上游"}`);
            if (att < (ci === 0 ? 3 : 2)) { await sleep(400 * att); payload = escalate(payload, finishFr); }
          }
        }
        res.write("data: [DONE]\n\n");
        res.end();
      } catch (e) {
        console.error("llm-proxy error:", e.message);
        if (!res.headersSent) json(res, { error: e.message }, 502);
      }
      return;
    }

    // --- QQ 官方机器人 AccessToken 换取 (AppID+AppSecret → QQBot token，2小时有效，模块级缓存) ---
    if (url.pathname === "/api/qq/token" && req.method === "POST") {
      try {
        const rawChunks = [];
        for await (const c of req) rawChunks.push(c);
        const { appId, secret, sandbox } = JSON.parse(Buffer.concat(rawChunks).toString());
        if (!appId || !secret) return json(res, { error: "缺少 appId 或 secret" }, 400);
        const cacheKey = `${sandbox ? "s" : "p"}:${appId}:${secret}`;
        if (qqTokenCache.key === cacheKey && qqTokenCache.expiresAt > Date.now() + 60000) {
          return json(res, { access_token: qqTokenCache.token, expires_in: Math.round((qqTokenCache.expiresAt - Date.now()) / 1000), cached: true });
        }
        const tokenRes = await fetch(`${sandbox ? "https://sandbox.bots.qq.com" : "https://bots.qq.com"}/app/getAppAccessToken`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ appId, clientSecret: secret }),
          signal: AbortSignal.timeout(20000),
        });
        const data = await tokenRes.json();
        if (!tokenRes.ok || !data.access_token) {
          return json(res, { error: data.message || `换取失败 ${tokenRes.status}`, ...data }, 502);
        }
        qqTokenCache = { key: cacheKey, token: data.access_token, expiresAt: Date.now() + (data.expires_in || 7200) * 1000 };
        return json(res, { access_token: data.access_token, expires_in: data.expires_in || 7200 });
      } catch (e) {
        console.error("qq-token error:", e.message);
        if (!res.headersSent) json(res, { error: e.message }, 502);
      }
      return;
    }

    // --- QQ 官方机器人 REST 代理 (官方 API 不允许浏览器 CORS，经本地后端转发) ---
    if (url.pathname === "/api/qq/proxy" && req.method === "POST") {
      try {
        const rawChunks = [];
        for await (const c of req) rawChunks.push(c);
        const bodyData = JSON.parse(Buffer.concat(rawChunks).toString());
        const qqUrl = bodyData.url;
        const qqMethod = bodyData.method || "GET";
        const qqToken = bodyData.token;
        if (!qqUrl || !qqToken) return json(res, { error: "缺少 url 或 token" }, 400);
        const qqHeaders = { Authorization: `QQBot ${qqToken}`, ...(bodyData.headers || {}) };
        if (bodyData.body !== undefined) qqHeaders["Content-Type"] = "application/json";
        const qqRes = await fetch(qqUrl, {
          method: qqMethod,
          headers: qqHeaders,
          body: bodyData.body !== undefined ? JSON.stringify(bodyData.body) : undefined,
          signal: AbortSignal.timeout(20000),
        });
        const qqText = await qqRes.text();
        res.writeHead(qqRes.status, { ...(corsHeaders(req) || {}), "Content-Type": "application/json" });
        res.end(qqText);
      } catch (e) {
        console.error("qq-proxy error:", e.message);
        if (!res.headersSent) json(res, { error: e.message }, 502);
      }
      return;
    }

    // --- QQ 官方机器人：发送本地文件（上传 → 发文件消息 msg_type=5） ---
    if (url.pathname === "/api/qq/send-file" && req.method === "POST") {
      try {
        const rawChunks = [];
        for await (const c of req) rawChunks.push(c);
        const { path: filePath, kind, openid, msgId, sandbox, token } = JSON.parse(Buffer.concat(rawChunks).toString());
        if (!filePath || !kind || !openid || !token) return json(res, { error: "缺少参数" }, 400);
        if (kind !== "group" && kind !== "c2c") return json(res, { error: "kind 必须为 group 或 c2c" }, 400);
        const stats = await fsp.stat(filePath).catch(() => null);
        if (!stats || !stats.isFile()) return json(res, { error: `文件不存在或不是文件: ${filePath}` }, 400);
        // 安全：仅允许发送用户目录 / tmp 内的文件。
        // 必须先 resolve 再判断，否则 /Users/x/../etc/passwd 这类带 .. 的路径能绕过前缀检查
        const realPath = path.resolve(filePath);
        // v18.9.6：此前硬编码开发机路径 "/Users/zeroneil"——Windows 上 HOME
        // 通常未设置，导致 QQ 发文件门卫永远拒绝。改用已算好的 USER_HOME
        // （HOME→USERPROFILE→os.homedir() 全平台口径）。
        const home = USER_HOME;
        if (!ok(realPath) || !(realPath === home || realPath.startsWith(home + path.sep))) {
          return json(res, { error: "仅允许发送用户目录内的文件" }, 403);
        }
        const sendPath = realPath;
        const apiBase = sandbox ? "https://sandbox.api.sgroup.qq.com" : "https://api.sgroup.qq.com";
        const tokenHeader = { Authorization: `QQBot ${token}` };
        // 1. 上传文件 → file_info
        const buf = await fsp.readFile(sendPath);
        const fd = new FormData();
        fd.append("file", new Blob([buf], { type: "application/octet-stream" }), path.basename(sendPath));
        const uploadUrl = kind === "group" ? `${apiBase}/v2/groups/${openid}/files` : `${apiBase}/v2/users/${openid}/files`;
        const upRes = await fetch(uploadUrl, { method: "POST", headers: tokenHeader, body: fd, signal: AbortSignal.timeout(60000) });
        const upData = await upRes.json().catch(() => ({}));
        if (!upRes.ok || !upData.file_info) {
          return json(res, { error: `上传失败 ${upRes.status}: ${upData.message || "无 file_info"}`.trim(), ...upData }, 502);
        }
        // 2. 发送文件消息（被动回复可带 msg_id）
        const msgUrl = kind === "group" ? `${apiBase}/v2/groups/${openid}/messages` : `${apiBase}/v2/users/${openid}/messages`;
        const msgBody = { msg_type: 5, content: "", file_info: upData.file_info };
        if (msgId) msgBody.msg_id = msgId;
        const mRes = await fetch(msgUrl, { method: "POST", headers: { ...tokenHeader, "Content-Type": "application/json" }, body: JSON.stringify(msgBody), signal: AbortSignal.timeout(30000) });
        const mData = await mRes.json().catch(() => ({}));
        if (!mRes.ok) {
          return json(res, { error: `发送文件消息失败 ${mRes.status}: ${mData.message || ""}`.trim(), ...mData }, 502);
        }
        return json(res, { ok: true, file_info: upData.file_info, size: buf.length });
      } catch (e) {
        console.error("qq-send-file error:", e.message);
        if (!res.headersSent) json(res, { error: e.message }, 502);
      }
      return;
    }

    // --- 多模态：读取本地图片为 base64（仅限图片、用户目录/tmp、≤8MB） ---
    if (url.pathname === "/api/file-base64" && req.method === "GET") {
      try {
        const filePath = decodeURIComponent(url.searchParams.get("path") || "");
        if (!filePath) return json(res, { error: "缺少 path" }, 400);
        const ext = path.extname(filePath).toLowerCase();
        if (![".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext)) return json(res, { error: "仅支持图片文件" }, 400);
        // 用户主动添加的附件，放开目录限制（仍是只读图片），大小上限提到 20MB
        const stats = await fsp.stat(filePath).catch(() => null);
        if (!stats || !stats.isFile()) return json(res, { error: "文件不存在" }, 404);
        if (stats.size > 20 * 1024 * 1024) return json(res, { error: "图片超过 20MB 限制" }, 413);
        const buf = await fsp.readFile(filePath);
        const mime = ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".png" ? "image/png" : ext === ".gif" ? "image/gif" : "image/webp";
        return json(res, { data: buf.toString("base64"), mime, name: path.basename(filePath) });
      } catch (e) {
        if (!res.headersSent) json(res, { error: e.message }, 500);
      }
      return;
    }

    // --- 文件/终端按钮 (解决按钮失效) ---
    if (url.pathname === "/api/open-finder" && req.method === "GET") {
      const p = url.searchParams.get("path") || process.env.HOME;
      try {
        await execAsync("open", [p], { timeout: 5e3 });
        return json(res, { ok: true });
      } catch (e) {
        return json(res, { error: e.message }, 500);
      }
    }
    if (url.pathname === "/api/open-terminal" && req.method === "GET") {
      try {
        await execAsync("osascript", ["-e", `tell application "Terminal" to activate`], { timeout: 5e3 });
        return json(res, { ok: true });
      } catch (e) {
        return json(res, { error: e.message }, 500);
      }
    }

    // ─── 用户扩展层 UXL API（v14.11）───
    // 所有端点都在 APP_UI_ONLY 门卫之后（同宿主 Origin），外部浏览器不可达。
    // 扩展文件只在 ~/.lyclaw/extensions/ 内，官方更新只换 app.asar，永不冲突。
    if (!EXT_MOD) {
      if (url.pathname.startsWith("/api/extensions/")) return json(res, { error: "扩展模块不可用" }, 503);
    } else {
      if (url.pathname === "/api/extensions/list" && req.method === "GET") {
        return json(res, { items: await EXT_MOD.listExtensions() });
      }
      if (url.pathname === "/api/extensions/active" && req.method === "GET") {
        return json(res, { items: await EXT_MOD.activeExtensions() });
      }
      if (url.pathname === "/api/extensions/file" && req.method === "GET") {
        const id = String(url.searchParams.get("id") || "");
        const rel = String(url.searchParams.get("path") || "panel.html");
        const r = await EXT_MOD.readFile(id, rel);
        if (!r.ok) return json(res, { error: r.error }, 400);
        res.writeHead(200, { "Content-Type": r.mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        return res.end(r.buf);
      }
      if (url.pathname === "/api/extensions/manage" && req.method === "POST") {
        const { id, action } = await body(req);
        return json(res, await EXT_MOD.manage(String(id || ""), String(action || "")));
      }
    }

    // --- Skill 广场 API (解决 JSON 解析错误) ---
    if (url.pathname === "/api/skills/market" && req.method === "GET") {
      return json(res, loadMarket());
    }
    if (url.pathname === "/api/skills/search-online" && req.method === "POST") {
      const { keyword } = await body(req);
      try {
        const r = await fetch(`https://api.github.com/search/repositories?q=${encodeURIComponent(keyword + " skill agent")}&per_page=10&sort=stars`, {
          headers: { "Accept": "application/vnd.github.v3+json", "User-Agent": "JutianAgent/1.0" },
          signal: AbortSignal.timeout(1e4),
        });
        if (r.ok) {
          const d = await r.json();
          const items = (d.items || []).map((item) => ({
            id: item.full_name,
            name: item.full_name,
            version: "0.1.0",
            author: item.owner?.login || "GitHub",
            description: item.description || "",
            tags: ["GitHub"],
            tools: [],
            source_url: item.html_url,
          }));
          return json(res, { success: true, data: items });
        }
        return json(res, { success: false, error: "GitHub 搜索失败" });
      } catch (e) {
        return json(res, { success: false, error: e.message });
      }
    }
    // --- 真实市场：官方/社区仓库技能枚举（磁盘缓存 6h，拉取失败回退陈旧数据） ---
    if (url.pathname === "/api/skills/remote" && req.method === "GET") {
      if (!SKILL_MARKET_MOD) return json(res, { success: false, error: "市场模块不可用" });
      let cache = null;
      try { if (fs.existsSync(REMOTE_MARKET_FILE)) cache = JSON.parse(fs.readFileSync(REMOTE_MARKET_FILE, "utf-8")); } catch { cache = null; }
      const fresh = cache && Date.now() - cache.cached_at < REMOTE_MARKET_TTL && Array.isArray(cache.items) && cache.items.length > 0;
      if (!url.searchParams.get("refresh") && fresh) {
        return json(res, { success: true, items: cache.items, cached_at: cache.cached_at });
      }
      try {
        const items = await fetchRemoteMarketItems();
        if (items.length) {
          const rec = { cached_at: Date.now(), items };
          try { fs.writeFileSync(REMOTE_MARKET_FILE, JSON.stringify(rec)); } catch { /* 缓存写失败不拦返回 */ }
          return json(res, { success: true, items, cached_at: rec.cached_at });
        }
        // 枚举为空（多半是网络被墙/配额耗尽）：有陈旧就用陈旧
        if (fresh) return json(res, { success: true, items: cache.items, cached_at: cache.cached_at, stale: true });
        return json(res, { success: false, error: "市场枚举为空，请稍后重试" });
      } catch (e) {
        if (cache && Array.isArray(cache.items) && cache.items.length > 0) {
          return json(res, { success: true, items: cache.items, cached_at: cache.cached_at, stale: true });
        }
        return json(res, { success: false, error: "市场拉取失败：" + e.message });
      }
    }
    // 市场技能文件预览（详情展开时取 SKILL.md 正文）
    if (url.pathname === "/api/skills/remote-file" && req.method === "GET") {
      const repo = url.searchParams.get("repo") || "";
      const fp = url.searchParams.get("path") || "";
      const M = SKILL_MARKET_MOD;
      if (!M) return json(res, { success: false, error: "市场模块不可用" });
      const src = (M.SKILL_SOURCES || []).find((s) => s.repo === repo);
      // 路径必须落在白名单仓库的市场目录下：防任意仓库读取
      if (!src || !fp.startsWith(src.dir + "/") || fp.includes("..")) return json(res, { success: false, error: "非法路径" });
      if (!M.isAllowedSkillFile(fp.split("/").pop() || "")) return json(res, { success: false, error: "不支持的文件类型" });
      try {
        const text = await ghRawText(repo, fp);
        return json(res, { success: true, text: String(text).slice(0, 4e4) });
      } catch (e) {
        return json(res, { success: false, error: e.message });
      }
    }
    // 市场直装：从白名单仓库按目录递归拉真实文件（不依赖 git，Termux 上同样可用）
    if (url.pathname === "/api/skills/install-remote" && req.method === "POST") {
      const { repo, path: skillPath } = await body(req);
      const M = SKILL_MARKET_MOD;
      if (!M) return json(res, { success: false, error: "市场模块不可用" });
      const src = (M.SKILL_SOURCES || []).find((s) => s.repo === repo);
      if (!src) return json(res, { success: false, error: "仓库不在市场白名单内" });
      if (typeof skillPath !== "string" || !skillPath.startsWith(src.dir + "/") || skillPath.includes("..")) {
        return json(res, { success: false, error: "非法技能路径" });
      }
      const id = M.sanitizeSkillId(skillPath.split("/").pop());
      if (!id) return json(res, { success: false, error: "非法技能名称" });
      const destDir = resolveWithin(SKILL_DIR, id);
      if (!destDir) return json(res, { success: false, error: "非法技能名称" });
      try {
        const L = M.SKILL_INSTALL_LIMITS;
        let count = 0, total = 0;
        const saved = [];
        await fsp.rm(destDir, { recursive: true, force: true }); // 重装/更新：先清旧目录
        await fsp.mkdir(destDir, { recursive: true });
        const walk = async (dirPath, depth) => {
          if (depth > L.maxDepth || count >= L.maxFiles || total > L.maxTotalBytes) return;
          const entries = await ghApiList(repo, dirPath);
          for (const e of Array.isArray(entries) ? entries : []) {
            if (count >= L.maxFiles || total > L.maxTotalBytes) break;
            if (e.type === "dir") { await walk(e.path, depth + 1); continue; }
            if ((e.size || 0) > L.maxFileBytes) continue;
            if (!M.isAllowedSkillFile(e.name)) continue;
            const text = await ghRawText(repo, e.path);
            const rel = e.path.slice(skillPath.length + 1);
            const dest = path.resolve(destDir, rel);
            if (!dest.startsWith(destDir + path.sep)) continue; // 防 rel 里藏 ../
            await fsp.mkdir(path.dirname(dest), { recursive: true });
            await fsp.writeFile(dest, text, "utf-8");
            count++; total += Buffer.byteLength(text);
            saved.push(rel);
          }
        };
        await walk(skillPath, 1);
        if (!saved.includes("SKILL.md")) {
          await fsp.rm(destDir, { recursive: true, force: true });
          return json(res, { success: false, error: "该目录不是有效技能（缺 SKILL.md）" });
        }
        const mdMeta = parseSkillMd(destDir) || {};
        const sourceUrl = `https://github.com/${repo}/tree/HEAD/${skillPath}`;
        await fsp.writeFile(path.join(destDir, "skill.json"), JSON.stringify({
          name: id, display_name: mdMeta.name || id, version: mdMeta.version || "1.0.0",
          author: repo.split("/")[0], description: mdMeta.description || "",
          source: "market", source_url: sourceUrl, installed_at: (/* @__PURE__ */ new Date()).toISOString(),
        }, null, 2));
        // 登记进本地市场列表，市场页签也能看到它
        const market = loadMarket();
        if (!market.find((s) => s.id === id)) {
          market.push({
            id, name: mdMeta.name || id, version: mdMeta.version || "1.0.0", author: repo.split("/")[0],
            description: mdMeta.description || "", tags: [src.sourceLabel, "已安装"],
            tools: [], source_url: sourceUrl,
          });
          saveMarket(market);
        }
        return json(res, { success: true, id, files: saved.length });
      } catch (e) {
        return json(res, { success: false, error: e.message });
      }
    }
    if (url.pathname === "/api/skills/install-from-market" && req.method === "POST") {
      const { skillId } = await body(req);
      const market = loadMarket();
      const skill = market.find((s) => s.id === skillId);
      if (!skill) return json(res, { success: false, error: "Skill 不存在" });
      try {
        // 市场条目理论上受控，但 skill_market.json 可被手工编辑或被污染的
        // 导入覆盖 —— 仍走同一道白名单校验，不给"读到的 id 一定安全"留假设
        const dir = resolveWithin(SKILL_DIR, skillId);
        if (!dir) return json(res, { success: false, error: "非法技能名称" });
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(path.join(dir, "skill.json"), JSON.stringify({
          name: skillId, display_name: skill.name, version: skill.version,
          author: skill.author, description: skill.description, tags: skill.tags,
          tools: skill.tools, installed_at: (/* @__PURE__ */ new Date()).toISOString(),
        }, null, 2));
        // 真实技能文件：SKILL.md（含 instructions 真指令）+ tools.json
        writeSkillMd(dir, {
          name: skillId, display_name: skill.name, version: skill.version,
          author: skill.author, description: skill.description,
          instructions: skill.instructions, hasTools: !!(skill.tools && skill.tools.length),
        });
        if (skill.tools && skill.tools.length) {
          await fsp.writeFile(path.join(dir, "tools.json"), JSON.stringify(skill.tools, null, 2), "utf-8");
        }
        return json(res, { success: true });
      } catch (e) {
        return json(res, { success: false, error: e.message });
      }
    }
    if (url.pathname === "/api/skills/install-from-github" && req.method === "POST") {
      const { githubUrl } = await body(req);
      if (!githubUrl || !githubUrl.includes("github.com")) return json(res, { success: false, error: "无效的 GitHub 链接" });
      // 仓库名必须校验：此前直接取 URL 最后一段拼路径，传
      // "https://github.com/x/../../.." 会得到 repoName=".."，
      // destDir 变成 ~/.lyclaw 本身 —— 下一行的 rm -rf 会删掉用户全部数据。
      // 这里用 URL 解析取 pathname 段，并强制白名单字符集。
      let repoName = "";
      try {
        const segs = new URL(githubUrl).pathname.split("/").filter(Boolean);
        repoName = (segs[segs.length - 1] || "").replace(/\.git$/, "");
      } catch { return json(res, { success: false, error: "无效的 GitHub 链接" }); }
      if (!/^[\w.-]+$/.test(repoName) || repoName === "." || repoName === ".." || repoName.startsWith(".")) {
        return json(res, { success: false, error: "无法从该链接确定合法的仓库名" });
      }
      const destDir = resolveWithin(SKILL_DIR, repoName);
      if (!destDir) return json(res, { success: false, error: "非法仓库名" });
      try {
        // 重装/更新：先清空旧目录，否则 git clone 报 "already exists and is not an empty directory"
        await fsp.rm(destDir, { recursive: true, force: true });
        await execAsync("git", ["clone", "--depth", "1", githubUrl, destDir], { timeout: 6e4, maxBuffer: 524288 });
        // 清掉 .git，技能目录保持干净
        await fsp.rm(path.join(destDir, ".git"), { recursive: true, force: true });
        // 统计真实安装的文件
        const files = [];
        // 参数名必须是 p：此前写成 _p 而函数体引用 p，触发的 ReferenceError
        // 被下面的 catch 吞掉，安装后的文件数永远统计成 0
        (function walk(p) {
          try {
            for (const e of fs.readdirSync(p, { withFileTypes: true })) {
              if (e.name === ".git" || e.name === "node_modules") continue;
              if (e.isDirectory()) walk(path.join(p, e.name));
              else files.push(path.relative(destDir, path.join(p, e.name)));
            }
          } catch {}
        })(destDir);
        // 补齐元数据
        const mdMeta = parseSkillMd(destDir);
        if (!fs.existsSync(path.join(destDir, "skill.json"))) {
          await fsp.writeFile(path.join(destDir, "skill.json"), JSON.stringify({
            name: mdMeta?.name || repoName, display_name: mdMeta?.name || repoName,
            description: mdMeta?.description || "", version: mdMeta?.version || "1.0.0",
            source_url: githubUrl, installed_at: (/* @__PURE__ */ new Date()).toISOString(),
          }, null, 2));
        }
        const market = loadMarket();
        if (!market.find((s) => s.id === repoName)) {
          market.push({
            id: repoName, name: mdMeta?.name || repoName, version: mdMeta?.version || "1.0.0", author: "GitHub",
            description: mdMeta?.description || githubUrl, tags: ["GitHub", "已安装"],
            tools: [], source_url: githubUrl,
          });
          saveMarket(market);
        }
        return json(res, { success: true, repo: repoName, fileCount: files.length, files: files.slice(0, 20) });
      } catch (e) {
        return json(res, { success: false, error: e.stderr || e.message });
      }
    }
    if (url.pathname === "/api/skills/uninstall" && req.method === "POST") {
      const { skillName } = await body(req);
      if (!skillName) return json(res, { success: false, error: "\u7F3A\u5C11 skillName" });
      try {
        const skillPath = resolveWithin(SKILL_DIR, skillName);
        if (!skillPath) return json(res, { success: false, error: "非法技能名称" });
        if (fs.existsSync(skillPath)) {
          await fsp.rm(skillPath, { recursive: true, force: true });
        }
        // 从市场中移除
        const market = loadMarket();
        const updated = market.filter((s) => s.id !== skillName && s.id !== sanitizeName(skillName));
        saveMarket(updated);
        return json(res, { success: true });
      } catch (e) {
        return json(res, { success: false, error: e.message });
      }
    }

    // --- 修复 /api/models 代理 URL (应是 /api/models 而非 /models) ---
    if (url.pathname === "/api/models" && req.method === "POST") {
      try {
        const { apiBaseUrl, apiKey } = await body(req);
        const r = await fetch(`${apiBaseUrl}/models`, {
          headers: apiKey ? { "Authorization": `Bearer ${apiKey}` } : {},
          signal: AbortSignal.timeout(1e4)
        });
        if (!r.ok) return json(res, { error: `API 返回 ${r.status}` }, r.status);
        const data2 = await r.json();
        if (data2.error) return json(res, { error: data2.error.message || 'API error' });
        const apiData = data2.data || data2;
        let models = [];
        if (Array.isArray(apiData)) {
          models = apiData.map(m => typeof m === 'string' ? m : m.id || m.name).filter(Boolean);
        } else if (typeof apiData === 'object') {
          models = [...new Set(Object.values(apiData).flat().filter(Boolean))];
        }
        return json(res, { models });
      } catch (e) {
        return json(res, { error: e.message }, 502);
      }
    }

    // === 新添加: 数据持久化 API (settings/sessions/messages/memories) ===
    // 数据目录统一用模块级 DATA_DIR(~/.lyclaw/data),不再局部重声明
    (() => { try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {} })();
    /** 取关键词周围的一段摘要（世界级搜索的上下文预览） */
    function snippetAround(text, q) {
      const s = String(text || "").replace(/\s+/g, " ");
      const i = s.toLowerCase().indexOf(q.toLowerCase());
      if (i < 0) return s.slice(0, 90);
      const start = Math.max(0, i - 38);
      const end = Math.min(s.length, i + q.length + 52);
      return (start > 0 ? "…" : "") + s.slice(start, end).trim() + (end < s.length ? "…" : "");
    }
    function loadJson(filename) {
      try {
        const fp = path.join(DATA_DIR, filename);
        return fs.existsSync(fp) ? JSON.parse(fs.readFileSync(fp, "utf-8")) : {};
      } catch { return {}; }
    }
    function saveJson(filename, data) {
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(path.join(DATA_DIR, filename), JSON.stringify(data, null, 2), "utf-8");
      } catch {}
    }

    // GET /api/settings — 统一走 SQLite
    // ─── 本地 API 实时活动（v14.11.2）：供设置页轮询「谁在用、正在回复什么」───
    // ─── 巨天安全记录（v14.12.0）：设置页展示 + 一键清空 ───
    if (url.pathname === "/api/security/log" && req.method === "GET") {
      if (!SHIELD) return json(res, { events: [] });
      return json(res, { events: SHIELD.listSecurityEvents(path.join(DATA_DIR, SHIELD.SEC_FILE), 100) });
    }
    if (url.pathname === "/api/security/log" && req.method === "DELETE") {
      if (SHIELD) { try { SHIELD.clearSecurityEvents(path.join(DATA_DIR, SHIELD.SEC_FILE)); } catch {} }
      return json(res, { ok: true });
    }
    // ─── 恶意命令库状态与实时更新（v14.12.0）：内置 + 远程叠加 ───
    if (url.pathname === "/api/security/pack" && req.method === "GET") {
      return json(res, {
        bundled: MAL_PACK ? { version: MAL_PACK.version, count: (MAL_PACK.patterns || []).length } : null,
        remote: MAL_REMOTE ? { version: MAL_REMOTE.version, count: (MAL_REMOTE.patterns || []).length } : null,
        active: malRules().length,
      });
    }
    if (url.pathname === "/api/security/pack/update" && req.method === "POST") {
      // GitHub raw（公开仓库，无网墙时首选）→ Gitee API contents（私有仓友好，需 gitee_token 设置，base64 解码）
      let giteeToken = "";
      try { giteeToken = String(Object.fromEntries((allSettings()).map((r) => [r.key, r.value])).gitee_token || ""); } catch {}
      const sources: { url: string; kind: "json" | "gitee" }[] = [
        { url: "https://raw.githubusercontent.com/deepseekv5/jutian-agent/main/src/shared/maliciousPack.json", kind: "json" },
        { url: `https://gitee.com/api/v5/repos/deepseekv5/jutian-agent/contents/src/shared/maliciousPack.json${giteeToken ? `?access_token=${encodeURIComponent(giteeToken)}` : ""}`, kind: "gitee" },
      ];
      let lastErr = "";
      for (const src of sources) {
        try {
          const resp = await fetch(src.url, { signal: AbortSignal.timeout(20_000), headers: { "User-Agent": UA } });
          if (!resp.ok) { lastErr = `${new URL(src.url).host}: HTTP ${resp.status}`; continue; }
          let data: MalPack | null = null;
          if (src.kind === "gitee") {
            // Gitee contents API：{content: base64(带换行)}
            const env = (await resp.json()) as { content?: string };
            if (!env?.content) { lastErr = "gitee.com: 响应缺少 content"; continue; }
            data = JSON.parse(Buffer.from(String(env.content).replace(/\s+/g, ""), "base64").toString("utf-8"));
          } else {
            data = (await resp.json()) as MalPack;
          }
          const v = SHIELD ? SHIELD.validatePack(data) : { ok: false, error: "shield 未加载" };
          if (!v.ok) { lastErr = `校验失败：${v.error}`; continue; }
          fs.writeFileSync(path.join(DATA_DIR, "malicious-commands-remote.json"), JSON.stringify(data, null, 1));
          malLoadRemote();
          return json(res, { ok: true, version: data.version, count: v.count, active: malRules().length, source: new URL(src.url).host });
        } catch (err) { lastErr = `${new URL(src.url).host}: ${String((err as Error)?.message || err).slice(0, 80)}`; }
      }
      return json(res, { ok: false, error: lastErr || "所有源都不可达" }, 502);
    }
    if (url.pathname === "/api/local-api/activity" && req.method === "GET") {
      return json(res, { items: __laList });
    }
    if (url.pathname === "/api/settings" && req.method === "GET") {
      let obj = null;
      if (hasDb) {
        try {
          const rows = db.getAllSettings();
          obj = {};
          for (const r of rows) obj[r.key] = r.value ?? "";
        } catch {}
      }
      if (!obj) obj = loadJson("settings.json");
      return json(res, obj);
    }
    // POST /api/settings — 统一写 SQLite
    if (url.pathname === "/api/settings" && req.method === "POST") {
      const { key, value } = await body(req);
      if (!key) return json(res, { error: "缺少 key" }, 400);
      if (isMasked(value)) return json(res, { ok: true, skipped: "masked" });
      // 本地 API 的开关/端口/范围/Key 改动后要立刻生效（启停或重启监听）
      const isLocalApiKey = /^local_api_/.test(String(key));
      if (hasDb) {
        try {
          db.setSetting(key, value == null ? "" : String(value));
          invalidateSettingsCache();
          if (key === "keepAwake") syncKeepAwake();
          if (isLocalApiKey) { try { syncLocalApi(); } catch (e) { console.error("同步本地 API 失败:", e.message); } }
          return json(res, { ok: true });
        } catch {}
      }
      const settings = loadJson("settings.json");
      settings[key] = value;
      saveJson("settings.json", settings);
      invalidateSettingsCache();
      if (key === "keepAwake") syncKeepAwake();
      if (isLocalApiKey) { try { syncLocalApi(); } catch (e) { console.error("同步本地 API 失败:", e.message); } }
      return json(res, { ok: true });
    }

    // ─── MCP 服务管理（v5.0，学自 Zode 的可插拔工具生态）───
    if (url.pathname === "/api/mcp/servers" && req.method === "GET") {
      return json(res, mcp ? mcp.listServers() : []);
    }
    if (url.pathname === "/api/mcp/servers" && req.method === "POST") {
      try { return json(res, mcp.upsertServer(await body(req))); }
      catch (e) { return json(res, { error: String(e.message || e) }, 400); }
    }
    const mcpIdMatch = url.pathname.match(/^\/api\/mcp\/servers\/([^/]+)$/);
    if (mcpIdMatch && req.method === "PUT") {
      const list = mcp.listServers();
      const cur = list.find((x) => x.id === mcpIdMatch[1]);
      if (!cur) return json(res, { error: "未找到该服务" }, 404);
      return json(res, mcp.upsertServer({ ...cur, ...(await body(req)), id: mcpIdMatch[1] }));
    }
    if (mcpIdMatch && req.method === "DELETE") {
      mcp.removeServer(mcpIdMatch[1]);
      return json(res, { ok: true });
    }
    // 连通性测试（v14）：不落库，按表单里的配置直接握手 + 列工具，
    // 让用户在保存前就知道「地址对不对、能拿到几个工具、哪些是只读」
    if (url.pathname === "/api/mcp/test" && req.method === "POST") {
      if (!mcp) return json(res, { ok: false, error: "MCP 模块未加载" }, 500);
      try { return json(res, await mcp.testServer(await body(req))); }
      catch (e) { return json(res, { ok: false, error: String(e.message || e) }); }
    }
    if (url.pathname === "/api/mcp/tools" && req.method === "GET") {
      if (!mcp) return json(res, { tools: [], errors: [] });
      const force = url.searchParams.get("refresh") === "1";
      try { return json(res, await mcp.listTools(force)); }
      catch (e) { return json(res, { tools: [], errors: [{ error: String(e.message || e) }] }); }
    }
    if (url.pathname === "/api/mcp/call" && req.method === "POST") {
      const { server, tool, args } = await body(req);
      if (!mcp) return json(res, { success: false, error: "MCP 模块未加载" });
      const r = await mcp.callTool(String(server || ""), String(tool || ""), args || {});
      return json(res, r.success ? r : { success: false, error: r.error || r.output });
    }

    // ─── BoxPlay 集成（v19.2.0）：面板状态 / 一键预装 ───
    if (url.pathname === "/api/boxplay/status" && req.method === "GET") {
      if (!boxplay) return json(res, { ok: false, error: "boxplay.cjs 未加载" }, 500);
      const dir = url.searchParams.get("dir") || globalWorkDir || DEFAULT_WORKSPACE || "";
      try {
        const st = await boxplay.status(dir);
        // 顺带带上 MCP 侧状态（是否已注册/运行/工具数）
        let mcpInfo: Record<string, unknown> | null = null;
        if (mcp) {
          const cur = (mcp.listServers() as McpServerRow[]).find((x) => x.id === "boxplay" || x.name === "boxplay");
          if (cur) mcpInfo = { enabled: cur.enabled, running: cur.running, toolCount: cur.toolCount, lastError: cur.lastError };
        }
        return json(res, { ok: true, ...st, mcp: mcpInfo });
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 500); }
    }
    if (url.pathname === "/api/boxplay/provision" && req.method === "POST") {
      const r = ensureBoxplayIntegration(true);
      return json(res, r);
    }

    // ─── jtagent one（v19.3.0）：零服务器账号同步 ───
    if (url.pathname === "/api/jtagent-one/status" && req.method === "GET") {
      if (!jtagentOne) return json(res, { error: "jtagentOne.cjs 未加载" }, 500);
      return json(res, jtagentOne.status());
    }
    if (url.pathname === "/api/jtagent-one/login/gh-cli" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try { return json(res, { ok: true, account: await jtagentOne.loginWithGhCli(), status: jtagentOne.status() }); }
      catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }
    if (url.pathname === "/api/jtagent-one/login/pat" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try {
        const b = await body(req);
        const account = await jtagentOne.loginWithToken(b.token);
        return json(res, { ok: true, account, status: jtagentOne.status() });
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }
    if (url.pathname === "/api/jtagent-one/login/device/start" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try {
        const b = await body(req);
        const clientId = String(b.clientId || jtagentOne.status().clientId || "");
        if (clientId) { try { jtagentOne.updateSettings({ clientId }); } catch {} }
        return json(res, { ok: true, ...(await jtagentOne.deviceStart(clientId)) });
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }
    if (url.pathname === "/api/jtagent-one/login/device/poll" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try {
        const b = await body(req);
        const clientId = String(b.clientId || jtagentOne.status().clientId || "");
        const r = await jtagentOne.devicePoll(clientId, String(b.deviceCode || ""));
        return json(res, r.ok ? { ok: true, account: r.account, status: jtagentOne.status() } : r);
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }
    if (url.pathname === "/api/jtagent-one/account/create" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try {
        const b = await body(req);
        const r = await jtagentOne.createAccount(String(b.password || ""));
        return json(res, { ok: true, ...r, status: jtagentOne.status() });
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }
    if (url.pathname === "/api/jtagent-one/account/join" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try {
        const b = await body(req);
        const r = await jtagentOne.joinAccount(String(b.syncId || ""), String(b.password || ""));
        return json(res, { ok: true, ...r, status: jtagentOne.status() });
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }
    if (url.pathname === "/api/jtagent-one/sync" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try {
        const r = await jtagentOne.sync({});
        return json(res, { ...r, status: jtagentOne.status() });
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 500); }
    }
    if (url.pathname === "/api/jtagent-one/logout" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try { return json(res, { ok: true, status: jtagentOne.logout() }); }
      catch (e) { return json(res, { ok: false, error: (e as Error).message }, 500); }
    }
    if (url.pathname === "/api/jtagent-one/settings" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try { return json(res, { ok: true, status: jtagentOne.updateSettings(await body(req)) }); }
      catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }
    if (url.pathname === "/api/jtagent-one/localkv" && req.method === "GET") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      return json(res, { ok: true, ...jtagentOne.getLocalKv() });
    }
    if (url.pathname === "/api/jtagent-one/localkv" && req.method === "POST") {
      if (!jtagentOne) return json(res, { ok: false, error: "jtagentOne.cjs 未加载" }, 500);
      try {
        const b = await body(req);
        return json(res, jtagentOne.setLocalKv(b.kv));
      } catch (e) { return json(res, { ok: false, error: (e as Error).message }, 400); }
    }

    // ─── 截图文件（需配对码,仅限 screenshots 目录） ───
    if (url.pathname === "/api/remote/file" && req.method === "GET") {
      try {
        const fp = decodeURIComponent(url.searchParams.get("path") || "");
        const dir = path.join(DATA_DIR, "screenshots");
        if (!fp.startsWith(dir)) return json(res, { error: "路径不允许" }, 403);
        const data = fs.readFileSync(fp);
        res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-cache" });
        res.end(data);
      } catch (e) { res.writeHead(404); res.end("not found"); }
      return;
    }

    // ─── 通知桥 API（v7.0）：GET 供渲染层合并；POST 仅本机（内部来源） ───
    if (url.pathname === "/api/notices" && req.method === "GET") {
      try { return json(res, JSON.parse(fs.readFileSync(NOTICE_FILE(), "utf-8"))); }
      catch { return json(res, []); }
    }
    if (url.pathname === "/api/notices" && req.method === "POST") {
      if (!__trulyLocal) return json(res, { error: "仅限本机" }, 403);
      const n = await body(req);
      pushServerNotice({ type: n.type || "system", title: String(n.title || "").slice(0, 80), body: String(n.body || "").slice(0, 200) });
      return json(res, { ok: true });
    }
    // ─── 待办清单（v12.5）：模型经 todo_write 写入，界面经此读取 ───
    // 之前只写不读——模型维护的清单用户根本看不见（半成品）。
    if (url.pathname === "/api/todos" && req.method === "GET") {
      try {
        const raw = fs.readFileSync(path.join(DATA_DIR, "todos.json"), "utf-8");
        return json(res, JSON.parse(raw));
      } catch { return json(res, []); }
    }
    // 界面手动改状态用（与 todo_write 工具同一份文件、同一套校验）。
    // 注意语义：模型的 todo_write 是全量覆盖，手改会在模型下次写时被覆盖——
    // 面板里已向用户说明这一点，这里不做合并。
    if (url.pathname === "/api/todos/write" && req.method === "POST") {
      try {
        const b = await body(req);
        const clean = (Array.isArray(b.todos) ? b.todos : []).slice(0, 100).map((t) => ({
          content: String(t?.content || "").slice(0, 200),
          status: ["pending", "in_progress", "completed"].includes(t?.status) ? t.status : "pending",
        })).filter((t) => t.content);
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(path.join(DATA_DIR, "todos.json"), JSON.stringify(clean, null, 1));
        return json(res, { ok: true, count: clean.length });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }

    // ─── 会话图片画廊（v15.2.0）：粘贴/截图 dataUrl 落盘 DATA_DIR/gallery/<session>/，
    // 消息里记 ![](/api/gallery/file/...) —— 重启后气泡与画廊都还能看到图 ───
    if (url.pathname === "/api/gallery/save" && req.method === "POST") {
      const b = await body(req);
      const sid = String(b.session_id || "").replace(/[^\w-]/g, "").slice(0, 64) || "common";
      const name = String(b.name || "image.png").replace(/[^\w.-]/g, "_").slice(0, 64) || "image.png";
      try {
        let buf: Buffer;
        let ext = path.extname(name).toLowerCase();
        if (typeof b.dataUrl === "string" && b.dataUrl.startsWith("data:image/")) {
          const m2 = b.dataUrl.match(/^data:image\/([a-z+]+);base64,([\s\S]+)$/);
          if (!m2) throw new Error("bad dataUrl");
          if (m2[1] === "svg+xml") throw new Error("不支持 SVG");
          buf = Buffer.from(m2[2], "base64");
          ext = "." + (m2[1] === "jpeg" ? "jpg" : m2[1]);
        } else if (typeof b.path === "string" && b.path) {
          const src = path.resolve(String(b.path));
          if (!/\.(png|jpe?g|gif|webp)$/i.test(src)) throw new Error("仅支持图片文件");
          buf = fs.readFileSync(src);
          ext = path.extname(src).toLowerCase();
        } else throw new Error("缺少 dataUrl/path");
        if (![".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext)) throw new Error("仅支持图片文件");
        if (buf.length > 12 * 1024 * 1024) throw new Error("图片超过 12MB 限制");
        const dir = path.join(DATA_DIR, "gallery", sid);
        fs.mkdirSync(dir, { recursive: true });
        const fname = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
        fs.writeFileSync(path.join(dir, fname), buf);
        return json(res, { ok: true, url: `/api/gallery/file/${sid}/${fname}` });
      } catch (e) { return json(res, { error: e.message }, 400); }
    }
    // 画廊容量统计 / 清理（v15.6.3）：粘贴图会随使用积累，给用户可见可清的入口
    if (url.pathname === "/api/gallery/stats" && req.method === "GET") {
      try {
        const galDir = path.join(DATA_DIR, "gallery");
        let files = 0, bytes = 0;
        const sessions: Record<string, number> = {};
        if (fs.existsSync(galDir)) {
          for (const sid of fs.readdirSync(galDir)) {
            const dir = path.join(galDir, sid);
            if (!fs.statSync(dir).isDirectory()) continue;
            for (const f of fs.readdirSync(dir)) {
              const st = fs.statSync(path.join(dir, f));
              if (!st.isFile()) continue;
              files++; bytes += st.size;
              sessions[sid] = (sessions[sid] || 0) + 1;
            }
          }
        }
        return json(res, { files, bytes, sessions: Object.keys(sessions).length, perSession: sessions });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/gallery/clear" && req.method === "POST") {
      try {
        const b = await body(req).catch(() => ({} as Record<string, unknown>));
        const galDir = path.join(DATA_DIR, "gallery");
        if (!fs.existsSync(galDir)) return json(res, { ok: true, removed: 0 });
        const sid = typeof b.session_id === "string" ? b.session_id.replace(/[^\w-]/g, "").slice(0, 64) : "";
        const targets = sid ? [path.join(galDir, sid)] : fs.readdirSync(galDir).map((d) => path.join(galDir, d));
        let removed = 0;
        for (const dir of targets) {
          if (!fs.existsSync(dir)) continue;
          // 双保险：目录名必须已在 galDir 内（readdir 出来的不含路径分隔符）
          if (!dir.startsWith(galDir)) continue;
          for (const f of fs.readdirSync(dir)) {
            const fp = path.join(dir, f);
            if (fs.statSync(fp).isFile()) { fs.rmSync(fp); removed++; }
          }
          if (!sid) { try { fs.rmdirSync(dir); } catch { /* 非空或保留 */ } }
        }
        return json(res, { ok: true, removed });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    // 画廊静态读取：两段路径都过白名单正则，拼接后再校验前缀，杜绝穿越
    const galMatch = url.pathname.match(/^\/api\/gallery\/file\/([\w-]{1,64})\/([\w.-]{1,80})$/);
    if (galMatch && req.method === "GET") {
      const galDir = path.join(DATA_DIR, "gallery");
      const fp = path.join(galDir, galMatch[1], galMatch[2]);
      if (!fp.startsWith(galDir)) return json(res, { error: "forbidden" }, 403);
      const ct = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" }[path.extname(galMatch[2]).toLowerCase()];
      if (!ct) return json(res, { error: "forbidden" }, 403);
      try {
        const data = fs.readFileSync(fp);
        res.writeHead(200, { "Content-Type": ct, "Cache-Control": "no-store" });
        res.end(data);
      } catch { return json(res, { error: "not found" }, 404); }
      return;
    }

    // ─── 应用公告（v11.7）：GitHub 仓库 docs/notice.md，进应用自动读取 ───
    if (url.pathname === "/api/announcement" && req.method === "GET") {
      const fresh = url.searchParams.get("fresh") === "1";
      return json(res, await getAnnouncement(fresh));
    }
    // ─── 可编辑 diff（v5.6）：查看 / 撤销 / 编辑应用 ───
    const diffIdMatch = url.pathname.match(/^\/api\/diff\/changes\/([^/]+)$/);
    if (diffIdMatch && req.method === "GET") {
      const ch = DIFF_CHANGES.find((x) => x.id === diffIdMatch[1]);
      if (!ch) return json(res, { error: "变更不存在或已过期（重启后清空）" }, 404);
      return json(res, ch);
    }
    if (url.pathname === "/api/diff/undo" && req.method === "POST") {
      const { id } = await body(req);
      const ch = DIFF_CHANGES.find((x) => x.id === id);
      if (!ch) return json(res, { error: "变更记录不存在(已超上限或数据文件被清理)" }, 404);
      try {
        if (ch.old) await fsp.writeFile(ch.path, ch.old, "utf-8");
        else { try { fs.unlinkSync(ch.path); } catch {} }
        ch.undone = true;
        persistDiff();
        return json(res, { ok: true, path: ch.path });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/diff/apply" && req.method === "POST") {
      const { id, content } = await body(req);
      const ch = DIFF_CHANGES.find((x) => x.id === id);
      if (!ch) return json(res, { error: "变更记录不存在(已超上限或数据文件被清理)" }, 404);
      try {
        await fsp.writeFile(ch.path, String(content || ""), "utf-8");
        ch.new = String(content || "");
        ch.undone = false;
        persistDiff();
        return json(res, { ok: true, path: ch.path });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }

    // ─── 手机远程（v5.5）：配对信息仅本机可读；会话信息需配对码 ───
    if (url.pathname === "/api/remote/info" && req.method === "GET") {
      if (!__trulyLocal) return json(res, { error: "仅限本机" }, 403);
      const __token = (() => {
        try {
          const o = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "remote.json"), "utf-8"));
          if (o && o.token) return String(o.token);
        } catch {}
        const t = crypto.randomBytes(16).toString("hex");
        try {
          fs.mkdirSync(DATA_DIR, { recursive: true });
          fs.writeFileSync(path.join(DATA_DIR, "remote.json"), JSON.stringify({ token: t }));
        } catch {}
        return t;
      })();
      const __lan = (() => {
        const ifs = require("os").networkInterfaces();
        for (const list of Object.values(ifs)) for (const i of list) if (i.family === "IPv4" && !i.internal) return i.address;
        return "127.0.0.1";
      })();
      // v16.3.4：与 /api/settings 一致——hasDb 优先，jsondb 模式读库而不是遗留 settings.json
      const __st = (() => {
        if (hasDb) { const m = Object.fromEntries(allSettings().map((r) => [r.key, r.value])); return { model: m.model || "" } }
        try { return loadJson("settings.json") || {} } catch { return {} }
      })();
      return json(res, { ip: __lan, port: PORT, token: __token, url: `http://${__lan}:${PORT}/remote.html?t=${__token}`, model: __st.model || "" });
    }
    if (url.pathname === "/api/remote/rotate" && req.method === "POST") {
      if (!__trulyLocal) return json(res, { error: "仅限本机" }, 403);
      const t = crypto.randomBytes(16).toString("hex");
      try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        fs.writeFileSync(path.join(DATA_DIR, "remote.json"), JSON.stringify({ token: t, rotated_at: new Date().toISOString() }));
      } catch (e) { return json(res, { error: e.message }, 500); }
      return json(res, { ok: true, token: t });
    }
    if (url.pathname === "/api/remote/tools" && req.method === "GET") {
      try {
        const all = JSON.parse(fs.readFileSync(path.join(__dirname, "src", "shared", "builtin-tools.json"), "utf-8"));
        return json(res, { tools: all });
      } catch (e) { return json(res, { tools: [], error: e.message }, 500); }
    }
    if (url.pathname === "/api/remote/session" && req.method === "GET") {
      // v16.3.4：与 /api/settings 一致（hasDb 优先，jsondb 模式读库）
      const __m = (() => {
        if (hasDb) { const m = Object.fromEntries(allSettings().map((r) => [r.key, r.value])); return m.model || "" }
        try { return (loadJson("settings.json") || {}).model || "" } catch { return "" }
      })()
      return json(res, { model: __m, agent: "巨天agent" });
    }

    // ═══ 多设备互联（v18.8）：局域网发现 + 短码配对 + cloudflared 隧道 ═══
    // 门卫分层（见文件头部 DEVICES_PUBLIC_APIS 注释）：
    //   · info / pair / tunnel status —— 公开（免 token），只含非敏感数据
    //   · pair-code / history / tunnel start|stop —— 要令牌：App 窗口
    //     （webRequest 注入的 X-App-Token 或 Cookie）或已配对设备（X-Remote-Token / ?t=）
    //   · 非本机请求若不属于公开路径，早在上方远程门卫处就已要求令牌
    if (DEVICES_HUB && (url.pathname.indexOf("/api/devices/") === 0 || url.pathname.indexOf("/api/terminal/") === 0)) {
      const DH = DEVICES_HUB.getDevicesHub();
      if (!DH && url.pathname.indexOf("/api/devices/") === 0) return json(res, { error: "设备中心尚未就绪" }, 503);
      const __devIp = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
      const __devUa = String(req.headers["user-agent"] || "").slice(0, 200);
      // 设备管理端点鉴权：App 窗口令牌（X-App-Token / HttpOnly Cookie）或已配对
      // 设备的远程令牌。独立调试模式（未注入 APP_UI_TOKEN）与本机程序放行，
      // 与全服务其余端点的 loopback 口径一致。
      const __devAuthed = () => {
        if (APP_UI_ONLY) {
          if (String(req.headers["x-app-token"] || "") === APP_UI_TOKEN) return true;
          const __ck = String(req.headers.cookie || "");
          if (__ck.split(/;\s*/).some((c) => c === `${UI_COOKIE}=${APP_UI_TOKEN}`)) return true;
        }
        const __sup = url.searchParams.get("t") || String(req.headers["x-remote-token"] || "");
        if (__sup && __sup === deviceRemoteToken()) return true;
        return !APP_UI_ONLY && __trulyLocal;
      };

      if (url.pathname === "/api/devices/info" && req.method === "GET") {
        return json(res, DH.info());
      }
      if (url.pathname === "/api/devices/pair" && req.method === "POST") {
        // 免 token 端点：门卫只过了 Origin/限速这一层，码本身的状态机在 hub 里
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch { return json(res, { success: false, error: "请求体不合法" }, 400); }
        // v18.9.1 自动组网：双端都开「自动组网」时免码互信。约束：仅限同一局域网
        // 的私有网段来源（远程门卫已限 LAN/隧道）+ 双方开关均开。默认关闭，面板可开。
        if (d.auto === true) {
          // 自动组网按设计仅限局域网：proxy-pair 是 A→B 直连（Host 为 B 的 LAN IP），
          // 而经 cloudflared 隧道进来的请求 Host 是 *.trycloudflare.com，代表的是
          // 公网外部设备（即便 socket 来自回环）。此前只检查本机开关，隧道上的
          // 外部设备只要知道 URL 就能凭 auto=true 免码拿到 token——补这一道来源
          // 校验，如实落实「仅限同网段」的约束（不影响局域网正常自动组网）。
          if (isTunnelHost(req.headers.host)) return json(res, { success: false, error: "自动组网仅限局域网" }, 403);
          const cfgFile = path.join(DATA_DIR, "devices_settings.json");
          let cfg: Record<string, unknown> = {};
          try { cfg = JSON.parse(fs.readFileSync(cfgFile, "utf-8")); } catch {}
          if (cfg.autopair !== true) return json(res, { success: false, error: "对方未开启自动组网" }, 403);
          const name = String(d.name || "").slice(0, 60) || "unknown-device";
          return jsonRaw(res, { success: true, token: deviceRemoteToken(), name: os.hostname() });
        }
        const r = DH.pair(String(d.code || ""), { ip: __devIp, ua: __devUa, deviceName: String(d.name || "") });
        if (!r.ok) return json(res, { success: false, token: undefined, error: r.error, ...(r.retryAfterMs != null ? { retryAfterMs: r.retryAfterMs } : {}) }, r.status);
        // 注意必须走 jsonRaw：json() 的 maskSecrets 会把 token 键打码
        // （打码后的 token 手机端无法使用），备份导出口同款处理。
        // 本响应只在码校验成功（一次性消费）后出现。
        return jsonRaw(res, { success: true, token: r.token, name: r.name });
      }
      if (url.pathname === "/api/devices/pair-code" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        const r = DH.createPairCode();
        return json(res, { code: r.code, expiresAt: new Date(r.expiresAt).toISOString(), ttlMs: r.expiresAt - r.createdAt, qr: r.qr });
      }
      if (url.pathname === "/api/devices/history" && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        return json(res, { items: DH.pairHistory() });
      }
      if (url.pathname === "/api/devices/tunnel/status" && req.method === "GET") {
        return json(res, DH.tunnelStatus());
      }
      if (url.pathname === "/api/devices/tunnel/start" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        const r = await DH.tunnelStart();
        return json(res, r, r.success ? 200 : 400);
      }
      if (url.pathname === "/api/devices/tunnel/stop" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        return json(res, DH.tunnelStop());
      }
      if (url.pathname === "/api/devices/mdns/toggle" && req.method === "POST") {
        // 面板开关：{enabled:boolean}，不传则取反
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch {}
        const want = typeof d.enabled === "boolean" ? d.enabled : !DH.info().mdns.running;
        let r: { error?: string } = {};
        if (want) { r = DH.startMdns(); } else { DH.stopMdns(); }
        return json(res, { running: !!DH.info().mdns.running, ...(r && (r as { error?: string }).error ? { error: (r as { error?: string }).error } : {}) });
      }

      // GET /api/devices/vnc/status（v18.9.0）：探测本机 VNC 服务（远程桌面前提）
      // 1 秒内 TCP 握手 127.0.0.1:VNC_PORT 成功即 open。无敏感信息但需令牌（拓扑信息）。
      if (url.pathname === "/api/devices/vnc/status" && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        const __vncPort = parseInt(process.env.VNC_PORT || "5900", 10) || 5900;
        const NET_S = require("net");
        const open = await new Promise<boolean>((resolve) => {
          const s = NET_S.connect({ host: "127.0.0.1", port: __vncPort });
          const done = (v: boolean) => { try { s.destroy() } catch {}; resolve(v); };
          s.setTimeout(1000, () => done(false));
          s.once("connect", () => done(true));
          s.once("error", () => done(false));
        });
        return json(res, { open, port: __vncPort });
      }

      // POST /api/devices/vnc/setup（v18.9.1）：VNC 全自动配置——用户输入本机管理密码，
      // macOS 用 sudo kickstart 一次性开启屏幕共享+设置 VNC legacy 密码并重启代理。
      // 密码经 stdin 直传 sudo -S，不落盘、不回传、不进日志。
      if (url.pathname === "/api/devices/vnc/setup" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        if (process.platform !== "darwin") {
          const hint = process.platform === "win32"
            ? "Windows 请安装 TigerVNC Server（winget install TigerVNC.TigerVNC），以 VNC Service 模式运行并设置密码，面板探测会自动变绿。"
            : "Linux 请安装并启动 x0vncserver 或 tigervnc（对已有 X 会话共享），端口 5900。";
          return json(res, { success: false, error: "当前平台暂不支持全自动配置", hint, platform: process.platform });
        }
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch {}
        const adminPw = String(d.adminPassword || "");
        const vncPw = String(d.vncPassword || d.adminPassword || "");
        if (!adminPw) return json(res, { success: false, error: "缺少管理密码" }, 400);
        const KICKSTART = "/System/Library/CoreServices/RemoteManagement/ARDAgent.app/Contents/Resources/kickstart";
        // v18.9.6：低版本/精简 macOS 可能没有 kickstart 工具——前置检查给明确
        // 降级指引，而不是让 sudo 抛出不可读的「No such file」。
        if (!fs.existsSync(KICKSTART)) {
          return json(res, {
            success: false,
            error: "当前 macOS 缺少屏幕共享配置工具（kickstart），无法一键配置",
            hint: "请手动开启：系统偏好设置 → 共享 → 屏幕共享（勾选后即可用管理密码作为 VNC 密码连接）。",
          });
        }
        // 进程内独占：kickstart -restart 是全局操作，并发调用会互相重启代理/覆盖密码。
        // try/finally 保证每个 return 与抛错路径都释放锁。
        if (__vncSetupBusy) return json(res, { success: false, error: "VNC 配置正在进行中，请稍后再试" }, 409);
        __vncSetupBusy = true;
        try {
        const sudoRun = (args: string[], pw: string) => new Promise<{ code: number; err: string }>((resolve) => {
          const p = cp.spawn("sudo", ["-S", "-p", "", KICKSTART, ...args], { stdio: ["pipe", "pipe", "pipe"] });
          let err = "";
          let settled = false;
          let killTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = (code: number) => {
            if (settled) return;
            settled = true;
            if (killTimer) clearTimeout(killTimer); // 进程已结束，撤掉兜底 kill 定时器
            resolve({ code, err });
          };
          p.stderr.on("data", (c) => { err += String(c); });
          // spawn 失败（sudo 不存在/权限异常）会发 'error'——无监听器是未处理异常，
          // 独立模式会打挂整个 serve。按非 0 退出处理并 resolve，绝不遗留悬挂 Promise。
          p.on("error", (e) => { err += String((e && e.message) || e); finish(1); });
          p.on("close", (code) => finish(code || 0));
          try { p.stdin.write(pw + "\n"); p.stdin.end(); } catch {}
          killTimer = setTimeout(() => { try { p.kill("SIGKILL") } catch {} }, 30000);
        });
        const step1 = await sudoRun(["-activate", "-configure", "-access", "-on", "-restart", "-agent", "-privs", "-all"], adminPw);
        if (step1.code !== 0) return json(res, { success: false, error: "开启屏幕共享失败：管理密码错误或权限被组策略限制", detail: step1.err.slice(0, 200) });
        const step2 = await sudoRun(["-configure", "-clientopts", "-setvnclegacy", "-vnclegacy", "yes", "-setvncpw", "-vncpw", vncPw], adminPw);
        // v18.9.6：老版本 macOS 的 kickstart 可能不支持 -setvnclegacy/-vncpw——
        // 屏幕共享已经开启（step1 成功）即为部分成功，软降级让用户在系统偏好设置
        // 里手动设 VNC 密码，而不是把整个配置判失败。
        const step2Warn = step2.code !== 0
          ? "屏幕共享已开启，但 VNC 密码自动设置未成功（老版本 macOS 可能不支持该参数）。请在「系统偏好设置 → 共享 → 屏幕共享 → 计算机访问」中手动设置密码。"
          : "";
        // 探测端口就绪（kickstart -restart 后代理需要几秒）
        // v18.9.6：与 vnc/status、WS 桥口径一致——尊重 VNC_PORT 环境变量
        const NET_S = require("net");
        const SETUP_VNC_PORT = parseInt(process.env.VNC_PORT || "5900", 10) || 5900;
        let __open = false;
        for (let i = 0; i < 10 && !__open; i++) {
          await new Promise((r) => setTimeout(r, 800));
          __open = await new Promise<boolean>((resolve) => {
            const s = NET_S.connect({ host: "127.0.0.1", port: SETUP_VNC_PORT });
            const done = (v: boolean) => { try { s.destroy() } catch {}; resolve(v); };
            s.setTimeout(800, () => done(false));
            s.once("connect", () => done(true));
            s.once("error", () => done(false));
          });
        }
        return json(res, {
          success: __open,
          open: __open,
          warning: step2Warn || undefined,
          error: __open ? undefined : "已执行配置但 5900 未在 8 秒内就绪（可稍后在面板重探）",
        });
        } finally {
          __vncSetupBusy = false;
        }
      }

      // ─── 文件互传（v18.9.1）：设备 ⇄ 主机，收件箱落在 DATA_DIR/shared/ ───
      // POST {name,b64}（≤120MB）上传；GET 列表；GET /:id/download 流式下载（手机浏览器
      // <a> 直下，?t= token 支持）；DELETE 删除。文件名清洗防路径穿越。
      if (url.pathname === "/api/devices/files" && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        const dir = path.join(DATA_DIR, "shared");
        const items: { id: string; name: string; size: number; ts: number }[] = [];
        try {
          for (const f of fs.readdirSync(dir)) {
            if (f.startsWith(".")) continue;
            const st = fs.statSync(path.join(dir, f));
            if (!st.isFile()) continue;
            const name = f.replace(/^[a-z0-9]+-/, "");
            items.push({ id: f, name, size: st.size, ts: st.mtimeMs });
          }
        } catch {}
        items.sort((a, b) => b.ts - a.ts);
        return json(res, { items: items.slice(0, 200) });
      }
      if (url.pathname === "/api/devices/files" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch {}
        const rawName = String(d.name || "file").replace(/[/\\\0]/g, "_").slice(0, 120);
        const b64 = String(d.b64 || "");
        const size = Math.floor(b64.length * 0.75);
        if (!rawName || !b64) return json(res, { error: "缺少 name/b64" }, 400);
        if (size > 120 * 1024 * 1024) return json(res, { error: "单文件上限 120MB" }, 413);
        const dir = path.join(DATA_DIR, "shared");
        try { fs.mkdirSync(dir, { recursive: true }) } catch {}
        const id = Date.now().toString(36) + "-" + rawName.replace(/\s+/g, "_");
        try { fs.writeFileSync(path.join(dir, id), Buffer.from(b64, "base64")); } catch (e) { return json(res, { error: String((e as Error).message || e) }, 500); }
        return json(res, { success: true, id, name: rawName, size });
      }
      if (/^\/api\/devices\/files\/[^/]+\/download$/.test(url.pathname) && req.method === "GET") {
        const fid = decodeURIComponent(url.pathname.split("/")[4] || "");
        const safe = fid.replace(/[/\\\0]/g, "_");
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        const fp = path.join(DATA_DIR, "shared", safe);
        if (!safe || safe.startsWith(".") || !fs.existsSync(fp) || !fs.statSync(fp).isFile()) return json(res, { error: "文件不存在" }, 404);
        const name = safe.replace(/^[a-z0-9]+-/, "");
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": fs.statSync(fp).size,
          "Content-Disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(name),
        });
        // 安全修复：existsSync/statSync 到 createReadStream 之间有 TOCTOU 窗口
        // （文件可能被并发 DELETE），且读流本身可能 EIO。无 error 监听器的流
        // 抛 'error' 会变成未处理异常，独立模式直接打挂整个 serve 进程。
        const __dl = fs.createReadStream(fp);
        __dl.on("error", () => { try { res.destroy() } catch {} });
        __dl.pipe(res);
        return;
      }
      if (/^\/api\/devices\/files\/[^/]+$/.test(url.pathname) && req.method === "DELETE") {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        const fid = decodeURIComponent(url.pathname.split("/")[4] || "");
        const safe = fid.replace(/[/\\\0]/g, "_");
        try { fs.rmSync(path.join(DATA_DIR, "shared", safe), { force: true }); } catch {}
        return json(res, { ok: true });
      }

      // 自动组网开关（v18.9.1）：开启后同网段巨天实例可免输码互信（双方都开启才生效）
      if (url.pathname === "/api/devices/autopair" && (req.method === "GET" || req.method === "POST")) {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        const cfgFile = path.join(DATA_DIR, "devices_settings.json");
        const cfg = (() => { try { return JSON.parse(fs.readFileSync(cfgFile, "utf-8")); } catch { return {} as Record<string, unknown>; } })();
        if (req.method === "POST") {
          let d: Record<string, unknown> = {};
          try { d = await body(req); } catch {}
          if (typeof d.enabled === "boolean") {
            cfg.autopair = d.enabled;
            try { fs.writeFileSync(cfgFile, JSON.stringify(cfg)); } catch {}
          }
        }
        return json(res, { enabled: cfg.autopair === true });
      }

      // ─── 终端远程（v18.9.1）：会话式真终端——script 造 PTY（零原生依赖）+ SSE 流 ───
      // 上限 4 会话、30 分钟空闲自动回收；xterm 前端经 /write 写 stdin、/stream 读增量。
      // 终端=已配对设备的最高权限功能（等同 VNC），门卫同 __devAuthed 口径。
      // ─── 终端远程（v18.9.1）：会话内核在 terminalHub.cjs（旁加载，同 DEVICES_HUB）───
      // 终端=已配对设备的最高权限功能（等同 VNC），门卫同 __devAuthed 口径。
      if (url.pathname === "/api/terminal/session" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        if (!TERMINAL_HUB) return json(res, { error: "终端模块不可用" }, 500);
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch {}
        const cwd = safeCwd(String(d.cwd || ""));
        if (TERMINAL_HUB.terminalSessions().length >= 4) return json(res, { error: "终端会话已达上限（4）" }, 409);
        // 全平台：Windows 走 powershell；POSIX（含安卓 sh）走 wrapper→sh
        // 第 4 个参数让内核侧原子复核上限（防御未来在检查与 spawn 之间引入 await 的竞态）
        const sess = TERMINAL_HUB.spawnTerminalSession(cwd, DATA_DIR, process.platform, 4);
        if (!sess) return json(res, { error: "终端会话已达上限（4）" }, 409);
        return json(res, { success: true, id: sess.id, cwd });
      }
      if (url.pathname === "/api/terminal/list" && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        if (!TERMINAL_HUB) return json(res, { items: [] });
        return json(res, { items: TERMINAL_HUB.terminalSessions().map((s: { id: string; cwd: string; lastAt: number; closed: boolean }) => ({ id: s.id, cwd: s.cwd, created: s.lastAt, closed: s.closed })) });
      }
      if (/^\/api\/terminal\/[^/]+\/stream$/.test(url.pathname) && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        if (!TERMINAL_HUB) return json(res, { error: "终端模块不可用" }, 500);
        const tid = decodeURIComponent(url.pathname.split("/")[3] || "");
        const sess = TERMINAL_HUB.getTerminalSession(tid);
        if (!sess) return json(res, { error: "会话不存在" }, 404);
        const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
        });
        if (offset < sess.buf.length) { try { res.write("data: " + JSON.stringify({ type: "data", offset: sess.buf.length, chunk: sess.buf.slice(offset) }) + "\n\n") } catch {} }
        if (sess.closed) { try { res.write("data: " + JSON.stringify({ type: "exit" }) + "\n\n") } catch {} }
        sess.streams.add(res);
        const __hbT = setInterval(() => { try { res.write(": ping\n\n") } catch {} }, 15000);
        req.on("close", () => { clearInterval(__hbT); sess.streams.delete(res); });
        return;
      }
      if (/^\/api\/terminal\/[^/]+\/write$/.test(url.pathname) && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        if (!TERMINAL_HUB) return json(res, { error: "终端模块不可用" }, 500);
        const tid = decodeURIComponent(url.pathname.split("/")[3] || "");
        const sess = TERMINAL_HUB.getTerminalSession(tid);
        if (!sess) return json(res, { error: "会话不存在" }, 404);
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch {}
        if (!TERMINAL_HUB.writeTerminalSession(sess, String(d.data || ""))) return json(res, { error: "会话已结束" }, 409);
        return json(res, { success: true });
      }
      if (/^\/api\/terminal\/[^/]+$/.test(url.pathname) && req.method === "DELETE") {
        if (!__devAuthed()) return json(res, { error: "未授权" }, 401);
        if (!TERMINAL_HUB) return json(res, { error: "终端模块不可用" }, 500);
        const tid = decodeURIComponent(url.pathname.split("/")[3] || "");
        if (!TERMINAL_HUB.killTerminalSession(tid)) return json(res, { error: "会话不存在" }, 404);
        return json(res, { ok: true });
      }

      // ═══ 电脑之间的对等互联（v18.9）：互发现 + 互联清单 + 输码接入 ═══
      // 全部要令牌（不进 DEVICES_PUBLIC_APIS）：发现结果与清单都是网络拓扑信息，
      // 对外暴露面收敛到「本机 App 窗口 + 已配对设备」。token 门卫同上方 __devAuthed。
      // 桌面 A ←→ 桌面 B 的闭环：
      //   B 面板生成二维码/链接（#/pair?host=..&port=..&code=..，已有）→
      //   A 面板输码（或扫 B 的码）→ 调 A 自己 serve 的 /api/devices/peers/proxy-pair →
      //   A 的 serve 后端向 B 的 /api/devices/pair 发起 server-to-server 配对
      //   （无 CORS、Node 请求无 Origin 头）→ 拿到 B 的 remote token 存进 peers.json。
      if (url.pathname === "/api/devices/discover" && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        return json(res, { items: DH.discoverList() });
      }
      if (url.pathname === "/api/devices/peers" && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        return json(res, { items: DH.peersList() });
      }
      if (url.pathname === "/api/devices/peers" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch { return json(res, { error: "请求体不合法" }, 400); }
        const r = DH.peersAdd(d);
        if (!r.ok) return json(res, { error: r.error }, r.status);
        // 出参不含 token（peerPublic 已剥），走 json() 安全
        return json(res, { peer: r.peer, created: r.created }, r.created ? 201 : 200);
      }
      // 注意：proxy-pair 必须排在 :id 路由之前（否则 "proxy-pair" 会被当成 id）
      if (url.pathname === "/api/devices/peers/proxy-pair" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        let d: Record<string, unknown> = {};
        try { d = await body(req); } catch { return json(res, { error: "请求体不合法" }, 400); }
        const r = await DH.proxyPair(d);
        if (!r.ok) return json(res, { success: false, error: r.error, ...(r.retryAfterMs != null ? { retryAfterMs: r.retryAfterMs } : {}) }, r.status);
        return json(res, { success: true, peer: r.peer });
      }
      const __peerM = url.pathname.match(/^\/api\/devices\/peers\/([^/]+)\/(check|url)$/);
      if (__peerM && __peerM[2] === "check" && req.method === "POST") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        const r = await DH.peersCheck(decodeURIComponent(__peerM[1]));
        return json(res, r, 200);
      }
      if (__peerM && __peerM[2] === "url" && req.method === "GET") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        const r = DH.peerUrlById(decodeURIComponent(__peerM[1]));
        if (!r.ok) return json(res, { error: r.error }, 404);
        return json(res, { url: r.url });
      }
      if (!__peerM && /^\/api\/devices\/peers\/[^/]+$/.test(url.pathname) && req.method === "DELETE") {
        if (!__devAuthed()) return json(res, { error: "未授权：需要 App 令牌或已配对设备令牌" }, 401);
        const r = DH.peersDelete(decodeURIComponent(url.pathname.slice("/api/devices/peers/".length)));
        return r.ok ? json(res, { ok: true }) : json(res, { error: "互联设备不存在" }, 404);
      }
    }

    // ─── 会话/消息/记忆 — 统一 SQLite（ly-next 单一数据源）───
    // ═══ /api/missions —— 长任务跨会话编排（v18.4.0） ═══
    if (url.pathname === "/api/missions" && req.method === "GET") {
      if (!MISSION_TRACKER) return json(res, { error: "任务追踪模块不可用" }, 500);
      const status = url.searchParams.get("status");
      return json(res, { items: status ? MISSION_TRACKER.list(status) : MISSION_TRACKER.list(), stats: MISSION_TRACKER.stats() });
    }
    if (url.pathname === "/api/missions" && req.method === "POST") {
      if (!MISSION_TRACKER) return json(res, { error: "任务追踪模块不可用" }, 500);
      const d = await body(req);
      const goal = String(d.goal || "").trim();
      if (!goal) return json(res, { error: "缺少 goal" }, 400);
      const m = MISSION_TRACKER.create(goal, {
        project: String(d.project || ""),
        maxRounds: Math.max(3, Math.min(100, Number(d.maxRounds) || 20)),
      });
      // 可选：初始里程碑列表（一次建好计划）
      if (Array.isArray(d.milestones)) for (const t of d.milestones.slice(0, 20)) MISSION_TRACKER.addMilestone(m.id, String(t).slice(0, 200));
      return json(res, { mission: m }, 201);
    }
    if (url.pathname.startsWith("/api/missions/") && req.method === "GET") {
      if (!MISSION_TRACKER) return json(res, { error: "任务追踪模块不可用" }, 500);
      const id = decodeURIComponent(url.pathname.slice("/api/missions/".length));
      const m = MISSION_TRACKER.get(id);
      return m ? json(res, { mission: m, summary: MISSION_TRACKER.summary(id) }) : json(res, { error: "任务不存在" }, 404);
    }
    if (url.pathname.startsWith("/api/missions/") && req.method === "PUT") {
      if (!MISSION_TRACKER) return json(res, { error: "任务追踪模块不可用" }, 500);
      const id = decodeURIComponent(url.pathname.slice("/api/missions/".length));
      const d = await body(req);
      const action = String(d.action || "");
      try {
        if (action === "link_session") MISSION_TRACKER.linkSession(id, String(d.sessionId || ""));
        else if (action === "add_milestone") MISSION_TRACKER.addMilestone(id, String(d.title || ""));
        else if (action === "mark_milestone") MISSION_TRACKER.markMilestone(id, String(d.milestoneId || ""), String(d.status || "done"), String(d.note || ""));
        else if (action === "advance") {
          const ev = d.evaluation || {};
          const r = MISSION_TRACKER.advance(id, String(d.sessionId || ""), {
            done: !!ev.done, note: String(ev.note || ""), ok: ev.ok !== false,
          });
          return json(res, { ...r, summary: MISSION_TRACKER.summary(id) });
        }
        else if (action === "pause") MISSION_TRACKER.pause(id, String(d.reason || ""));
        else if (action === "resume") MISSION_TRACKER.resume(id);
        else if (action === "complete") MISSION_TRACKER.complete(id, String(d.note || ""));
        else if (action === "cancel") MISSION_TRACKER.cancel(id, String(d.reason || ""));
        else return json(res, { error: "未知 action" }, 400);
        return json(res, { mission: MISSION_TRACKER.get(id), summary: MISSION_TRACKER.summary(id) });
      } catch (e) { return json(res, { error: String(e.message || e) }, 400); }
    }

    // GET /api/sessions/:id/live —— 跨设备接力订阅端（v18.9.0，SSE）
    // 发起端 /api/agent/run 的流式事件经 __liveFanRaw fan-out 到这里。
    // 门卫：远程门卫已校验配对 token（/api/* 口径）；本机 Electron 走 X-App-Token。
    if (req.method === "GET" && /^\/api\/sessions\/[^/]+\/live$/.test(url.pathname)) {
      const __sid = decodeURIComponent(url.pathname.split("/")[3] || "");
      if (!__sid) return json(res, { error: "缺少会话 id" }, 400);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      });
      let set = __liveSubs.get(__sid);
      if (!set) { set = new Set(); __liveSubs.set(__sid, set); }
      set.add(res);
      try { res.write("data: " + JSON.stringify({ type: "live-joined", sid: __sid }) + "\n\n") } catch {}
      const __hb = setInterval(() => { try { res.write(": ping\n\n") } catch {} }, 15000);
      req.on("close", () => {
        clearInterval(__hb);
        const s = __liveSubs.get(__sid);
        if (s) { s.delete(res); if (s.size === 0) __liveSubs.delete(__sid); }
      });
      return;
    }

    // GET /api/sessions
    if (url.pathname === "/api/sessions" && req.method === "GET") {
      if (hasDb) { try { return json(res, db.listSessions()); } catch {} }
      return json(res, loadJson("sessions.json").items || []);
    }
    // GET /api/search?q=关键词&limit=40 —— 全局全文搜索（会话标题 + 消息正文，带上下文摘要）
    if (url.pathname === "/api/search" && req.method === "GET") {
      const q = String(url.searchParams.get("q") || "").trim();
      const limit = Math.max(1, Math.min(80, parseInt(url.searchParams.get("limit") || "40", 10) || 40));
      if (!q) return json(res, { q, sessions: [], messages: [] });
      const needle = q.toLowerCase();
      try {
        // 1) 标题命中（会话列表本身就是轻量的，直接内存过滤，保证即时反馈）
        const sessions = sharedDb
          ? (() => { try { return db.listSessions(); } catch { return [] } })()
          : (loadJson("sessions.json").items || []);
        const titleHits = sessions
          .filter(s => String(s.title || "").toLowerCase().includes(needle))
          .slice(0, 8)
          .map(s => ({ id: s.id, title: s.title, updated_at: s.updated_at }));

        // 2) 正文命中：SQLite 走 LIKE；JSON 回落则逐文件扫描
        let msgHits = [];
        if (hasDb) {
          try {
            const like = "%" + q.replace(/[%_]/g, (m) => "\\" + m) + "%";
            const rows = db.db.prepare(
              `SELECT m.id, m.session_id, m.role, m.content, m.created_at, s.title AS session_title
                 FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
                WHERE m.content LIKE ? ESCAPE '\\' AND m.content <> ''
                ORDER BY m.created_at DESC LIMIT ?`
            ).all(like, limit * 4);
            msgHits = rows.map(r => ({ ...r, snippet: snippetAround(r.content, q) }))
              .filter(r => r.content.toLowerCase().includes(needle))
              .slice(0, limit);
          } catch {}
        }
        if (!sharedDb || msgHits.length === 0) {
          const files = fs.readdirSync(DATA_DIR).filter(f => f.startsWith("messages_") && f.endsWith(".json"));
          const titles = new Map(sessions.map(s => [s.id, s.title]));
          const collected = [];
          for (const f of files) {
            const sid = f.slice("messages_".length, -".json".length);
            for (const m of (loadJson(f).items || [])) {
              const c = String(m.content || "");
              if (c && c.toLowerCase().includes(needle)) {
                collected.push({ id: m.id, session_id: sid, role: m.role, content: c, created_at: m.created_at, session_title: titles.get(sid) || "新对话", snippet: snippetAround(c, q) });
              }
            }
          }
          collected.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
          msgHits = collected.slice(0, limit);
        }
        return json(res, { q, sessions: titleHits, messages: msgHits });
      } catch (e) {
        return json(res, { q, sessions: [], messages: [], error: String(e?.message || e) });
      }
    }
    // POST /api/sessions
    // 会话分叉（v12.1）：把某个会话从指定消息处复制成新会话，
    // 原会话保持不变。用于"保留原方案的同时试另一条路"。
    if (url.pathname === "/api/sessions/branch" && req.method === "POST") {
      try {
        if (!hasDb) return json(res, { error: "本地数据库不可用" }, 503);
        const b = await body(req);
        const sourceId = String(b.sourceId || "");
        const atMessageId = String(b.atMessageId || "");
        if (!sourceId) return json(res, { error: "缺少 sourceId" }, 400);
        const msgs = db.getMessages(sourceId) || [];
        if (!msgs.length) return json(res, { error: "原会话没有消息" }, 400);
        // 找到分叉点：找不到就取全部（比直接报错更宽容）
        let cut = msgs.length;
        if (atMessageId) {
          const i = msgs.findIndex((m) => m.id === atMessageId);
          if (i >= 0) cut = i + 1;
        }
        const picked = msgs.slice(0, cut);
        const newId = db.genId();
        db.createSession(newId, String(b.title || "分支会话"));
        for (const m of picked) {
          db.addMessage(db.genId(), newId, m.role, m.content || "",
            m.thinking || "",
            typeof m.tool_calls === "string" ? m.tool_calls : JSON.stringify(m.tool_calls || []),
            m.tool_call_id || "");
        }
        return json(res, { ok: true, sessionId: newId, copied: picked.length });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/sessions/merge" && req.method === "POST") {
      try {
        if (!hasDb) return json(res, { error: "本地数据库不可用" }, 503);
        const b = await body(req);
        const targetId = String(b.targetId || "");
        const sourceId = String(b.sourceId || "");
        if (!targetId || !sourceId || targetId === sourceId) return json(res, { error: "参数不合法" }, 400);
        // merge 目标校验（v14.9）：目标被删时直接报错，不产生孤儿消息行
        const allSessions = db.listSessions() || [];
        if (!allSessions.some((x) => x.id === targetId)) return json(res, { error: "目标会话不存在" }, 404);
        if (!allSessions.some((x) => x.id === sourceId)) return json(res, { error: "源会话不存在" }, 404);
        const msgs = db.getMessages(sourceId) || [];
        for (const m of msgs) {
          db.addMessage(db.genId(), targetId, m.role, m.content || "",
            m.thinking || "",
            typeof m.tool_calls === "string" ? m.tool_calls : JSON.stringify(m.tool_calls || []),
            m.tool_call_id || "");
        }
        // bump updated_at：侧栏排序按最近活动，合并后目标应浮上来
        try { db.updateSession(targetId, { updated_at: new Date().toISOString() }); } catch { /* 字段不存在时忽略 */ }
        return json(res, { ok: true, merged: msgs.length });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/sessions" && req.method === "POST") {
      const s = await body(req);
      if (hasDb) {
        try { return json(res, db.createSession(s.id || db.genId(), s.title || "新对话", s.project || "")); } catch {}
      }
      const sessions = loadJson("sessions.json");
      if (!sessions.items) sessions.items = [];
      sessions.items.unshift({ id: s.id, title: s.title || "新对话", project: s.project || "", created_at: s.created_at || (new Date()).toISOString(), updated_at: s.updated_at || (new Date()).toISOString() });
      saveJson("sessions.json", sessions);
      return json(res, sessions.items[0]);
    }
    // DELETE /api/sessions/:id
    if (url.pathname.startsWith("/api/sessions/") && req.method === "DELETE" && !url.pathname.includes("/messages")) {
      const sid = url.pathname.split("/")[3];
      if (hasDb) { try { db.deleteSession(sid); return json(res, { ok: true }); } catch {} }
      const sessions = loadJson("sessions.json");
      if (sessions.items) sessions.items = sessions.items.filter((x) => x.id !== sid);
      saveJson("sessions.json", sessions);
      return json(res, { ok: true });
    }
    // PUT /api/sessions/:id
    if (url.pathname.startsWith("/api/sessions/") && req.method === "PUT" && !url.pathname.includes("/messages")) {
      const sid = url.pathname.split("/")[3];
      const patch = await body(req);
      if (hasDb) {
        try {
          db.updateSession(sid, { title: patch.title, project: patch.project, updated_at: typeof patch.updated_at === "number" ? patch.updated_at : Date.now() });
          return json(res, db.getSession(sid) || { ok: true });
        } catch {}
      }
      const sessions = loadJson("sessions.json");
      if (sessions.items) {
        const idx = sessions.items.findIndex((x) => x.id === sid);
        if (idx >= 0) Object.assign(sessions.items[idx], patch);
        saveJson("sessions.json", sessions);
      }
      return json(res, { ok: true });
    }

    // GET/POST /api/sessions/:id/messages
    const msgMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (msgMatch) {
      const sid = msgMatch[1];
      if (req.method === "GET") {
        if (hasDb) { try { return json(res, db.getMessages(sid)); } catch {} }
        return json(res, loadJson(`messages_${sid}.json`).items || []);
      }
      if (req.method === "POST") {
        const m = await body(req);
        if (hasDb) {
          try {
            db.addMessage(m.id || db.genId(), sid, m.role, m.content || "", m.thinking || "", typeof m.tool_calls === "string" ? m.tool_calls : JSON.stringify(m.tool_calls || []), m.tool_call_id || "", typeof m.swarm === "string" ? m.swarm : undefined);
            return json(res, db.getMessages(sid).slice(-1)[0]);
          } catch {}
        }
        const msgs = loadJson(`messages_${sid}.json`);
        if (!msgs.items) msgs.items = [];
        msgs.items.push({ id: m.id, session_id: sid, role: m.role, content: m.content, tool_calls: m.tool_calls || "[]", thinking: m.thinking || "", created_at: m.created_at || (new Date()).toISOString() });
        saveJson(`messages_${sid}.json`, msgs);
        return json(res, msgs.items[msgs.items.length - 1]);
      }
    }
    // DELETE /api/sessions/:sid/messages/after/:msgId
    const afterMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/messages\/after\/([^/]+)$/);
    if (afterMatch && req.method === "DELETE") {
      const [, sid, msgId] = afterMatch;
      if (hasDb) {
        try {
          const anchor = db.db.prepare("SELECT created_at FROM messages WHERE id = ?").get(msgId);
          if (anchor) db.db.prepare("DELETE FROM messages WHERE session_id = ? AND created_at > ?").run(sid, anchor.created_at);
          return json(res, { ok: true });
        } catch {}
      }
      const msgs = loadJson(`messages_${sid}.json`);
      if (msgs.items) {
        const idx = msgs.items.findIndex((x) => x.id === msgId);
        if (idx >= 0) msgs.items = msgs.items.slice(0, idx + 1);
      }
      saveJson(`messages_${sid}.json`, msgs);
      return json(res, { ok: true });
    }
    // PUT /api/messages/:id
    const msgSingleMatch = url.pathname.match(/^\/api\/messages\/([^/]+)$/);
    if (msgSingleMatch && req.method === "PUT") {
      const msgId = msgSingleMatch[1];
      const patch = await body(req);
      if (hasDb) {
        try {
          db.updateMessage(msgId, { content: patch.content, thinking: patch.thinking, tool_calls: typeof patch.tool_calls === "string" ? patch.tool_calls : undefined, swarm: typeof patch.swarm === "string" ? patch.swarm : undefined, variants: typeof patch.variants === "string" ? patch.variants : undefined });
          return json(res, { ok: true });
        } catch {}
      }
      const allFiles = fs.readdirSync(DATA_DIR).filter((f) => f.startsWith("messages_"));
      for (const f of allFiles) {
        const msgs = loadJson(f);
        if (msgs.items) {
          const idx = msgs.items.findIndex((x) => x.id === msgId);
          if (idx >= 0) { Object.assign(msgs.items[idx], patch); saveJson(f, msgs); break; }
        }
      }
      return json(res, { ok: true });
    }

    // --- AI 角色聊天（Persona）---
    // 角色定义、会话、角色记忆三者分离；记忆复用 memories 表并按 persona:<id>: 前缀隔离。
    var PERSONA_SAFE_ID = /^[a-zA-Z0-9_-]{1,64}$/;
    var personaAll = () => {
      const saved = loadJson("personas.json");
      const items = Array.isArray(saved.items) ? saved.items : [];
      const byId = new Map(items.map((p: { id?: string }) => [p.id as string, p]));
      let touched = false;
      for (const pre of PRESET_PERSONAS) {
        const cur = byId.get(pre.id);
        if (!cur) { byId.set(pre.id, { ...pre, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }); touched = true; }
        else if (!cur.persona) { byId.set(pre.id, { ...pre, ...cur }); touched = true; }
      }
      const list = [...byId.values()];
      if (touched) saveJson("personas.json", { items: list });
      return list;
    };
    var personaMemories = (pid) => {
      const pfx = `persona:${pid}:`;
      const out = [];
      if (hasDb) {
        try {
          for (const r of db.getAllMemories()) {
            if (String(r.key).startsWith(pfx)) out.push({ key: String(r.key).slice(pfx.length), value: String(r.value || ""), updatedAt: "" });
          }
          if (out.length) return out;
        } catch {}
      }
      const mem = loadJson("memories.json");
      for (const k of Object.keys(mem)) if (k.startsWith(pfx)) out.push({ key: k.slice(pfx.length), value: String(mem[k] || ""), updatedAt: "" });
      return out;
    };
    if (url.pathname === "/api/personas" && req.method === "GET") {
      return json(res, { ok: true, items: personaAll(), presets: PRESET_PERSONAS.length });
    }
    if (url.pathname === "/api/personas" && req.method === "POST") {
      try {
        const b = await body(req);
        const name = String(b.name || "").trim().slice(0, 40);
        if (!name) return json(res, { success: false, error: "角色名不能为空" }, 400);
        const id = PERSONA_SAFE_ID.test(String(b.id || "")) ? String(b.id)
          : "u_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const now = new Date().toISOString();
        const existing = personaAll().find((p) => p.id === id);
        const item = {
          id, name,
          avatar: String(b.avatar || name.slice(0, 2)).slice(0, 4),
          tagline: String(b.tagline || "").slice(0, 80),
          persona: String(b.persona || "").slice(0, 4000),
          style: String(b.style || "").slice(0, 1000),
          boundaries: Array.isArray(b.boundaries) ? b.boundaries.slice(0, 10).map((s) => String(s).slice(0, 200)) : [],
          opening: String(b.opening || "").slice(0, 500),
          // 编辑预置角色时保留 isPreset，不被冲成 false
          isPreset: existing ? !!existing.isPreset : false, createdAt: now, updatedAt: now,
        };
        const list = personaAll();
        const i = list.findIndex((p) => p.id === id);
        if (i >= 0) { item.createdAt = list[i].createdAt || now; list[i] = item; }
        else list.push(item);
        saveJson("personas.json", { items: list });
        return json(res, { success: true, item });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname.startsWith("/api/personas/") && url.pathname.endsWith("/delete") && req.method === "POST") {
      const id = decodeURIComponent(url.pathname.split("/api/personas/")[1].replace(/\/delete$/, ""));
      const list = personaAll().filter((p) => p.id !== id);
      saveJson("personas.json", { items: list });
      return json(res, { success: true, count: list.length });
    }
    // 角色记忆：GET 列表 / POST 写入(单条) / DELETE 单条 / DELETE?purge=1 清空该角色全部
    if (url.pathname.startsWith("/api/persona-memories/") && req.method === "GET") {
      const id = decodeURIComponent(url.pathname.split("/api/persona-memories/")[1]);
      return json(res, { ok: true, items: personaMemories(id) });
    }
    if (url.pathname.startsWith("/api/persona-memories/") && req.method === "POST") {
      try {
        const pid = decodeURIComponent(url.pathname.split("/api/persona-memories/")[1]);
        const b = await body(req);
        const slug = String(b.key || "").trim().slice(0, 64).replace(/[^\w一-龥-]/g, "_");
        if (!slug) return json(res, { error: "记忆名不能为空" }, 400);
        const value = String(b.value == null ? "" : b.value).slice(0, 4000);
        const key = `persona:${pid}:${slug}`;
        if (hasDb) { try { db.setMemory(key, value); return json(res, { ok: true }); } catch {} }
        const mem = loadJson("memories.json"); mem[key] = value; saveJson("memories.json", mem);
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname.startsWith("/api/persona-memories/") && req.method === "DELETE") {
      const raw = url.pathname.split("/api/persona-memories/")[1];
      const purge = url.searchParams.get("purge") === "1";
      // pathname 仍是百分号编码状态，必须逐段解码后再切分，
      // 否则中文 key（如「作息」）解码错位导致删不掉
      const segs = raw.replace(/\/delete$/, "").split("/").filter(Boolean).map((s) => decodeURIComponent(s));
      const pid = segs[0] || "";
      const slug = segs[1] || "";
      const pfx = `persona:${pid}:`;
      if (hasDb) {
        try {
          if (purge) { for (const m of personaMemories(pid)) db.deleteMemory(pfx + m.key); }
          else db.deleteMemory(pfx + slug);
          return json(res, { ok: true });
        } catch {}
      }
      const mem = loadJson("memories.json");
      if (purge) { for (const k of Object.keys(mem)) if (k.startsWith(pfx)) delete mem[k]; }
      else delete mem[pfx + slug];
      saveJson("memories.json", mem);
      return json(res, { ok: true });
    }
    // 角色会话：GET <pid> / POST 追加 / DELETE <pid> 清空
    if (url.pathname.startsWith("/api/persona-sessions/") && req.method === "GET") {
      const pid = decodeURIComponent(url.pathname.split("/api/persona-sessions/")[1]);
      const all = loadJson("persona-sessions.json");
      return json(res, { ok: true, items: (all.sessions && all.sessions[pid]) || [] });
    }
    if (url.pathname.startsWith("/api/persona-sessions/") && req.method === "POST") {
      try {
        const pid = decodeURIComponent(url.pathname.split("/api/persona-sessions/")[1]);
        const b = await body(req);
        const msg: Record<string, unknown> = { role: b.role === "user" ? "user" : "assistant", content: String(b.content || "").slice(0, 8000), ts: Date.now() };
        // 思考过程随会话保存（历史可回看）；crisis 标记同理
        if (b.thinking) msg.thinking = String(b.thinking).slice(0, 40000);
        if (b.crisis) msg.crisis = true;
        if (!msg.content.trim()) return json(res, { error: "空消息" }, 400);
        const all = loadJson("persona-sessions.json");
        all.sessions = all.sessions || {};
        all.sessions[pid] = all.sessions[pid] || [];
        all.sessions[pid].push(msg);
        // 单角色保留最近 500 条，避免 JSON 无限增长
        if (all.sessions[pid].length > 500) all.sessions[pid] = all.sessions[pid].slice(-500);
        saveJson("persona-sessions.json", all);
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname.startsWith("/api/persona-sessions/") && req.method === "DELETE") {
      const pid = decodeURIComponent(url.pathname.split("/api/persona-sessions/")[1]);
      const all = loadJson("persona-sessions.json");
      if (all.sessions) delete all.sessions[pid];
      saveJson("persona-sessions.json", all);
      return json(res, { ok: true });
    }
    // 合规：免责声明 + 隐私说明（前端首次进入时展示）
    if (url.pathname === "/api/persona-disclaimer" && req.method === "GET") {
      return json(res, { ok: true, ...PERSONA_DISCLAIMER });
    }

    // ─── v11 记忆中枢:主对话记忆 + 全部角色记忆聚合（PIPL 查阅/删除权的统一入口）───
    if (url.pathname === "/api/memory-hub" && req.method === "GET") {
      const main = {};
      if (hasDb) {
        try { for (const r of db.getAllMemories()) if (!String(r.key).startsWith("persona:")) main[r.key] = String(r.value || ""); } catch {}
      } else {
        const mem = loadJson("memories.json");
        for (const k of Object.keys(mem)) if (!k.startsWith("persona:")) main[k] = String(mem[k] || "");
      }
      const personas = [];
      try {
        for (const p of personaAll()) {
          const items = [];
          const pfx = `persona:${p.id}:`;
          if (hasDb) {
            try { for (const r of db.getAllMemories()) if (String(r.key).startsWith(pfx)) items.push({ key: String(r.key).slice(pfx.length), value: String(r.value || "") }); } catch {}
          } else {
            const mem = loadJson("memories.json");
            for (const k of Object.keys(mem)) if (k.startsWith(pfx)) items.push({ key: k.slice(pfx.length), value: String(mem[k] || "") });
          }
          if (items.length > 0) personas.push({ id: p.id, name: p.name, avatar: p.avatar, items });
        }
      } catch {}
      const mainCount = Object.keys(main).length;
      const personaCount = personas.reduce((s, p) => s + p.items.length, 0);
      return json(res, { ok: true, main, personas, stats: { main: mainCount, persona: personaCount, total: mainCount + personaCount } });
    }
    // 记忆中枢：删除主对话记忆单条（复用 /api/memories/:key DELETE 已有），此处补角色记忆删除与全清
    if (url.pathname.startsWith("/api/memory-hub/persona/") && req.method === "DELETE") {
      const rest = decodeURIComponent(url.pathname.split("/api/memory-hub/persona/")[1] || "");
      const slash = rest.indexOf("/");
      const pid = slash > 0 ? rest.slice(0, slash) : rest;
      const slug = slash > 0 ? rest.slice(slash + 1) : "";
      const pfx = `persona:${pid}:`;
      if (hasDb) {
        try {
          if (slug) db.deleteMemory(pfx + slug);
          else for (const m of personaMemories(pid)) db.deleteMemory(pfx + m.key);
          return json(res, { ok: true });
        } catch {}
      }
      const mem = loadJson("memories.json");
      if (slug) delete mem[pfx + slug];
      else for (const k of Object.keys(mem)) if (k.startsWith(pfx)) delete mem[k];
      saveJson("memories.json", mem);
      return json(res, { ok: true });
    }

    // --- 长期记忆 API（统一 SQLite）---
    if (url.pathname === "/api/memories" && req.method === "GET") {
      // 角色记忆（persona: 前缀）是独立域，走 /api/memory-hub 分角色展示；
      // 混进主对话记忆列表会让两边看起来互相污染（用户实测反馈）
      const isMain = (k: string) => !k.startsWith("persona:");
      if (hasDb) {
        try {
          const rows = db.getAllMemories().filter((r) => isMain(r.key));
          return json(res, Object.fromEntries(rows.map((r) => [r.key, r.value])));
        } catch {}
      }
      const local = loadJson("memories.json");
      return json(res, Object.fromEntries(Object.entries(local).filter(([k]) => isMain(k))));
    }
    // --- Agent 性能打点（v13.10.1）：渲染端 agent 循环每完成一次请求上报，
    // 落盘 perf_log.json（上限 100 条，新的在前），设置·性能诊断页读取 ---
    if (url.pathname === '/api/perf-log' && req.method === 'GET') {
      return json(res, { items: loadJson('perf_log.json').items || [] });
    }
    if (url.pathname === '/api/perf-log' && req.method === 'POST') {
      try {
        const r = await body(req);
        if (!r || typeof r !== 'object' || !r.totalMs) return json(res, { error: '无效报告' }, 400);
        const store = loadJson('perf_log.json');
        store.items = store.items || [];
        store.items.unshift({ ...r, ts: Date.now() });
        if (store.items.length > 100) store.items.length = 100;
        saveJson('perf_log.json', store);
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    // 会话摘要独立存储（与记忆/知识库三分）
    if (url.pathname === "/api/ctx-summary" && (req.method === "GET" || req.method === "POST")) {
      try {
        if (req.method === "GET") return json(res, loadJson("ctx-summaries.json").items || {});
        const { sid, value } = await body(req);
        if (!sid) return json(res, { error: "缺少 sid" }, 400);
        const store = loadJson("ctx-summaries.json");
        store.items = store.items || {};
        if (value) store.items[sid] = String(value); else delete store.items[sid];
        saveJson("ctx-summaries.json", store);
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/memories" && req.method === "POST") {
      const { key, value } = await body(req);
      if (!key) return json(res, { error: "缺少 key" }, 400);
      if (hasDb) { try { db.setMemory(key, value == null ? "" : String(value)); return json(res, { ok: true }); } catch {} }
      // 分家守卫：知识库条目(kb_/knowledge)与会话摘要(ctx_summary_)不得写入长期记忆
      if (key) {
        const k = String(key)
        if (/^(kb_|kb:|knowledge|ctx_summary_)/i.test(k)) return json(res, { error: "该键不属于长期记忆（知识库/会话摘要请走各自存储）" }, 400);
      }
      const mem = loadJson("memories.json");
      mem[key] = value;
      saveJson("memories.json", mem);
      return json(res, { ok: true });
    }
    if (url.pathname.startsWith("/api/memories/") && req.method === "DELETE") {
      const key = decodeURIComponent(url.pathname.split("/api/memories/")[1]);
      if (hasDb) { try { db.deleteMemory(key); return json(res, { ok: true }); } catch {} }
      const mem = loadJson("memories.json");
      delete mem[key];
      saveJson("memories.json", mem);
      return json(res, { ok: true });
    }

    // ─── Git 版本控制：对话检查点 / 状态 / 日志 / 差异 / 撤销 ───
    // 每次对话前自动 checkpoint，用户可一键撤销该轮对话造成的文件改动。
    var GIT_EXCLUDES = ["node_modules/", "__pycache__/", "*.pyc", ".venv/", "venv/", ".DS_Store", "*.log", "dist/", "build/", ".cache/"];
    var gitRun = async (dir, args) => execAsync("git", ["-C", dir, ...args], { timeout: 30000, maxBuffer: 20 * 1024 * 1024 });
    var gitEnsureRepo = async (dir) => {
      try {
        await gitRun(dir, ["rev-parse", "--is-inside-work-tree"]);
      } catch {
        await gitRun(dir, ["init"]);
        await gitRun(dir, ["config", "user.name", "巨天agent"]);
        await gitRun(dir, ["config", "user.email", "agent@jutian.local"]);
        try {
          const excl = path.join(dir, ".git", "info", "exclude");
          let cur = "";
          try { cur = fs.readFileSync(excl, "utf-8"); } catch {}
          if (!cur.includes("node_modules/")) {
            fs.writeFileSync(excl, cur + (cur.endsWith("\n") || !cur ? "" : "\n") + GIT_EXCLUDES.join("\n") + "\n", "utf-8");
          }
        } catch {}
      }
    };
    var gitParseLog = (stdout) => stdout.trim().split("\n").filter(Boolean).map((line) => {
      const parts = line.split(" ");
      const hash = parts.shift() || "";
      const ts = Number(parts.shift() || 0);
      return { hash, ts, label: parts.join(" ") };
    });

    if (url.pathname === "/api/git/status" && req.method === "GET") {
      try {
        const dir = path.resolve(url.searchParams.get("dir") || "");
        if (!dir || !ok(dir)) return json(res, { success: false, error: "路径不允许" }, 403);
        let isRepo = true;
        try { await gitRun(dir, ["rev-parse", "--is-inside-work-tree"]); } catch { isRepo = false; }
        if (!isRepo) return json(res, { success: true, isRepo: false });
        const [{ stdout: branchOut }, { stdout: stOut }] = await Promise.all([
          gitRun(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => ({ stdout: "main" })),
          gitRun(dir, ["status", "--porcelain"]),
        ]);
        const changes = stOut.trim().split("\n").filter(Boolean).map((l) => ({ status: l.slice(0, 2).trim(), file: l.slice(3) }));
        return json(res, { success: true, isRepo: true, branch: branchOut.trim(), changes });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }

    if (url.pathname === "/api/git/checkpoint" && req.method === "POST") {
      try {
        const { dir, label } = await body(req);
        const d = path.resolve(dir || "");
        if (!d || !ok(d)) return json(res, { success: false, error: "路径不允许" }, 403);
        const st = fs.statSync(d);
        if (!st.isDirectory()) return json(res, { success: false, error: "不是目录" }, 400);
        await gitEnsureRepo(d);
        const { stdout: stOut } = await gitRun(d, ["status", "--porcelain"]);
        if (!stOut.trim()) return json(res, { success: true, skipped: true, reason: "无改动，跳过检查点" });
        await gitRun(d, ["add", "-A"]);
        const msg = label || `检查点 ${new Date().toLocaleString("zh-CN", { hour12: false })}`;
        await gitRun(d, ["commit", "-m", msg]);
        // 检查点治理：定期 gc 防仓库膨胀（每 10 个检查点触发一次）
        try {
          const { stdout: cnt } = await gitRun(d, ["rev-list", "--count", "HEAD"]);
          if (parseInt(cnt.trim() || "0", 10) % 10 === 0) await gitRun(d, ["gc", "--auto", "--quiet", "--prune=30.days"]).catch(() => {});
        } catch {}
        const hash = (await gitRun(d, ["rev-parse", "HEAD"])).stdout.trim().slice(0, 10);
        return json(res, { success: true, hash, label: msg });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }

    if (url.pathname === "/api/git/undo" && req.method === "POST") {
      try {
        const { dir, hash } = await body(req);
        const d = path.resolve(dir || "");
        if (!d || !ok(d)) return json(res, { success: false, error: "路径不允许" }, 403);
        if (!hash || !/^[0-9a-f]{4,40}$/i.test(hash)) return json(res, { success: false, error: "无效的检查点" }, 400);
        // 先为当前未提交状态留一个保底检查点，撤销本身也可被再次撤销
        try {
          const { stdout: pre } = await gitRun(d, ["status", "--porcelain"]);
          if (pre.trim()) {
            await gitRun(d, ["add", "-A"]);
            await gitRun(d, ["commit", "-m", `撤销前保底 ${new Date().toLocaleString("zh-CN", { hour12: false })}`]);
          }
        } catch {}
        await gitRun(d, ["reset", "--hard", hash]);
        await gitRun(d, ["clean", "-fd"]);
        return json(res, { success: true, restoredTo: hash });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }

    if (url.pathname === "/api/git/log" && req.method === "GET") {
      try {
        const dir = path.resolve(url.searchParams.get("dir") || "");
        const limit = Math.min(Number(url.searchParams.get("limit") || 20) || 20, 100);
        if (!dir || !ok(dir)) return json(res, { success: false, error: "路径不允许" }, 403);
        let stdout = "";
        try {
          stdout = (await gitRun(dir, ["log", `--pretty=format:%h %ct %s`, "-n", String(limit)])).stdout;
        } catch { return json(res, { success: true, isRepo: false, items: [] }); }
        return json(res, { success: true, items: gitParseLog(stdout) });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }

    if (url.pathname === "/api/git/diff" && req.method === "GET") {
      try {
        const dir = path.resolve(url.searchParams.get("dir") || "");
        if (!dir || !ok(dir)) return json(res, { success: false, error: "路径不允许" }, 403);
        const { stdout } = await gitRun(dir, ["diff", "HEAD", "--stat"]).catch(() => ({ stdout: "" }));
        let text = "";
        try { text = (await gitRun(dir, ["diff", "HEAD"])).stdout; } catch {}
        return json(res, { success: true, stat: stdout, diff: String(text || "").slice(0, 200000) });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }

    // --- /api/code/* 端点 ---
    if (url.pathname === "/api/code/read-dir" && req.method === "GET") {
      try {
        const dirPath = path.resolve(url.searchParams.get("path") || process.env.HOME);
        if (!ok(dirPath)) return json(res, { success: false, error: "路径不允许" }, 403);
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        const items = entries.filter((x) => !x.name.startsWith(".") || url.searchParams.get("showHidden") === "1")
          .map((x) => ({ name: x.name, path: path.join(dirPath, x.name), type: x.isDirectory() ? "directory" : "file", children: x.isDirectory() ? [] : undefined }));
        return json(res, items);
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    // 按文件名模糊搜索（@ 提及补全用）。与 /api/code/search 不同——那个是内容 grep，
    // 这里只要"名字里含这个片段"，所以直接遍历目录树，不落 shell。
    if (url.pathname === "/api/code/find-files" && req.method === "GET") {
      try {
        const root = path.resolve(url.searchParams.get("path") || globalWorkDir || process.env.HOME);
        if (!ok(root)) return json(res, { success: false, error: "路径不允许", files: [] }, 403);
        const q = String(url.searchParams.get("q") || "").trim().toLowerCase();
        if (!q) return json(res, { success: true, files: [] });
        const cap = Math.min(Number(url.searchParams.get("limit")) || 20, 50);
        const SKIP = new Set(["node_modules", ".git", "dist", "build", "__pycache__", ".next", "target", ".venv", "venv", ".cache"]);
        const MAX_DEPTH = 8;
        const MAX_SCAN = 20000;
        const files = [];
        let scanned = 0;
        let overflow = false;
        var walk = (dir, depth) => {
          if (files.length >= cap || overflow) return;
          let entries;
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (files.length >= cap) return;
            if (e.name.startsWith(".")) continue;
            if (++scanned > MAX_SCAN) { overflow = true; return; }
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
              if (SKIP.has(e.name) || depth >= MAX_DEPTH) continue;
              walk(full, depth + 1);
            } else if (e.isFile() && e.name.toLowerCase().includes(q)) {
              files.push({ name: e.name, path: full });
            }
          }
        };
        walk(root, 0);
        return json(res, { success: true, files, truncated: overflow || scanned > MAX_SCAN });
      } catch (e) { return json(res, { success: false, error: e.message, files: [] }, 500); }
    }
    if (url.pathname === "/api/code/read-file" && req.method === "GET") {
      try {
        const fp = path.resolve(url.searchParams.get("path") || "");
        if (!ok(fp)) return json(res, { success: false, error: "路径不允许" }, 403);
        if (!fs.existsSync(fp)) return json(res, { success: false, error: "文件不存在" }, 404);
        const content = fs.readFileSync(fp, "utf-8");
        return json(res, { success: true, content });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/write-file" && req.method === "POST") {
      try {
        const { path: fp, content } = await body(req);
        const resolved = path.resolve(fp);
        if (!ok(resolved)) return json(res, { success: false, error: "路径不允许" }, 403);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, content || "", "utf-8");
        return json(res, { success: true, path: resolved });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/create-file" && req.method === "POST") {
      try {
        const { path: fp, content, overwrite } = await body(req);
        const resolved = path.resolve(fp);
        if (!ok(resolved)) return json(res, { success: false, error: "路径不允许" }, 403);
        if (fs.existsSync(resolved) && !overwrite) return json(res, { success: false, error: "文件已存在" }, 409);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, content || "", "utf-8");
        return json(res, { success: true, path: resolved });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/create-folder" && req.method === "POST") {
      try {
        const { dirPath } = await body(req);
        const resolved = path.resolve(dirPath);
        if (!ok(resolved)) return json(res, { success: false, error: "路径不允许" }, 403);
        fs.mkdirSync(resolved, { recursive: true });
        return json(res, { success: true });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/rename" && req.method === "POST") {
      try {
        const { path: fp, newName } = await body(req);
        const resolved = path.resolve(fp);
        if (!ok(resolved)) return json(res, { success: false, error: "路径不允许" }, 403);
        const newPath = path.join(path.dirname(resolved), newName);
        fs.renameSync(resolved, newPath);
        return json(res, { success: true });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/file" && req.method === "DELETE") {
      try {
        const { path: fp } = await body(req);
        const resolved = path.resolve(fp);
        if (!ok(resolved)) return json(res, { success: false, error: "路径不允许" }, 403);
        fs.rmSync(resolved, { recursive: true, force: true });
        return json(res, { success: true });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/move" && req.method === "POST") {
      try {
        const { src, dest } = await body(req);
        const rSrc = path.resolve(src), rDest = path.resolve(dest);
        if (!ok(rSrc) || !ok(rDest)) return json(res, { success: false, error: "路径不允许" }, 403);
        fs.mkdirSync(path.dirname(rDest), { recursive: true });
        fs.renameSync(rSrc, rDest);
        return json(res, { success: true });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/search" && req.method === "POST") {
      try {
        const { query, dir } = await body(req);
        const target = path.resolve(dir || process.env.HOME);
        if (!ok(target)) return json(res, { success: false, error: "路径不允许" }, 403);
        // query / target 走环境变量，不拼进命令文本：
        // 之前用 JSON.stringify 包成双引号，`$(...)` 与反引号仍会被 shell
        // 展开执行（实测 `"$(whoami)"` 能跑）；env 展开不会再求值。
        if (IS_WIN) {
          // 这里原来固定用 zsh——Windows 上根本没有 zsh，全局搜索必然
          // 报 spawn ENOENT，整个功能等于不可用。改用 PowerShell Select-String。
          const cmd = "$ErrorActionPreference='SilentlyContinue'; "
            + "Get-ChildItem -Path $env:JT_DIR -Recurse -File | "
            + "Where-Object { $_.FullName -notmatch '\\\\(node_modules|\\.git|dist|build|__pycache__|\\.next|target)\\\\' } | "
            + "Select-String -Pattern $env:JT_QUERY -List | Select-Object -First 50 -ExpandProperty Path";
          const r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd],
            { timeout: 15e3, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_DIR: target, JT_QUERY: String(query || "") } });
          const files = r.stdout.trim().split(/\r?\n/).filter(Boolean);
          return json(res, { success: true, files });
        }
        const excludeDirs = ["node_modules", ".git", "dist", "build", "__pycache__", ".next", "target"].map((d) => `-path '*/${d}' -prune -o`).join(" ");
        const r = await execAsync(SHELL_BIN, shellArgs(`find "$JT_DIR" ${excludeDirs} -type f -print0 | xargs -0 grep -Il "$JT_QUERY" | head -50`),
          { timeout: 15e3, maxBuffer: MAX_OUT, env: { ...shellEnv(), JT_DIR: target, JT_QUERY: String(query || "") } });
        const files = r.stdout.trim().split("\n").filter(Boolean);
        return json(res, { success: true, files });
      } catch (e) { return json(res, { success: e.code === 1, error: e.stderr || e.message, files: [] }, e.code === 1 ? 200 : 500); }
    }
    if (url.pathname === "/api/code/select-directory" && req.method === "POST") {
      try {
        if (IS_WIN) {
          const r = await execAsync("powershell.exe", ["-NoProfile", "-Command", `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.FolderBrowserDialog
$f.Description = '选择目录'
if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath }`], { timeout: 120e3, env: shellEnv() });
          const p = r.stdout.trim();
          if (!p) return json(res, { success: false, error: "已取消" });
          return json(res, { success: true, path: p });
        }
        const r = await execAsync("osascript", ["-e", 'set dirPath to POSIX path of (choose folder with prompt "选择目录")'], { timeout: 60e3 });
        const p = r.stdout.trim();
        return json(res, { success: true, path: p });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/select-file" && req.method === "POST") {
      try {
        if (IS_WIN) {
          const r = await execAsync("powershell.exe", ["-NoProfile", "-Command", `
Add-Type -AssemblyName System.Windows.Forms
$f = New-Object System.Windows.Forms.OpenFileDialog
$f.Title = '选择文件'
if ($f.ShowDialog() -eq 'OK') { Write-Output $f.FileName }`], { timeout: 120e3, env: shellEnv() });
          const p = r.stdout.trim();
          if (!p) return json(res, { success: false, error: "已取消" });
          return json(res, { success: true, path: p });
        }
        const r = await execAsync("osascript", ["-e", 'set filePath to POSIX path of (choose file with prompt "选择文件")'], { timeout: 60e3 });
        return json(res, { success: true, path: r.stdout.trim() });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/ensure-dir" && req.method === "POST") {
      try {
        const { path: fp } = await body(req);
        const resolved = path.resolve(fp);
        if (!ok(resolved)) return json(res, { success: false, error: "路径不允许" }, 403);
        fs.mkdirSync(resolved, { recursive: true });
        return json(res, { success: true, path: resolved, exists: true });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/terminal" && req.method === "POST") {
      try {
        const { command, cwd } = await body(req);
        let r;
        if (IS_WIN) {
          r = await execAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command || "Write-Output ready"], { timeout: 10e3, cwd: safeCwd(cwd), maxBuffer: 512 * 1024, env: shellEnv() });
        } else {
          r = await execAsync(SHELL_BIN, shellArgs(command || "echo ready"), { timeout: 10e3, cwd: safeCwd(cwd), maxBuffer: 512 * 1024 });
        }
        return json(res, { success: true, output: r.stdout.slice(0, MAX_OUT) + (r.stderr ? "\n[stderr]\n" + r.stderr.slice(0, MAX_OUT) : "") });
      } catch (e) { return json(res, { success: false, error: e.message, output: e.stdout || "" }); }
    }
    if (url.pathname === "/api/code/run" && req.method === "POST") {
      try {
        const { command, cwd } = await body(req);
        const child = cp.exec(command || "echo ready", { cwd: cwd || process.env.HOME, maxBuffer: 2 * 1024 * 1024 });
        const runId = "run_" + Date.now();
        let output = "";
        child.stdout?.on("data", (d) => { output += d.toString(); });
        child.stderr?.on("data", (d) => { output += d.toString(); });
        child.on("close", () => {
          const jobs = loadJson("run_jobs.json");
          jobs[runId] = { status: "done", output: output.slice(0, MAX_OUT * 2) };
          saveJson("run_jobs.json", jobs);
        });
        const jobs = loadJson("run_jobs.json");
        jobs[runId] = { status: "running", pid: child.pid };
        saveJson("run_jobs.json", jobs);
        return json(res, { success: true, runId });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/run/status" && req.method === "GET") {
      const runId = url.searchParams.get("runId");
      const jobs = loadJson("run_jobs.json");
      return json(res, jobs[runId] || { status: "unknown" });
    }
    if (url.pathname === "/api/code/run/stop" && req.method === "POST") {
      try {
        const { runId } = await body(req);
        const jobs = loadJson("run_jobs.json");
        if (jobs[runId]?.pid) { try { process.kill(jobs[runId].pid); } catch {} }
        jobs[runId] = { status: "stopped" };
        saveJson("run_jobs.json", jobs);
        return json(res, { ok: true });
      } catch (e) { return json(res, { ok: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/code/git-status" && req.method === "GET") {
      try {
        const cwd = url.searchParams.get("cwd") || process.env.HOME;
        const r = await execAsync("git", ["status", "--porcelain"], { timeout: 5e3, cwd, maxBuffer: 65536 });
        const files = r.stdout.trim().split("\n").filter(Boolean).map((line) => {
          const statusCode = line.slice(0, 2).trim();
          return { file: line.slice(3), status: statusCode };
        });
        return json(res, { success: true, files });
      } catch (e) { return json(res, { success: false, error: e.message, files: [] }, 500); }
    }
    // Git 一键提交：add -A + commit -m
    if (url.pathname === "/api/code/git-commit" && req.method === "POST") {
      try {
        const { cwd, message } = await body(req);
        if (!message || !String(message).trim()) return json(res, { success: false, error: "提交信息不能为空" });
        const opts = { timeout: 15000, cwd: cwd || process.env.HOME, maxBuffer: 65536 };
        await execAsync("git", ["add", "-A"], opts);
        const r = await execAsync("git", ["commit", "-m", String(message).trim()], opts);
        return json(res, { success: true, output: (r.stdout || r.stderr || "").trim() });
      } catch (e) { return json(res, { success: false, error: String(e.stderr || e.message).slice(0, 500) }); }
    }
    // 项目代码统计：文件数 / 总行数 / 语言分布（Top 8）
    if (url.pathname === "/api/code/stats" && req.method === "GET") {
      try {
        const root = url.searchParams.get("root") || process.env.HOME;
        const skip = new Set(["node_modules", ".git", "dist", "build", "__pycache__", ".next", "venv", ".venv", "release", "coverage"]);
        const extLang = { js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", jsx: "JSX", ts: "TypeScript", tsx: "TSX", py: "Python", java: "Java", go: "Go", rs: "Rust", c: "C", h: "C", cpp: "C++", hpp: "C++", cs: "C#", rb: "Ruby", php: "PHP", swift: "Swift", kt: "Kotlin", sh: "Shell", html: "HTML", css: "CSS", scss: "SCSS", vue: "Vue", sql: "SQL", json: "JSON", md: "Markdown", yml: "YAML", yaml: "YAML", toml: "TOML" };
        let files = 0, lines = 0, bytes = 0;
        const byLang = new Map();
        const walk = (dir, depth) => {
          if (depth > 8) return;
          let entries;
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return }
          for (const ent of entries) {
            if (ent.name.startsWith(".") && ent.name !== ".env") continue;
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) { if (!skip.has(ent.name)) walk(p, depth + 1); continue }
            const ext = ent.name.split(".").pop()?.toLowerCase() || "";
            const lang = extLang[ext];
            if (!lang) continue;
            try {
              const st = fs.statSync(p);
              if (st.size > 2 * 1024 * 1024) continue;
              const content = fs.readFileSync(p, "utf8");
              const n = content.split("\n").length;
              files++; lines += n; bytes += st.size;
              const cur = byLang.get(lang) || { files: 0, lines: 0 };
              cur.files++; cur.lines += n;
              byLang.set(lang, cur);
            } catch { /* unreadable */ }
          }
        };
        walk(root, 0);
        const languages = [...byLang.entries()].map(([name, v]) => ({ name, ...v })).sort((a, b) => b.lines - a.lines).slice(0, 8);
        return json(res, { success: true, files, lines, sizeMb: +(bytes / 1024 / 1024).toFixed(2), languages });
      } catch (e) { return json(res, { success: false, error: e.message }); }
    }
    if (url.pathname === "/api/code/upload-bg" && req.method === "POST") {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const buf = Buffer.concat(chunks);
        const contentType = req.headers["content-type"] || "";
        const boundary = contentType.split("boundary=")[1];
        if (!boundary) {
          const ext = contentType.includes("video/mp4") ? ".mp4" : contentType.includes("image/") ? ".jpg" : ".bin";
          const filename = "bg_upload" + ext;
          const publicPath = path.join(__dirname, "public", filename);
          const distPath = path.join(DIST, filename);
          fs.writeFileSync(publicPath, buf);
          fs.writeFileSync(distPath, buf);
          return json(res, { success: true, url: "/" + filename });
        }
        const str = buf.toString();
        const parts = str.split("--" + boundary);
        for (const part of parts) {
          if (!part.includes("Content-Disposition")) continue;
          const headerEnd = part.indexOf("\r\n\r\n");
          if (headerEnd < 0) continue;
          const header = part.slice(0, headerEnd);
          const nameMatch = header.match(/name="(\w+)"/);
          const fnMatch = header.match(/filename="(.+)"/);
          if (!nameMatch) continue;
          if (fnMatch) {
            const ext = fnMatch[1].includes(".mp4") ? ".mp4" : fnMatch[1].includes(".mov") ? ".mov" : fnMatch[1].includes(".webm") ? ".webm" : ".jpg";
            const filename = "bg_upload" + ext;
            const data = buf.slice(buf.indexOf("\r\n\r\n", buf.indexOf(header)) + 4, buf.lastIndexOf("--" + boundary) - 2);
            const publicPath = path.join(__dirname, "public", filename);
            const distPath = path.join(DIST, filename);
            fs.mkdirSync(path.dirname(publicPath), { recursive: true });
            fs.mkdirSync(path.dirname(distPath), { recursive: true });
            fs.writeFileSync(publicPath, data);
            fs.writeFileSync(distPath, data);
            return json(res, { success: true, url: "/" + filename });
          }
        }
        return json(res, { success: false, error: "未找到上传文件" }, 400);
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }

    // --- 其他辅助端点 ---
    if (url.pathname === "/api/open-file" && req.method === "GET") {
      try {
        const p = url.searchParams.get("path") || process.env.HOME;
        await execAsync("open", [p], { timeout: 5e3 });
        return json(res, { ok: true });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    // 跨平台「用系统默认浏览器打开 URL」（v14.11.3）：求星门/免费模型横幅等
    // 场景需要跳出 Electron，window.open 只会开应用内新窗口。
    // darwin=open；win32=cmd /c start（URL 含 & 需整体加引号）；linux=xdg-open。
    if (url.pathname === "/api/open-external" && req.method === "GET") {
      try {
        const u = String(url.searchParams.get("url") || "");
        if (!/^https?:\/\//i.test(u)) return json(res, { ok: false, error: "仅允许 http/https URL" }, 400);
        if (process.platform === "darwin") await execAsync("open", [u], { timeout: 5e3 });
        else if (process.platform === "win32") await execAsync("cmd", ["/c", "start", "", u], { timeout: 5e3 });
        else await execAsync("xdg-open", [u], { timeout: 5e3 });
        return json(res, { ok: true });
      } catch (e) { return json(res, { ok: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/trash-file" && req.method === "POST") {
      try {
        const { path: fp } = await body(req);
        const resolved = path.resolve(fp);
        if (!ok(resolved)) return json(res, { success: false, error: "路径不允许" }, 403);
        await execAsync("osascript", ["-e", `tell app "Finder" to delete POSIX file ${JSON.stringify(resolved)}`], { timeout: 5e3 });
        return json(res, { success: true });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/skills/list" && req.method === "GET") {
      return json(res, (await list_skills()).output ? JSON.parse((await list_skills()).output) : []);
    }
    if (url.pathname === "/api/lm-models" && req.method === "GET") {
      try {
        // v16.3.4：hasDb 优先——jsondb 模式（安卓）此前读不到 settings.json 直接返回空列表
        const settings2 = (() => {
          if (hasDb) {
            const m = Object.fromEntries(allSettings().map((r) => [r.key, r.value]))
            return { apiBaseUrl: m.apiBaseUrl || "", apiKey: m.apiKey || "" }
          }
          return loadJson("settings.json");
        })()
        if (!settings2.apiBaseUrl || !settings2.apiKey) return json(res, { models: [] });
        const r = await fetch(`${settings2.apiBaseUrl}/models`, {
          headers: { "Authorization": `Bearer ${settings2.apiKey}` },
          signal: AbortSignal.timeout(1e4)
        });
        if (!r.ok) return json(res, { models: [] });
        const data2 = await r.json();
        const channelData = data2 && data2.data ? (Array.isArray(data2.data) ? data2.data.reduce((acc, m) => { acc[m.id] = true; return acc; }, {}) : data2.data) : {};
        const models = [...new Set(Object.values(channelData).flat().filter(Boolean))];
        return json(res, { models });
      } catch { return json(res, { models: [] }); }
    }
    // ─── 免费模型面板:Kilo Gateway 免 key 全量目录(10 分钟缓存)───
    // 注:GitHub Models 的 models.github.ai/inference 匿名/带 token 均返回
    // text/plain "OK" 桩响应(2026-10-06 实测),非 OpenAI 兼容,不可用。
    // 注册即免费额度提供商(端点均实测存活,OpenAI 兼容,用户自备免费 key)
    var FREE_TIER_PROVIDERS = [
      { id: "zhipu", name: "智谱 GLM", base: "https://open.bigmodel.cn/api/paas/v4", signup: "https://open.bigmodel.cn", free: "GLM-4-Flash 完全免费", models: [
        { id: "glm-4-flash", name: "GLM-4-Flash(免费)", context: 128000 },
        { id: "glm-4.5-flash", name: "GLM-4.5-Flash", context: 128000 } ] },
      { id: "siliconflow", name: "硅基流动", base: "https://api.siliconflow.cn/v1", signup: "https://siliconflow.cn", free: "注册送 14 元,部分模型免费", models: [
        { id: "Qwen/Qwen2.5-7B-Instruct", name: "Qwen2.5-7B(免费)", context: 32768 },
        { id: "THUDM/glm-4-9b-chat", name: "GLM-4-9B(免费)", context: 32768 } ] },
      { id: "google", name: "Google AI Studio", base: "https://generativelanguage.googleapis.com/v1beta/openai", signup: "https://aistudio.google.com", free: "Gemini 免费档(每分钟限额)", models: [
        { id: "gemini-2.0-flash", name: "Gemini 2.0 Flash", context: 1048576 },
        { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", context: 1048576 } ] },
      { id: "groq", name: "Groq", base: "https://api.groq.com/openai/v1", signup: "https://console.groq.com", free: "免费额度,推理速度极快", models: [
        { id: "llama-3.3-70b-versatile", name: "Llama 3.3 70B", context: 128000 },
        { id: "llama-3.1-8b-instant", name: "Llama 3.1 8B", context: 128000 } ] },
      { id: "mistral", name: "Mistral", base: "https://api.mistral.ai/v1", signup: "https://console.mistral.ai", free: "免费档(需验证手机号)", models: [
        { id: "mistral-small-latest", name: "Mistral Small", context: 32000 } ] },
      { id: "hunyuan", name: "腾讯混元", base: "https://api.hunyuan.cloud.tencent.com/v1", signup: "https://console.cloud.tencent.com/hunyuan", free: "hunyuan-lite 免费", models: [
        { id: "hunyuan-lite", name: "混元 lite(免费)", context: 256000 } ] },
      { id: "modelscope", name: "ModelScope 魔搭", base: "https://api-inference.modelscope.cn/v1", signup: "https://modelscope.cn", free: "每日 2000 次免费调用", models: [
        { id: "Qwen/Qwen2.5-7B-Instruct", name: "Qwen2.5-7B", context: 32768 },
        { id: "Qwen/Qwen3-32B", name: "Qwen3-32B", context: 40960 } ] },
      { id: "volcengine", name: "火山方舟(豆包)", base: "https://ark.cn-beijing.volces.com/api/v3", signup: "https://console.volcengine.com/ark", free: "每个模型 50 万免费 token", models: [
        { id: "ep-xxxxxxxx", name: "填入你的接入点 ID", context: 32000 } ] },
    ];
    var FREE_MODELS_CACHE = null;
    var FREE_MODELS_TS = 0;
    if (url.pathname === "/api/free-models" && req.method === "GET") {
      const now = Date.now();
      if (FREE_MODELS_CACHE && now - FREE_MODELS_TS < 600000) return json(res, FREE_MODELS_CACHE);
      try {
        const r = await fetch("https://api.kilo.ai/api/gateway/v1/models", {
          headers: { "Accept": "application/json" },
          signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) return json(res, { error: `Kilo 目录拉取失败 HTTP ${r.status}` }, 502);
        const data = await r.json().catch(() => null);
        const arr = Array.isArray(data?.data) ? data.data : [];
        const pick = (m) => ({
          id: String(m?.id || ""),
          name: String(m?.name || m?.id || ""),
          context: Number(m?.context_length) || 0,
          desc: String(m?.description || "").slice(0, 120),
          vision: /image|vision|multimodal|omni|识图/i.test(String(m?.description || "") + JSON.stringify(m?.architecture || "")),
        });
        // 免费档判定::free 后缀 / isFree / kilo- 前缀 / /free 结尾(openrouter/free)
        const isFreeId = (id: string) => id.indexOf(":free") >= 0 || id.endsWith("/free") || /^kilo-/.test(id);
        const free = arr.filter((m) => { const id = String(m?.id || ""); return isFreeId(id) || m?.isFree === true; }).map(pick).filter((m) => m.id);
        free.sort((a, b) => {
          // 默认:openrouter/free(OpenRouter 免费路由器,经 Kilo 网关免 key,
          // 实测 2026-10-06 无 Authorization 直连可用);kilo-auto/free 备选
          if (a.id === "openrouter/free") return -1;
          if (b.id === "openrouter/free") return 1;
          if (a.id === "kilo-auto/free") return -1;
          if (b.id === "kilo-auto/free") return 1;
          return a.name.localeCompare(b.name);
        });
        // 付费档不再下发：本面板定位是"免 key 就能用"，混着 375 个付费档
        // 既让清单臃肿，也容易让人误以为选中的是免费额度。需要付费模型
        // 走设置里的常规供应商配置。
        const paid: typeof arr = [];
        // Zen 清单：每次请求实时拉上游 /models。拉不到就退回离线兜底，
        // 而不是让面板空着——用户至少能看到上次已知的可用项。
        const zenRes = ZEN_MOD ? await ZEN_MOD.fetchZenModels() : { ok: false, models: [], error: "模块未加载" };
        const zenFetchOk = !!zenRes.ok;
        const zenFetchErr = zenRes.error || "";
        const zenModels = (zenFetchOk && zenRes.models.length
          ? zenRes.models
          : (ZEN_MOD ? ZEN_MOD.ZEN_FREE_MODELS : []).map((m) => ({ id: m.id, name: m.name, free: true }))
        ).map((m) => ({
          id: m.id, name: m.name, context: 131072, vision: false, tools: true,
          // 已知用不了的标注出来，界面据此显示状态而不是假装可用
          ...(m.dead ? { unavailable: true, reason: m.dead } : {}),
        }));
        const out = {
          ok: true,
          sources: [
            {
              id: "pollinations", name: "Pollinations", keyless: true,
              base: "https://text.pollinations.ai/openai",
              note: "免 key 匿名档:GPT-OSS 20B(推理·工具调用)",
              models: [{ id: "openai-fast", name: "GPT-OSS 20B(推理·工具)", context: 131072, vision: false, tools: true }],
            },
            {
              // OpenCode Zen 免费车道：清单每次实时拉取上游 /models，
              // 显示全部 -free 条目（含当前网络下不可用的，带状态标注）——
              // 用户有权看到上游声明了什么、哪些在这个出口用不了。
              // 拉取失败时退回离线兜底清单，不显示空面板。
              id: "opencode-zen", name: "OpenCode Zen Free", keyless: true,
              base: "https://opencode.ai/zen/v1",
              note: "免 key 公共档：每次实时拉取上游清单（需流式，已自动处理）",
              models: zenModels,
              ...(zenFetchOk ? {} : { note2: zenFetchErr || "上游拉取失败，显示离线清单" }),
            },
            {
              id: "kilo", name: "Kilo Gateway", keyless: true,
              base: "https://api.kilo.ai/api/gateway/v1",
              total: arr.length,
              models: free,
              paid,
            },
          ],
          providers: FREE_TIER_PROVIDERS,
          ts: new Date().toISOString(),
        };
        FREE_MODELS_CACHE = out; FREE_MODELS_TS = now;
        return json(res, out);
      } catch (e) { return json(res, { error: String(e?.message || e) }, 502); }
    }
    // 单个免费模型测速(5 token 最小请求)
    if (url.pathname === "/api/free-model-test" && req.method === "POST") {
      try {
        const { model, base } = await body(req);
        if (!model) return json(res, { error: "缺少 model" }, 400);
        const target = String(base || "") === "pollinations" ? "https://text.pollinations.ai/openai"
          : String(base || "") === "github" ? "https://models.github.ai/inference"
          : "https://api.kilo.ai/api/gateway/v1";
        const t0 = Date.now();
        const r = await fetch(`${target}/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 5 }),
          signal: AbortSignal.timeout(30000),
        });
        const ms = Date.now() - t0;
        if (!r.ok) {
          const detail = await r.text().catch(() => "");
          return json(res, { ok: false, ms, error: `HTTP ${r.status} ${detail.slice(0, 120)}` });
        }
        return json(res, { ok: true, ms });
      } catch (e) { return json(res, { ok: false, error: String(e?.message || e) }); }
    }
    // 按请求头传入的 baseUrl/apiKey 拉取模型列表（供设置面板"拉取模型"，无需先保存）
    if (url.pathname === "/api/models-list" && req.method === "POST") {
      try {
        const targetBase = String(req.headers["x-target-base"] || "").trim();
        let apiKey = String(req.headers["x-api-key"] || "").trim();
        // 掩码回显不是真钥匙:为空/含 **** 时回退 SQLite 存储密钥
        if (!apiKey || apiKey.indexOf("****") >= 0) {
          try {
            const __rows = allSettings();
            for (const __r of __rows) { if (__r.key === "apiKey" && __r.value) apiKey = String(__r.value); }
          } catch {}
        }
        if (!targetBase) return json(res, { models: [], error: "缺少 API 地址" }, 200);
        // OpenCode Zen 的 /models 也要客户端指纹，否则拿不到清单
        const zenList = isZenBase(targetBase);
        const listHeaders: Record<string, string> = zenList
          ? zenHeaders(mintSessionId(), mintRequestId(), false)
          : (apiKey && apiKey !== "free" && apiKey !== "keyless" ? { "Authorization": `Bearer ${apiKey}` } : {});
        const r = await fetch(`${targetBase.replace(/\/+$/, "")}/models`, {
          headers: listHeaders,
          signal: AbortSignal.timeout(15e3)
        });
        if (!r.ok) {
          const detail = await r.text().catch(() => "");
          return json(res, { models: [], error: `HTTP ${r.status}${detail ? " · " + detail.slice(0, 200) : ""}` }, 200);
        }
        const data2 = await r.json().catch(() => null);
        const arr = Array.isArray(data2?.data) ? data2.data : Array.isArray(data2) ? data2 : [];
        // Zen 是混合清单（85 个里只有 9 个免费），本车道只列免费档——
        // 否则用户选中付费 id 会直接报错
        const ids = arr.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean);
        const models = [...new Set(zenList ? ids.filter((id) => /-free$/.test(id) || id === "big-pickle") : ids)];
        return json(res, { models });
      } catch (e) {
        return json(res, { models: [], error: e.message || "请求失败" }, 200);
      }
    }
    if (url.pathname === "/api/speech-to-text" && req.method === "POST") {
      try {
        const ctype = req.headers["content-type"] || "";
        const boundary = ctype.match(/boundary=(.+)/)?.[1];
        if (!boundary) return json(res, { success: false, error: "需要 multipart/form-data" }, 400);
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const buf = Buffer.concat(chunks);
        // 解析 multipart，取 name="audio" 或带 filename 的音频部分
        let audioData = null;
        const parts = buf.toString("latin1").split(`--${boundary}`);
        for (const part of parts) {
          if (!part.includes("Content-Disposition")) continue;
          const headerEnd = part.indexOf("\r\n\r\n");
          if (headerEnd < 0) continue;
          const header = part.slice(0, headerEnd);
          if (!/filename="/.test(header) && !/name="audio"/.test(header)) continue;
          let dataEnd = part.length - 2;
          if (dataEnd < headerEnd + 4) dataEnd = part.length;
          audioData = Buffer.from(part.slice(headerEnd + 4, dataEnd), "latin1");
          break;
        }
        if (!audioData || audioData.length === 0) return json(res, { success: false, error: "缺少音频数据" }, 400);
        // MiMo ASR 优先（v14.7）：配置 mimo_api_key 时通话录音/语音输入全走云端大模型识别，
        // 失败静默回落本地 whisper → 云端兜底原链路
        try {
          const mimoKey = (db.getSetting ? db.getSetting("mimo_api_key") : "") || "";
          if (mimoKey) {
            const isWav = audioData.length > 12 && audioData[0] === 0x52 && audioData[1] === 0x49 && audioData[2] === 0x46 && audioData[3] === 0x46; // RIFF
            const ar = await fetch("https://api.xiaomimimo.com/v1/chat/completions", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": "Bearer " + mimoKey },
              body: JSON.stringify({
                model: "mimo-v2.5-asr",
                messages: [{ role: "user", content: [
                  { type: "input_audio", input_audio: { data: `data:${isWav ? "audio/wav" : "audio/mpeg"};base64,` + audioData.toString("base64"), format: isWav ? "wav" : "mp3" } },
                  { type: "text", text: "请逐字转写这段音频为文字，只输出转写结果，不要任何解释或前缀。" },
                ] }],
              }),
              signal: AbortSignal.timeout(30000),
            });
            if (ar.ok) {
              const aj = await ar.json();
              const t = String(aj?.choices?.[0]?.message?.content || "").trim();
              if (t) return json(res, { success: true, text: t, engine: "mimo" });
            } else {
              console.error("[STT] MiMo ASR HTTP " + ar.status + "，回落本地引擎");
            }
          }
        } catch (mimoErr) {
          console.error("[STT] MiMo ASR 异常，回落本地引擎:", (mimoErr && mimoErr.message) || mimoErr);
        }
        const tmpDir = path.join(os.homedir(), ".lyclaw", "stt-tmp");
        fs.mkdirSync(tmpDir, { recursive: true });
        const wavPath = path.join(tmpDir, `rec_${Date.now()}.wav`);
        fs.writeFileSync(wavPath, audioData);
        const pyBin = safePythonBin(process.env.PYTHON_BIN);
        // stt.py 位于 asar 外（Resources/stt），Python 无法读取 asar 内文件
        const sttScript = process.env.STT_SCRIPT || path.join(__dirname, "src", "shared", "stt.py");
        try {
          // 优先走常驻 worker（免冷启动）；worker 不可用时回退一次性进程
          let text
          try { text = await sttTranscribe(wavPath) }
          catch (we) {
            const { stdout } = await execAsync(pyBin, [sttScript, wavPath], { timeout: 90000, maxBuffer: 1024 * 1024 })
            text = (stdout || "").trim()
          }
          return json(res, { success: true, text, engine: "local" })
        } catch (e) {
          // 本地引擎不可用（Windows/Linux/手机常见：没 python 或没模型）
          // → 云端识别（用户已配置的 OpenAI 兼容端点），让语音输入在所有端可用
          try {
            const text = await cloudAsr(audioData, String(ctype));
            return json(res, { success: true, text, engine: "cloud" });
          } catch (ce) {
            return json(res, { success: false, error: `语音识别失败: ${e.stderr || e.message} / 云端: ${ce.message}` }, 500);
          }
        } finally {
          try { fs.unlinkSync(wavPath) } catch {}
        }
      } catch (e) {
        return json(res, { success: false, error: e.message }, 500);
      }
    }
    // ─── jtcode 命令行工具：状态 / 安装 / 卸载 ───
    var CLI_CANDIDATES = ["/usr/local/bin/jtcode", "/opt/homebrew/bin/jtcode", path.join(process.env.HOME || "", ".local", "bin", "jtcode")];
    if (url.pathname === "/api/cli/status" && req.method === "GET") {
      for (const p of CLI_CANDIDATES) {
        try { if (fs.existsSync(p)) return json(res, { installed: true, path: p, version: "1.0.0" }); } catch {}
      }
      return json(res, { installed: false });
    }
    if (url.pathname === "/api/cli/install" && req.method === "POST") {
      try {
        const src = path.join(__dirname, "src", "shared", "jtcode-cli.mjs");
        if (!fs.existsSync(src)) return json(res, { success: false, error: "CLI 脚本缺失" }, 500);
        const script = fs.readFileSync(src, "utf-8").replace("__APP_VERSION__", PKG.version);
        const targets = ["/usr/local/bin/jtcode", path.join(process.env.HOME || "", ".local", "bin", "jtcode")];
        let lastErr = "";
        for (const p of targets) {
          try {
            fs.mkdirSync(path.dirname(p), { recursive: true });
            fs.writeFileSync(p, script, { mode: 0o755 });
            fs.chmodSync(p, 0o755);
            const needsPath = p.includes(".local/bin") && !(process.env.PATH || "").includes(path.dirname(p));
            return json(res, { success: true, path: p, needsPathNote: needsPath, binDir: path.dirname(p) });
          } catch (e) { lastErr = e.message; }
        }
        return json(res, { success: false, error: "写入失败: " + lastErr }, 500);
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }
    if (url.pathname === "/api/cli/uninstall" && req.method === "POST") {
      try {
        let removed = 0;
        for (const p of CLI_CANDIDATES) {
          try { if (fs.existsSync(p)) { fs.unlinkSync(p); removed++; } } catch {}
        }
        return json(res, { success: true, removed });
      } catch (e) { return json(res, { success: false, error: e.message }, 500); }
    }

    /**
     * Google 翻译 TTS 兜底（v14.4.2）
     *
     * edge-tts 被微软 403 拦掉时（2026-11 起实测：bing / msedgeservices 两个域名、
     * 两种 DRM 版本全部 403），旧链路直接掉到系统语音——音色生硬、不像产品。
     * 这里补一层自然度明显更好的兜底，音色仍按 tl=zh-CN 走中文。
     * 单次请求上限约 200 字，按句切分后拼 mp3（mp3 帧可安全拼接）。
     */
    async function googleTtsSynthesize(text) {
      const chunks = [];
      let rest = String(text || "").trim();
      while (rest.length > 170) {
        let cut = -1;
        for (let i = 170; i >= 100; i--) { if ("。！？；，,.!?;".includes(rest[i - 1])) { cut = i; break } }
        if (cut <= 0) cut = 170;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      if (rest) chunks.push(rest);
      const bufs = [];
      for (const c of chunks) {
        const u = "https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=zh-CN&q=" + encodeURIComponent(c);
        const r = await fetch(u, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
            "Referer": "https://translate.google.com/",
          },
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw new Error("google tts " + r.status);
        const b = Buffer.from(await r.arrayBuffer());
        if (b.length < 1000) throw new Error("google tts 返回过短");
        bufs.push(b);
      }
      return Buffer.concat(bufs);
    }

    if (url.pathname === "/api/edge-tts" && req.method === "POST") {
      try {
        const { text, input, voice, speed, telephone } = await body(req);
        const spoken = text || input;
        if (!spoken) return json(res, { error: "缺少 text" }, 400);
        // v11.0.1:TTS 磁盘缓存 —— 相同文本+音色+语速第二次朗读零等待
        // v14.7：键里带上引擎档（MiMo/edge）与电话音质标记，避免换引擎后播到旧缓存
        const ttsCacheDir = path.join(DATA_DIR, "tts-cache");
        const mimoPref = !!((db.getSetting ? db.getSetting("mimo_api_key") : "") || "");
        const ttsKey = TTS_MOD.cacheKey((mimoPref ? "m|" : "e|") + (telephone ? "tel|" : "") + spoken, voice, speed);
        try {
          const hit = TTS_MOD.cacheLookup(ttsCacheDir, ttsKey);
          if (hit) {
            res.writeHead(200, { ...(corsHeaders(req) || {}), "Content-Type": hit.mime, "X-TTS-Cache": "hit" });
            res.end(hit.buf);
            return;
          }
        } catch {}
        // MiMo V2.5 TTS 优先（v14.6）：配置了 mimo_api_key 时优先走 MiMo
        // 这样通话、朗读、自动朗读四处调用全部自动升级，无需改前端
        try {
          const mimoKey = (db.getSetting ? db.getSetting("mimo_api_key") : "") || "";
          const mimoModel = (db.getSetting ? db.getSetting("mimo_tts_model") : "") || "mimo-v2.5-tts";
          const mimoVoice = (db.getSetting ? db.getSetting("mimo_tts_voice") : "") || "mimo_default";
          const mimoSing = (db.getSetting ? db.getSetting("mimo_tts_sing") : "") === "1";
          if (mimoKey) {
            const messages = [];
            // v14.7：电话音质（通话模式传 telephone:true）与音色风格指令合并进 user 消息（官方自然语言控制位）
            const style = voice && voice !== "zh-CN-XiaoxiaoNeural" ? String(voice) : "";
            const insts = [];
            if (telephone) insts.push("电话通话音质，窄带 8kHz 采样率，带轻微底噪和电话压缩质感");
            if (style && !style.startsWith("zh-")) insts.push(style);
            if (insts.length) messages.push({ role: "user", content: insts.join("；") });
            messages.push({ role: "assistant", content: mimoSing ? "(唱歌)" + spoken : spoken });
            const r = await fetch("https://api.xiaomimimo.com/v1/chat/completions", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": "Bearer " + mimoKey },
              body: JSON.stringify({ model: mimoModel, messages, audio: { format: "wav", voice: mimoVoice } }),
              signal: AbortSignal.timeout(30000),
            });
            if (r.ok) {
              const j = await r.json();
              const b64 = j?.choices?.[0]?.message?.audio?.data;
              if (b64) {
                const buf = Buffer.from(b64, "base64");
                try { TTS_MOD.cacheStore(ttsCacheDir, ttsKey, "wav", buf) } catch {}
                res.writeHead(200, { ...(corsHeaders(req) || {}), "Content-Type": "audio/wav", "X-TTS-Engine": "mimo" });
                res.end(buf);
                return;
              }
            }
            console.error("[TTS] MiMo 失败 HTTP " + (r ? r.status : "no"), "回落 edge-tts");
          }
        } catch (mimoErr) {
          console.error("[TTS] MiMo 异常,回落 edge-tts:", mimoErr.message);
        }
        // v10.8：Node 原生 Edge TTS 优先（零 python 依赖，mac-x64/Win 全平台可用，
        // 引擎随 app.asar 分发）；失败回落打包的 python edge-tts 服务（5050）。
        try {
          const nodeTTS = require("./electron/edge-tts.cjs");
          const mp3 = await nodeTTS.synthesize(spoken, voice || "zh-CN-XiaoxiaoNeural", Number(speed) || 1.0);
          try { fs.mkdirSync(path.join(DATA_DIR, "tts-cache"), { recursive: true }); fs.writeFileSync(ttsCacheFile, mp3); } catch {}
          res.writeHead(200, { ...(corsHeaders(req) || {}), "Content-Type": "audio/mpeg" });
          res.end(mp3);
          return;
        } catch (nodeErr) {
          console.error("[TTS] node-native 失败,回落系统语音:", nodeErr.message);
        }
        // 系统语音兜底（离线可用）：Edge TTS 403/断网时保证"至少能读出来"
        try {
          if (!TTS_MOD) throw new Error("TTS 模块不可用");
          const os = await TTS_MOD.osTtsSynthesize(spoken, voice, speed, ttsExecFile, path.join(DATA_DIR, "tts-tmp"));
          if (os && os.buf && os.buf.length > 0) {
            TTS_MOD.cacheStore(ttsCacheDir, ttsKey, os.ext, os.buf);
            res.writeHead(200, { ...(corsHeaders(req) || {}), "Content-Type": os.mime, "X-TTS-Engine": "os" });
            res.end(os.buf);
            return;
          }
        } catch (osErr) {
          console.error("[TTS] 系统语音不可用:", osErr.message);
        }
        // Google 兜底（v14.4.2）：edge-tts 全域名 403 时，系统语音太生硬
        try {
          const g = await googleTtsSynthesize(spoken);
          try { if (TTS_MOD) TTS_MOD.cacheStore(ttsCacheDir, ttsKey, "mp3", g) } catch { /* 缓存失败不影响播放 */ }
          res.writeHead(200, { ...(corsHeaders(req) || {}), "Content-Type": "audio/mpeg", "X-TTS-Engine": "google" });
          res.end(g);
          return;
        } catch (gErr) {
          console.error("[TTS] Google 兜底失败:", gErr.message);
        }
        // 惰性启动：首次语音请求时才拉起 Edge TTS python 进程
        try { if (globalThis.ensureEdgeTTS) await Promise.race([globalThis.ensureEdgeTTS(), new Promise((rr) => setTimeout(rr, 12000))]); } catch {}
        // TTS 进程冷启动（python 导入依赖）需数秒：带重试
        let r = null;
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            r = await fetch(`http://localhost:5050/v1/audio/speech`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ input: spoken, voice: voice || "zh-CN-XiaoxiaoNeural", speed: Number(speed) || 1.0 }),
              signal: AbortSignal.timeout(30e3),
            });
            if (r.ok) break;
          } catch (e) {
            if (attempt === 3) return json(res, { error: "TTS 服务不可达: " + e.message }, 502);
          }
          await new Promise((rr) => setTimeout(rr, 1800));
        }
        if (!r || !r.ok) return json(res, { error: "TTS 服务异常" }, 502);
        const audioBuf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, { ...(corsHeaders(req) || {}), "Content-Type": "audio/mpeg" });
        res.end(audioBuf);
        return;
      } catch (e) { return json(res, { error: e.message }, 502); }
    }

    // ─── MiMo V2.5 TTS（语音合成 + 唱歌 + 音频识别 + 上传分析）───
    // 文档: https://mimo.mi.com/docs/zh-CN/quick-start/usage-guide/audio/speech-synthesis-v2.5
    if (url.pathname === "/api/mimo/tts" && req.method === "POST") {
      const { text, voice, model, style, sing, format } = await body(req);
      if (!text) return json(res, { error: "缺少 text" }, 400);
      const apiKey = (db.getSetting ? db.getSetting("mimo_api_key") : "") || "";
      if (!apiKey) return json(res, { error: "未配置 MiMo API Key（设置 → 推理 → 语音合成）" }, 400);
      try {
        const messages = [];
        if (style) messages.push({ role: "user", content: style });
        messages.push({ role: "assistant", content: sing ? "(唱歌)" + text : text });
        const r = await fetch("https://api.xiaomimimo.com/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
          body: JSON.stringify({
            model: model || "mimo-v2.5-tts",
            messages,
            audio: { format: format || "wav", voice: voice || "mimo_default" },
          }),
          signal: AbortSignal.timeout(60000),
        });
        if (!r.ok) return json(res, { error: "MiMo TTS 请求失败: HTTP " + r.status }, 502);
        const j = await r.json();
        const b64 = j?.choices?.[0]?.message?.audio?.data;
        if (!b64) return json(res, { error: "MiMo TTS 无音频数据" }, 502);
        const mime = format === "pcm16" ? "audio/wav" : "audio/wav";
        res.writeHead(200, { "Content-Type": mime, "X-Mimo-TTS": "ok" });
        res.end(Buffer.from(b64, "base64"));
        return;
      } catch (e) {
        return json(res, { error: String(e.message || e) }, 502);
      }
    }

    // MiMo 音频识别：上传音频 → 转文字（用 mimo-v2.5-tts 的 ASR 或直接用 LLM 看图听声）
    if (url.pathname === "/api/mimo/analyze" && req.method === "POST") {
      const { audioBase64, mimeType, model } = await body(req);
      if (!audioBase64) return json(res, { error: "缺少 audioBase64" }, 400);
      const apiKey = (db.getSetting ? db.getSetting("mimo_api_key") : "") || "";
      if (!apiKey) return json(res, { error: "未配置 MiMo API Key（设置 → 推理 → 语音合成）" }, 400);
      try {
        const prefix = mimeType ? `data:${mimeType};base64,` : "data:audio/mpeg;base64,";
        const r = await fetch("https://api.xiaomimimo.com/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
          body: JSON.stringify({
            model: model || "mimo-v2.5-asr",
            messages: [{ role: "user", content: [
              { type: "input_audio", input_audio: { data: prefix + audioBase64, format: (mimeType || "mp3").includes("wav") ? "wav" : "mp3" } },
              { type: "text", text: "请识别这段音频的内容，如果是语音则转成文字，如果是音乐则描述曲目和风格。" },
            ] }],
          }),
          signal: AbortSignal.timeout(60000),
        });
        if (!r.ok) return json(res, { error: "MiMo ASR 请求失败: HTTP " + r.status }, 502);
        const j = await r.json();
        const text = j?.choices?.[0]?.message?.content;
        if (!text) return json(res, { error: "MiMo ASR 无识别结果" }, 502);
        return json(res, { success: true, text });
      } catch (e) {
        return json(res, { error: String(e.message || e) }, 502);
      }
    }

    // MiMo 电话格式 TTS：低带宽电话音质
    if (url.pathname === "/api/mimo/telephone" && req.method === "POST") {
      const { text, voice } = await body(req);
      if (!text) return json(res, { error: "缺少 text" }, 400);
      const apiKey = (db.getSetting ? db.getSetting("mimo_api_key") : "") || "";
      if (!apiKey) return json(res, { error: "未配置 MiMo API Key（设置 → 推理 → 语音合成）" }, 400);
      try {
        const r = await fetch("https://api.xiaomimimo.com/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer " + apiKey },
          body: JSON.stringify({
            model: "mimo-v2.5-tts",
            messages: [
              { role: "user", content: "电话通话音质，窄带 8kHz 采样率，带轻微底噪和电话压缩质感" },
              { role: "assistant", content: text },
            ],
            audio: { format: "wav", voice: voice || "mimo_default" },
          }),
          signal: AbortSignal.timeout(60000),
        });
        if (!r.ok) return json(res, { error: "MiMo 电话格式 TTS 失败: HTTP " + r.status }, 502);
        const j = await r.json();
        const b64 = j?.choices?.[0]?.message?.audio?.data;
        if (!b64) return json(res, { error: "无音频数据" }, 502);
        res.writeHead(200, { "Content-Type": "audio/wav", "X-Mimo-TTS": "telephone" });
        res.end(Buffer.from(b64, "base64"));
        return;
      } catch (e) {
        return json(res, { error: String(e.message || e) }, 502);
      }
    }

    // ─── v11 深度调研:服务端编排（拆检索词 → 多轮搜索 → 抓取正文 → 交叉引用报告）───
    // 服务端 LLM 调用:配置的模型优先,失败自动落免费链（与 llm-proxy 接力同一批上游）
    async function serverLLM(messages, maxTokens, temperature) {
      let cfgBase = "", cfgKey = "", cfgModel = "";
      try {
        const rows = allSettings();
        for (const r of rows) {
          if (r.key === "apiBaseUrl") cfgBase = String(r.value || "");
          if (r.key === "apiKey") cfgKey = String(r.value || "");
          if (r.key === "model") cfgModel = String(r.value || "");
        }
      } catch {}
      const chain = [];
      if (cfgBase && cfgModel && cfgKey && cfgKey.indexOf("****") < 0 && cfgKey !== "free" && cfgKey !== "keyless") {
        chain.push({ base: cfgBase, key: cfgKey, model: cfgModel });
      }
      chain.push(
        { base: "https://api.kilo.ai/api/gateway/v1", key: "free", model: "openrouter/free" },
        { base: "https://text.pollinations.ai/openai", key: "free", model: "openai-fast" },
      );
      for (const u of chain) {
        try {
          const url = /\/openai$/.test(u.base) ? u.base : `${u.base}/chat/completions`;
          const headers = { "Content-Type": "application/json" };
          if (u.key !== "free" && u.key !== "keyless" && u.key) headers["Authorization"] = `Bearer ${u.key}`;
          const r = await fetch(url, {
            method: "POST", headers,
            body: JSON.stringify({ model: u.model, messages, max_tokens: maxTokens, stream: false, temperature: temperature ?? 0.4 }),
            signal: AbortSignal.timeout(120000),
          });
          if (!r.ok) continue;
          const d = await r.json();
          const content = String(d?.choices?.[0]?.message?.content || "").trim();
          if (content) return content;
        } catch { /* 试下一家 */ }
      }
      return "";
    }
    if (url.pathname === "/api/deep-research" && req.method === "POST") {
      try {
        const { query } = await body(req);
        const q = String(query || "").trim();
        if (!q) return json(res, { error: "缺少 query" }, 400);
        res.writeHead(200, {
          ...(corsHeaders(req) || {}),
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
        });
        const sse = (obj) => { try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {} };
        // v15.3.0：调研是多路长任务，15s 心跳防中间无帧被代理掐断
        const researchHeartbeat = setInterval(() => { try { res.write(": ping\n\n") } catch {} }, 15000);
        res.on("close", () => clearInterval(researchHeartbeat));

        // 阶段一：拆检索词
        sse({ phase: "plan", detail: "正在拆解检索策略" });
        const planRaw = await serverLLM([
          { role: "system", content: '你是调研检索策划。针对用户问题给出 3-5 个搜索词：第一个必须与用户原问题几乎一致（保证相关性底线），其余从不同角度变换（可含英文视角）。只输出 JSON：{"queries":["...","..."]}，不要输出其他内容。' },
          { role: "user", content: q },
        ], 300, 0.3);
        let queries = [];
        try { queries = (JSON.parse((planRaw.match(/\{[\s\S]*\}/) || [])[0] || "{}").queries || []).map((s) => String(s).slice(0, 80)).filter(Boolean); } catch {}
        if (queries.length === 0) queries = [q];
        queries = queries.slice(0, 5);

        // 阶段二：多轮搜索
        sse({ phase: "search", total: queries.length, queries });
        const urlSet = new Map(); // url -> title
        for (let i = 0; i < queries.length; i++) {
          const qr = await web_search({ query: queries[i] });
          let found = 0;
          if (qr?.success) {
            const urls = String(qr.output || "").match(/https?:\/\/[^\s)\]"'<>]+/g) || [];
            for (const u of urls) {
              const clean = u.replace(/[.,;]+$/, "");
              if (!urlSet.has(clean) && !/bing\.com|duckduckgo\.com|google\./.test(clean)) { urlSet.set(clean, ""); found++; }
            }
          }
          sse({ phase: "search", index: i + 1, total: queries.length, query: queries[i], found });
        }

        // 阶段三：抓取正文（最多 5 篇，并行）+ 相关性过滤（查询 2 字滑窗 gram 命中判定，滤 SERP 垃圾站）
        const sources = [...urlSet.keys()].slice(0, 5);
        sse({ phase: "fetch", total: sources.length, sources });
        const qClean = q.replace(/[^\u4e00-\u9fff\w]/g, "");
        const qGrams = new Set();
        for (let i = 0; i < qClean.length - 1; i++) qGrams.add(qClean.slice(i, i + 2));
        const excerpts = [];
        await Promise.all(sources.map(async (u, i) => {
          const fr = await web_fetch({ url: u }).catch(() => null);
          let text = fr?.success ? String(fr.output || "").replace(/\n{2,}/g, "\n").slice(0, 6000) : "";
          let relevant = false;
          if (text) {
            let hits = 0;
            for (const g of qGrams) if (text.includes(g)) hits++;
            // 至少命中 2 个不同 gram 且覆盖率不过低,才算与问题相关
            relevant = hits >= Math.max(2, Math.ceil(qGrams.size * 0.08));
          }
          if (relevant) excerpts.push({ url: u, ok: true, text });
          sse({ phase: "fetch", index: i + 1, total: sources.length, url: u, ok: !!fr?.success, relevant });
        }));

        // 阶段四：交叉引用报告
        sse({ phase: "write", detail: "正在撰写带引用的报告" });
        const excerptBlock = excerpts
          .filter((e) => e.ok && e.text.length > 200)
          .map((e, i) => `【来源 ${i + 1}】${e.url}\n${e.text}`)
          .join("\n\n---\n\n");
        let report = "";
        if (excerptBlock) {
          report = await serverLLM([
            { role: "system", content: "你是深度调研员。基于给定的网络来源撰写一份结构化中文调研报告（markdown）：\n# 结论先行\n# 关键发现（分点，每个事实标注来源编号如 [1]）\n# 分歧与不确定性\n# 参考来源（列 URL）\n要求：只依据给定来源，不编造；来源之间有出入时明确指出；语言精炼。" },
            { role: "user", content: `调研问题：${q}\n\n来源与正文：\n\n${excerptBlock.slice(0, 40000)}` },
          ], 3000, 0.4);
        }
        if (!report) {
          // 兜底：模型不可用时给出来源清单
          report = `# 调研原始结果：${q}\n\n（报告生成服务暂不可用，以下为检索到的来源列表）\n\n${sources.map((u, i) => `${i + 1}. ${u}`).join("\n")}`;
        }
        // 落盘
        let file = "";
        try {
          const dir = path.join(DATA_DIR, "research");
          fs.mkdirSync(dir, { recursive: true });
          file = path.join(dir, `${Date.now()}.md`);
          fs.writeFileSync(file, `# 深度调研：${q}\n\n${report}\n`, "utf-8");
        } catch {}
        sse({ done: true, report, sources, file: path.basename(file || "") });
        clearInterval(researchHeartbeat);
        res.end();
      } catch (e) {
        try { res.write(`data: ${JSON.stringify({ error: String(e?.message || e) })}\n\n`); } catch {}
        clearInterval(researchHeartbeat);
        res.end();
      }
      return;
    }

    // ─── 深度调研历史：列表 / 读取 / 删除 ───
    // 报告由 /api/deep-research 落盘到 DATA_DIR/research/<时间戳>.md，
    // 这里只做受控的列举与读取：文件名一律走 resolveWithin 风格的白名单校验，
    // 不允许带路径分隔符，杜绝 ../../ 越权读文件
    var RESEARCH_DIR = path.join(DATA_DIR, "research");
    if (url.pathname === "/api/research/history" && req.method === "GET") {
      try {
        var items = [];
        if (fs.existsSync(RESEARCH_DIR)) {
          var entries = fs.readdirSync(RESEARCH_DIR).filter((f) => f.endsWith(".md"));
          for (var f of entries) {
            var st = fs.statSync(path.join(RESEARCH_DIR, f));
            var title = "";
            try {
              // 只取首行：报告正文第一行可能就是模型的思考过程残文，
              // 多读几行会把正文吞进标题
              var first = fs.readFileSync(path.join(RESEARCH_DIR, f), "utf-8").split("\n")[0] || "";
              var m = first.match(/深度调研[：:]\s*(.{1,120})/);
              if (m) title = m[1].trim();
            } catch {}
            items.push({
              file: f,
              at: st.mtime.toISOString(),
              ts: parseInt(f.replace(/\.md$/, ""), 10) || st.mtimeMs,
              title: title || "未命名调研",
              size: st.size,
            });
          }
          items.sort((a, b) => b.ts - a.ts);
        }
        return json(res, { items: items.slice(0, 100) });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname.startsWith("/api/research/history/") && req.method === "GET") {
      var want = decodeURIComponent(url.pathname.slice("/api/research/history/".length));
      // 只接受纯文件名：拒绝任何带分隔符或 .. 的输入
      if (!/^[\w.-]+\.md$/.test(want) || want.includes("..")) {
        return json(res, { error: "非法文件名" }, 400);
      }
      var full = path.resolve(RESEARCH_DIR, want);
      if (!full.startsWith(path.resolve(RESEARCH_DIR) + path.sep)) return json(res, { error: "非法文件名" }, 400);
      if (!fs.existsSync(full)) return json(res, { error: "报告不存在" }, 404);
      try {
        var text = fs.readFileSync(full, "utf-8");
        return json(res, { file: want, content: text });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname.startsWith("/api/research/history/") && req.method === "DELETE") {
      var del = decodeURIComponent(url.pathname.slice("/api/research/history/".length));
      if (!/^[\w.-]+\.md$/.test(del) || del.includes("..")) {
        return json(res, { error: "非法文件名" }, 400);
      }
      var dpath = path.resolve(RESEARCH_DIR, del);
      if (!dpath.startsWith(path.resolve(RESEARCH_DIR) + path.sep)) return json(res, { error: "非法文件名" }, 400);
      try {
        if (fs.existsSync(dpath)) await fsp.unlink(dpath);
        return json(res, { success: true });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }

    // ─── 一键备份导出 / 导入 ───
    // 备份范围与体积预览（v12.1）：让用户在导出前知道"会导出什么、多大"
    if (url.pathname === "/api/backup/stats" && req.method === "GET") {
      try {
        if (!hasDb) return json(res, { error: "db unavailable" }, 503);
        const sessions = db.listSessions() || [];
        let messages = 0;
        for (const ses of sessions) messages += (db.getMessages(ses.id) || []).length;
        const settings = (db.getAllSettings() || []).length;
        const memories = (db.getAllMemories() || []).length;
        // 知识库与技能按目录条目估算
        const countDir = (dir) => { try { return fs.readdirSync(dir).length } catch { return 0 } };
        const knowledge = countDir(path.join(DATA_DIR, "knowledge"));
        const skills = countDir(path.join(LYCLAW_HOME, "skills"));
        return json(res, {
          // 注意：这里必须是"数量"而不是数组本身。
          // sessions 变量是会话数组，直接塞进去会让前端拿到一整个列表当计数用
          settings, sessions: sessions.length, messages, memory: memories, knowledge, skills,
          // 体积按实际 JSON 序列化长度估，别让用户对"预计大小"产生怀疑
          bytes: {
            settings: JSON.stringify(db.getAllSettings() || []).length,
            sessions: JSON.stringify(sessions).length + JSON.stringify(sessions.map(x => db.getMessages(x.id) || [])).length,
            memory: JSON.stringify(db.getAllMemories() || []).length,
            knowledge: 0,
            skills: 0,
          },
        });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/backup/auto-list" && req.method === "GET") {
      // 自动备份历史（v14.8）：列 ~/.lyclaw/backups 下 jutian-backup-*.json
      try {
        const dir = path.join(os.homedir(), ".lyclaw", "backups");
        if (!fs.existsSync(dir)) return json(res, { items: [] });
        const re = /^jutian-backup-\d{8}-\d{6}\.json$/;
        const items = fs.readdirSync(dir).filter((f) => re.test(f)).sort().reverse().map((f) => {
          let sessions = 0, size = 0;
          try {
            size = fs.statSync(path.join(dir, f)).size;
            const head = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8").slice(0, 2000000));
            sessions = Object.keys(head.sessions || {}).length;
          } catch { /* 损坏文件标 0 */ }
          return { file: f, size, sessions };
        });
        return json(res, { items, dir });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/backup/auto-restore" && req.method === "POST") {
      // 从自动备份文件恢复（v14.8）：文件名白名单校验，路径拼接防目录穿越
      try {
        if (!hasDb) return json(res, { error: "本地数据库不可用" }, 503);
        const b = await body(req);
        const file = String(b.file || "");
        if (!/^jutian-backup-\d{8}-\d{6}\.json$/.test(file)) return json(res, { error: "文件名不合法" }, 400);
        const fp = path.join(os.homedir(), ".lyclaw", "backups", file);
        if (!fs.existsSync(fp)) return json(res, { error: "备份文件不存在" }, 404);
        const data = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (!data.sessions) return json(res, { error: "备份文件格式不正确" }, 400);
        let restored = 0;
        for (const ses of data.sessions) {
          try {
            const exist = db.getSession ? db.getSession(ses.id) : null;
            if (exist) continue; // 已存在跳过（不覆盖现数据）
            db.createSession(ses.id, ses.title || "恢复会话");
            restored++;
          } catch { /* 跳过失败项 */ }
        }
        for (const [sid, msgs] of Object.entries(data.messages || {})) {
          try {
            const arr = Array.isArray(msgs) ? msgs : [];
            for (const m of arr) {
              db.addMessage(db.genId(), sid, m.role, m.content || "", m.thinking || "",
                typeof m.tool_calls === "string" ? m.tool_calls : JSON.stringify(m.tool_calls || []),
                m.tool_call_id || "");
            }
          } catch { /* 会话不在库中，跳过 */ }
        }
        return json(res, { ok: true, restored });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/backup/export" && req.method === "GET") {
      try {
        if (!hasDb) return json(res, { error: "db unavailable" }, 500);
        const sessions = db.listSessions();
        const messages = {};
        for (const ses of sessions) messages[ses.id] = db.getMessages(ses.id);
        const settingsRows = db.getAllSettings();
        const settingsObj = Object.fromEntries(settingsRows.map((r) => [r.key, r.value]));
        const memories = db.getAllMemories();
        return jsonRaw(res, { version: 1, exported_at: new Date().toISOString(), sessions, messages, settings: settingsObj, memories });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/backup/import" && req.method === "POST") {
      try {
        // 数据库不可用时明确报错：此前会抛 TypeError（reading 'listSessions'），
        // 用户看到的是内部错误而不是「数据库没起来，请重启应用」
        if (!hasDb) return json(res, { error: "本地数据库不可用，无法导入。请重启应用后重试。" }, 503);
        const data = await body(req);
        if (!data.sessions) return json(res, { error: "备份文件格式不正确" }, 400);
        let ns = 0, nm = 0, skipped = 0;
        // 导入的会话 id 可能与现有数据冲突。底层 createSession 是
        // INSERT OR REPLACE —— 直接导入会静默覆盖当前会话，用户以为在
        // "恢复备份"，实际把现有数据冲掉了。冲突时改开新 id 并注明来源。
        const existing = new Set((db.listSessions() || []).map((s) => s.id));
        const idMap = new Map();
        for (const ses of (data.sessions || [])) {
          let id = ses.id;
          if (!id) { id = db.genId(); }
          else if (existing.has(id)) {
            id = db.genId();
            skipped++;
          }
          idMap.set(ses.id, id);
          db.createSession(id, ses.title || "导入会话");
          ns++;
        }
        for (const [sid, msgs] of Object.entries(data.messages || {})) {
          // 消息归属的会话必须存在：备份文件可能被手工编辑过，
          // 写入孤儿消息后界面上永远看不到，却占着库
          const targetSid = idMap.get(sid) || (existing.has(sid) ? sid : null);
          if (!targetSid) continue;
          for (const m of (msgs || [])) {
            db.addMessage(m.id || db.genId(), targetSid, m.role, m.content || "", m.thinking || "", typeof m.tool_calls === "string" ? m.tool_calls : JSON.stringify(m.tool_calls || []), m.tool_call_id || "");
            nm++;
          }
        }
        for (const [k, v] of Object.entries(data.settings || {})) {
          // 旧版（掩码导出时期）的备份文件里密钥是 ****，跳过以免把掩码写回库
          if (isMasked(v)) continue;
          db.setSetting(k, String(v));
        }
        for (const mem of (data.memories || [])) db.setMemory(mem.key || db.genId(), mem.value || "");
        return json(res, { ok: true, sessions: ns, messages: nm, renamed: skipped });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }

    // ─── 知识库 RAG ───
    // embeddings 代理：按设置自动选地址与密钥（未配置时明确报错）
    async function kbEmbedTexts(texts) {
      const rows = allSettings();
      const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
      const base = st.apiBaseUrl || "";
      const key = st.apiKey || "";
      const model = st.embeddingModel || "";
      if (!base || !key || !model) throw new Error("未配置模型服务（知识库检索需要 embedding 模型）");
      const res = await fetch(`${base}/embeddings`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, input: texts }),
        signal: AbortSignal.timeout(60e3),
      });
      if (!res.ok) throw new Error(`embeddings ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const d = await res.json();
      return (d.data || []).map((x) => x.embedding);
    }
    function kbSplitChunks(text) {
      const CHUNK = 800, OVERLAP = 100;
      const clean = text.replace(/\r/g, "");
      if (clean.length <= CHUNK) return clean ? [clean] : [];
      const out = [];
      let i = 0;
      while (i < clean.length) { out.push(clean.slice(i, i + CHUNK)); i += CHUNK - OVERLAP; }
      return out;
    }
    function kbCosine(a, b) {
      let dot = 0, na = 0, nb = 0;
      const n = Math.min(a.length, b.length);
      for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
      return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-9);
    }
    const KB_TEXT_EXTS = [".md", ".txt", ".py", ".js", ".ts", ".tsx", ".jsx", ".json", ".html", ".css", ".cjs", ".mjs", ".sh", ".yaml", ".yml", ".csv", ".log", ".sql"];
    const KB_SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "__pycache__", "release"]);

    if (url.pathname === "/api/kb/entries" && req.method === "GET") {
      // jsondb 也实现了 listKbEntries/kbBacklinks（v14.11.2）
      try {
        const rows = db.listKbEntries();
        const all = rows.map((e) => ({ ...e, tags: JSON.parse(e.tags || "[]"), links: JSON.parse(e.links || "[]"), backlinkCount: db.kbBacklinks(e.id).length }));
        return json(res, { entries: all });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/kb/entry" && req.method === "POST") {
      try {
        const { title, content, tags, link_titles, id, source, notebook, pinned, icon } = await body(req);
        if (!title) return json(res, { error: "缺少 title" }, 400);
        const result = await save_knowledge({ title, content, tags, link_titles, id, source: source === "ai" ? "ai" : "user", notebook, pinned, icon });
        return json(res, result);
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/kb/reindex" && req.method === "POST") {
      try {
        // v14.11.2：降级端也可 reindex（分块真落盘，仅无向量）
        const es = db.listKbEntries();
        let chunks = 0, notes = 0;
        for (const e of es) { const c = await kbIndexEntry(e.id, e.title, e.content || ""); chunks += c; notes++ }
        return json(res, { ok: true, notes, chunks });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/kb/notebooks" && req.method === "GET") {
      // jsondb 也实现了 kbNotebooks（v14.11.2）
      try { return json(res, { notebooks: db.kbNotebooks() }); }
      catch (e) { return json(res, { error: e.message }, 500); }
    }
/** 截取命中位置附近的片段（全局搜索专用，避免与既有 snippetAround 重名） */
function gsSnippet(text, idx, len, span = 60) {
  const a = Math.max(0, idx - span);
  const b = Math.min(text.length, idx + len + span);
  const prefix = a > 0 ? "…" : "";
  const suffix = b < text.length ? "…" : "";
  return prefix + text.slice(a, b).replace(/\s+/g, " ").trim() + suffix;
}

/**
 * 全局搜索（v14.1）：会话标题/正文、长期记忆、知识库、工作区文件一次查完。
 * 结果分组返回，前端在 Cmd+K 里就地展示——比「先想清楚内容在哪再换页面」快得多。
 * 扫描有上限（会话 300 个 / 消息 8000 条 / 每组 8 条），避免大库把 UI 拖住。
 */
async function globalSearch(q, limit = 8) {
  const needle = String(q || "").trim();
  const out = { sessions: [], memories: [], kb: [], files: [] };
  if (!needle) return out;
  const lower = needle.toLowerCase();

  // 1) 会话：标题命中优先，其次正文
  try {
    const sessions = hasDb ? db.listSessions() : (loadJson("sessions.json").items || []);
    let scanned = 0;
    for (const s of sessions.slice(0, 300)) {
      if (out.sessions.length >= limit) break;
      const title = String(s.title || "");
      if (title.toLowerCase().includes(lower)) {
        out.sessions.push({ id: s.id, title: title || "未命名会话", snippet: "", ts: s.updated_at || s.created_at, by: "title" });
        continue;
      }
      if (!hasDb) continue;
      let msgs = [];
      try { msgs = db.getMessages(s.id) || [] } catch { continue }
      for (const m of msgs) {
        scanned++;
        const c = typeof m.content === "string" ? m.content : "";
        const i = c.toLowerCase().indexOf(lower);
        if (i >= 0) {
          out.sessions.push({ id: s.id, title: title || "未命名会话", snippet: gsSnippet(c, i, needle.length), ts: m.created_at || s.updated_at, by: "content" });
          break;
        }
      }
      if (scanned > 8000) break;
    }
  } catch {}

  // 2) 长期记忆（角色记忆是独立域，不混进来）
  try {
    const rows = hasDb ? db.getAllMemories() : Object.entries(loadJson("memories.json")).map(([key, value]) => ({ key, value }));
    for (const r of rows) {
      if (out.memories.length >= limit) break;
      if (String(r.key).startsWith("persona:")) continue;
      const k = String(r.key), v = String(r.value || "");
      if ((k + " " + v).toLowerCase().includes(lower)) out.memories.push({ id: k, title: k, snippet: v.slice(0, 160) });
    }
  } catch {}

  // 3) 知识库
  try {
    if (hasDb && db.kbAll) {
      const rows = db.kbAll() || [];
      for (const r of rows) {
        if (out.kb.length >= limit) break;
        const text = String(r.chunk || "");
        const path0 = String(r.path || "");
        const i = (path0 + " " + text).toLowerCase().indexOf(lower);
        if (i >= 0) out.kb.push({ id: String(r.id || path0), title: path0 || "知识库", snippet: gsSnippet(text, Math.max(0, i - path0.length), needle.length) });
      }
    }
  } catch {}

  // 4) 工作区文件：复用 search_content（已带依赖目录排除与截断保护）
  try {
    // 转义正则元字符，用户输入按字面搜索（回调形式：避免替换串里的特殊符号被展开）
    const safe = needle.replace(/[.*+?^${}()|[\]\\]/g, (ch) => "\\" + ch);
    const root = globalWorkDir || DEFAULT_WORKSPACE;
    const r = await executeToolCore("search_content", { path: root, pattern: safe });
    if (r && r.success && r.output) {
      for (const line of String(r.output).split("\n")) {
        if (out.files.length >= limit) break;
        const m = line.match(/^(.*?):(\d+):(.*)$/);
        if (!m) continue;
        out.files.push({ id: m[1], title: m[1], snippet: m[3].trim().slice(0, 160), line: Number(m[2]) });
      }
    }
  } catch {}

  return out;
}

    // 全局搜索（v14.1）：Cmd+K 里就地查会话/记忆/知识库/文件
    if (url.pathname === "/api/search/global" && req.method === "GET") {
      const q = url.searchParams.get("q") || "";
      const limit = Math.min(20, Math.max(1, Number(url.searchParams.get("limit")) || 8));
      try { return json(res, { q, ...(await globalSearch(q, limit)) }); }
      catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/kb/search-notes" && req.method === "GET") {
      // jsondb 也实现了 kbSearchNotes（v14.11.2）
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return json(res, { results: [] });
      try { return json(res, { results: db.kbSearchNotes(q) }); }
      catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname.startsWith("/api/kb/entry/") && req.method === "DELETE") {
      try { db.deleteKbEntry(url.pathname.split("/").pop()); kbBump(); return json(res, { ok: true }); }
      catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/kb/status" && req.method === "GET") {
      // v14.11.2：jsondb 也实现了 kbAll（分块真落盘）
      const rows = db.kbAll();
      const files = [...new Set(rows.map((r) => r.path))];
      return json(res, { chunks: rows.length, files: files.length, paths: files.slice(0, 200) });
    }
    if (url.pathname === "/api/kb/clear" && req.method === "POST") {
      // v14.11.2：jsondb 也实现了 kbClear
      db.kbClear(); kbBump();
      return json(res, { ok: true });
    }
    if (url.pathname === "/api/kb/ingest" && req.method === "POST") {
      try {
        const { folder } = await body(req);
        if (!folder) return json(res, { error: "缺少 folder" }, 400);
        // v14.11.2：降级端也允许 ingest（分块落盘，向量为空、检索走全文）
        const fsMod = await import("fs");
        const pathMod = await import("path");
        const files = [];
        (function walk(dir, depth) {
          if (depth > 6) return;
          let entries = [];
          try { entries = fsMod.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (e.name.startsWith(".")) continue;
            const full = pathMod.join(dir, e.name);
            if (e.isDirectory()) { if (!KB_SKIP_DIRS.has(e.name)) walk(full, depth + 1); continue; }
            if (!KB_TEXT_EXTS.includes(pathMod.extname(e.name).toLowerCase())) continue;
            try { if (fsMod.statSync(full).size > 1024 * 1024) continue; } catch { continue; }
            files.push(full);
            if (files.length >= 120) return;
          }
        })(folder, 0);
        let totalChunks = 0;
        for (const fp of files) {
          db.kbDeleteByPath(fp); kbBump();
          let text = "";
          try { text = fsMod.readFileSync(fp, "utf-8"); } catch { continue; }
          const chunks = kbSplitChunks(text).slice(0, 120);
          if (chunks.length === 0) continue;
          for (let i = 0; i < chunks.length; i += 16) {
            const batch = chunks.slice(i, i + 16);
            const vectors = await kbEmbedTexts(batch);
            batch.forEach((ck, j) => { db.kbInsert(fp, ck, vectors[j] || []); totalChunks++; });
          if (batch.length) kbBump();
          }
        }
        return json(res, { ok: true, files: files.length, chunks: totalChunks });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }
    if (url.pathname === "/api/kb/search" && req.method === "POST") {
      try {
        const { query, topK } = await body(req);
        if (!query) return json(res, { error: "缺少 query" }, 400);
        // v14.11.2：降级端无嵌入模型 → 诚实降级为全文匹配（数据不丢，仍可检索）
        if (!sharedDb) {
          const q = String(query).toLowerCase();
          const hits = (db.kbAll() || []).filter(r => String(r.chunk || "").toLowerCase().includes(q))
            .slice(0, Math.min(topK || 4, 8))
            .map(r => ({ path: r.path, chunk: r.chunk, score: 1 }));
          return json(res, { hits, degraded: "fulltext" });
        }
        if (db.kbCount() === 0) return json(res, { hits: [] });
        const [qv] = await kbEmbedTexts([String(query).slice(0, 1000)]);
        const rows = kbRowsCached();
        const hits = rows
          .map((r) => ({ path: r.path, chunk: r.chunk, score: kbCosine(qv, r.vec) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, Math.min(topK || 4, 8));
        return json(res, { hits });
      } catch (e) { return json(res, { error: e.message }, 500); }
    }

    await serveStatic(req, res);
  } catch (e2) {
    // v16.8.2 独立模式实测：静态处理可能已写过响应头，二次 json 触发 ERR_HTTP_HEADERS_SENT
    if (!res.headersSent) json(res, { error: e2.message }, 500); else { try { res.end() } catch {} }
  }


// ─── 自动备份（v14.8）───
// daily=每天一次；weekly=每 7 天一次。导出完整备份到 ~/.lyclaw/backups，保留最近 4 份。
async function autoBackupTick() {
  try {
    if (!hasDb) return;
    const mode = String(db.getSetting("autoBackup") || "off");
    if (mode !== "daily" && mode !== "weekly") return;
    const dir = path.join(os.homedir(), ".lyclaw", "backups");
    fs.mkdirSync(dir, { recursive: true });
    const intervalMs = mode === "daily" ? 24 * 3600e3 : 7 * 24 * 3600e3;
    const re = /^jutian-backup-\d{8}-\d{6}\.json$/;
    const files = fs.readdirSync(dir).filter((f) => re.test(f)).sort();
    const last = files[files.length - 1];
    if (last) {
      const m = last.match(/(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/);
      if (m) {
        const lastTs = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
        if (Date.now() - lastTs < intervalMs) return;
      }
    }
    const sessions = db.listSessions();
    const messages = {};
    for (const ses of sessions) messages[ses.id] = db.getMessages(ses.id);
    const settingsObj = Object.fromEntries(db.getAllSettings().map((r) => [r.key, r.value]));
    const memories = db.getAllMemories();
    const payload = { version: 1, exported_at: new Date().toISOString(), sessions, messages, settings: settingsObj, memories, auto: true };
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const name = "jutian-backup-" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + "-" + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + ".json";
    fs.writeFileSync(path.join(dir, name), JSON.stringify(payload));
    const all = fs.readdirSync(dir).filter((f) => re.test(f)).sort();
    for (const old of all.slice(0, Math.max(0, all.length - 4))) {
      try { fs.unlinkSync(path.join(dir, old)); } catch {}
    }
    pushServerNotice({ type: "system", title: "自动备份完成", body: "已导出 " + sessions.length + " 个会话到 " + name });
  } catch (e) {
    console.error("[auto-backup]", (e && e.message) || e);
  }
}
setTimeout(autoBackupTick, 90 * 1000);
setInterval(autoBackupTick, 3600 * 1000);
}); // ← createServer 回调闭合（v18.9.0 拆出 httpServer 变量以挂 upgrade/VNC 桥）

// ─── 远程桌面 WS 桥（v18.9.0）：/api/devices/vnc = noVNC(浏览器) ⇄ 本机 VNC 服务 ───
// websockify 语义：WS binary 帧与 VNC TCP 流逐字节双向转发。macOS 开「屏幕共享」
// （127.0.0.1:5900）即可用；云隧道透传 WebSocket，外网浏览器可连。
// 端口可用环境变量 VNC_PORT 覆盖。认证：?t= 配对令牌（远程浏览器）或
// X-App-Token（Electron webRequest 对 upgrade 请求同样注入）。
try {
  const WS_LIB = require("ws");
  const NET_LIB = require("net");
  const VNC_PORT = parseInt(process.env.VNC_PORT || "5900", 10) || 5900;
  const wss = new WS_LIB.Server({ noServer: true });
  httpServer.on("upgrade", (req, socket, head) => {
    let u;
    try { u = new URL(req.url || "/", "http://localhost"); } catch { socket.destroy(); return; }
    if (u.pathname !== "/api/devices/vnc") { socket.destroy(); return; }
    const __supT = u.searchParams.get("t") || String(req.headers["x-remote-token"] || "");
    const __appT = String(req.headers["x-app-token"] || "");
    // v18.9.2：桌面 Electron 窗口自己打开远程桌面时，webRequest 注入不一定覆盖 ws
    // upgrade 请求——回环 + Electron UA 放行（与 App 门卫保底通道同语义：浏览器
    // 无法伪造 User-Agent）。
    const __upElec = /Electron\/\d+/.test(String(req.headers["user-agent"] || ""))
      && String(req.socket.remoteAddress || "").indexOf("127.0.0.1") >= 0;
    const __ok = (__upElec) || (__appT && APP_UI_TOKEN && __appT === APP_UI_TOKEN) || (__supT && __supT === deviceRemoteToken());
    if (!__ok) { try { socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n"); } catch {} socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (client) => {
      const tcp = NET_LIB.connect({ host: "127.0.0.1", port: VNC_PORT }, () => { /* VNC 就绪，开始桥接 */ });
      // v18.9.4：安全类型改写——macOS 屏幕共享提供 [30(ARD),33,36,2(VNCAuth),35]，
      // noVNC 按服务端顺序选第一个支持的=30(ARD)，而 ARD 认证依赖 crypto.subtle
      // （仅安全上下文/TLS 可用）——局域网 http 下「密码正确也过不了」的根因。
      // 这里在桥接层把类型列表过滤成只留 2(VNCAuth)，noVNC 即可用 VNCAuth 密码
      // （就是一键配置时 kickstart -vncpw 设的 legacy VNC 密码）完成认证。
      // 状态：0=等服务端版本串 1=等类型列表(需客户端发 0x01 请求) 2=已改写透传
      // 健壮性：只有客户端**明确请求**类型列表才改写——RFB 3.3 无此阶段（服务端
      // 直接发认证挑战），避免把挑战字节误判成类型列表。
      let vncHs = 0
      let verBuf = Buffer.alloc(0)
      let askedTypes = false
      client.on("message", (d: Buffer) => {
        try {
          const b = Buffer.isBuffer(d) ? d : Buffer.from(String(d))
          // 客户端请求类型列表（1 字节 0x01）→ 标记，下一次 tcp 数据即类型列表
          if (vncHs === 1 && b.length === 1 && b[0] === 1) askedTypes = true
          tcp.write(b)
        } catch {}
      })
      tcp.on("data", (d: Buffer) => {
        try {
          if (client.readyState !== 1) return
          if (vncHs < 2) {
            const merged = verBuf.length ? Buffer.concat([verBuf, d]) : d
            if (vncHs === 0) {
              const nl = merged.indexOf(10)
              // RFB 版本串形如 "RFB 003.008\n"（12 字节）。恶性/故障服务端一直
              // 不发换行会让 verBuf 无限增长——设 256 字节上限，超限直接断连，
              // 避免单条长连接把主进程内存吃光。
              if (nl < 0) {
                if (merged.length > 256) { bye(); return }
                verBuf = merged; return
              } // 版本串未收全，攒着
              verBuf = Buffer.alloc(0)
              vncHs = 1
              const ver = merged.slice(0, nl + 1)
              const rest = merged.slice(nl + 1)
              client.send(ver)
              if (!rest.length) return
              d = rest
            }
            if (vncHs === 1 && askedTypes && d.length >= 2 && d[0] >= 1 && d[0] <= 16 && d[0] <= d.length - 1) {
              // 类型列表：[count][types...]——只保留 VNCAuth(2)
              const types = [...d.slice(1, 1 + d[0])]
              if (types.includes(2)) {
                client.send(Buffer.from([1, 2]))
              } else {
                client.send(d) // 服务端不支持 VNCAuth，原样透传（让 noVNC 如实报错）
              }
              vncHs = 2
              return
            }
            vncHs = 2 // 非预期报文（如 RFB 3.3 直接认证），透传
          }
          client.send(d)
        } catch {}
      })
      const bye = () => { try { client.close() } catch {} try { tcp.destroy() } catch {} };
      client.on("close", bye); client.on("error", bye);
      tcp.on("close", bye); tcp.on("error", bye);
    });
  });
} catch (e) { console.error("VNC 桥初始化失败:", e.message); }

httpServer.listen(PORT, () => {
  console.log(`[boot] 入口→端口就绪: ${__bootMs()}`);
  console.log(`
  \u{1F43E} \u8001\u6538 Agent v2 \u2014 http://localhost:${PORT}
  ${Object.keys(TOOLS).length} tools | \u5355\u8FDB\u7A0B | \u4F4E\u5185\u5B58
  `);
  // ─── 多设备互联（v18.8）：监听成功后再广播 mDNS（端口已确定）───
  // 失败只降级（局域网发现不可用），绝不影响主服务；退出清理见下方 stopDevicesHub。
  if (DEVICES_HUB) {
    try {
      DEVICES_HUB.startDevicesHub({ port: PORT, version: PKG.version, hostname: os.hostname(), getRemoteToken: deviceRemoteToken, dataDir: DATA_DIR });
      console.log("→ 设备中心已启动（mDNS: _jutian-agent._tcp）");
    } catch (e) { console.error("[devices] 启动失败:", (e && e.message) || e); }
  }
  // ─── BoxPlay 预装（v19.2.0）：延后 1.2s 不占启动关键路径；幂等、失败静默 ───
  if (boxplay) {
    setTimeout(() => {
      try {
        const r = ensureBoxplayIntegration();
        if (r.ok) console.log(`[boxplay] 集成就绪 cli=${r.cli} mcp=${r.mcp} skills=${(r.skills?.installed || []).join(",") || "skipped"}`);
        else console.log(`[boxplay] 跳过：${r.error}`);
      } catch (e) { console.error("[boxplay] provision error:", (e as Error).message); }
    }, 1200);
  }
  // ─── jtagent one 自动同步（v19.3.0）：启动 5s 后拉一次 + 每 60s 轮询 ───
  if (jtagentOne) {
    try {
      jtagentOne.startAutoSync();
      setTimeout(() => {
        try {
          const st = jtagentOne.status();
          if (st.loggedIn && st.hasAccount && st.autoSync) jtagentOne.sync({}).catch(() => {});
        } catch { /* ignore */ }
      }, 5000);
    } catch (e) { console.error("[jtagent-one] 自动同步启动失败:", (e as Error).message); }
  }
});

// ─── 定时任务执行器（每 30s 检查一次，到点真实执行）───
// ─── 服务端通知桥（v7.0）：notices.json 供渲染层合并进通知中心 ───
const NOTICE_FILE = () => path.join(DATA_DIR, "notices.json");
function pushServerNotice(n) {
  try {
    let list = [];
    try { list = JSON.parse(fs.readFileSync(NOTICE_FILE(), "utf-8")); if (!Array.isArray(list)) list = []; } catch {}
    list.unshift({ id: "n_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), ts: Date.now(), read: false, ...n });
    fs.writeFileSync(NOTICE_FILE(), JSON.stringify(list.slice(0, 50)));
  } catch {}
}

// ─── 应用公告拉取（v11.7）：GitHub docs/notice.md ────────────────────────────
//
// 设计：
//   - 公告文件放 GitHub 仓库 docs/notice.md，Pages 与 raw 两个域名互为镜像
//     （国内网络 raw.githubusercontent 常被墙，Pages 走 github.io 相对稳；
//     两个都失败再用 gh 加速镜像兜底）
//   - 结果缓存到 ~/.lyclaw/data/announcement.json，TTL 6 小时——
//     进应用每次都会请求，但不该每次都出网；离线时回缓存
//   - 解析器（shared/announcement.ts）负责格式与 id，服务端只管取+缓存
const ANNOUNCE_FILE = path.join(DATA_DIR, "announcement.json");
const ANNOUNCE_SOURCES = [
  "https://deepseekv5.github.io/jutian-agent/notice.md",
  "https://raw.githubusercontent.com/deepseekv5/jutian-agent/main/docs/notice.md",
  "https://gh-proxy.com/https://raw.githubusercontent.com/deepseekv5/jutian-agent/main/docs/notice.md",
];
var _announceTtlMs = 15 * 60 * 1000; // 公告要能及时触达：6h 太长，压到 15 分钟
function readAnnounceCache() {
  try { return JSON.parse(fs.readFileSync(ANNOUNCE_FILE, "utf-8")); } catch { return null; }
}
function writeAnnounceCache(obj) {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(ANNOUNCE_FILE, JSON.stringify(obj)); } catch {}
}
async function fetchAnnouncementText() {
  for (const src of ANNOUNCE_SOURCES) {
    try {
      const r = await fetch(src, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) continue;
      const t = await r.text();
      if (t && t.trim()) return t;
    } catch { /* 换下一个源 */ }
  }
  return "";
}
async function getAnnouncement(forceFresh) {
  // 缓存形状是扁平的 { announcement, fetchedAt }（见 writeAnnounceCache(data)）。
  // 读取必须展开 cache 本身。之前两条都写成 ...cache.data——cache 没有 .data 层，
  // 展开 undefined 等于什么都没带，于是命中 6h 缓存的请求全部回 announcement 缺失，
  // 横幅只在缓存刚写入那一次显示、之后每次进应用都消失（实测复现）。
  const cache = readAnnounceCache();
  const fresh = cache && Date.now() - (cache.fetchedAt || 0) < _announceTtlMs;
  if (fresh && !forceFresh) return { ok: true, announcement: cache.announcement || null, cached: true };
  const text = await fetchAnnouncementText();
  if (!text) {
    // 出网失败：有旧缓存就用旧的（哪怕过期），没有就返回"无公告"。
    // 关键是不能因为取不到公告就弹错误——公告是锦上添花。
    if (cache) return { ok: true, announcement: cache.announcement || null, cached: true };
    return { ok: true, announcement: null };
  }
  const parsed = ANNOUNCE_MOD ? ANNOUNCE_MOD.parseNoticeMd(text) : null;
  const data = { announcement: parsed, fetchedAt: Date.now() };
  writeAnnounceCache(data);
  return { ok: true, ...data, cached: false };
}

/** 定时任务可用的工具白名单（v14）：任务由用户创建，但仍限制在可审计集合内——
 *  不开 screenshot / 剪贴板这类桌面交互工具（无人值守时点错窗口代价太大）。 */
const TASK_TOOL_ALLOW = [
  "read_file", "write_file", "append_file", "edit_file", "list_dir", "search_content", "search_files",
  "shell", "web_search", "web_fetch", "http_request", "json_process", "text_tools",
  "recall", "save_knowledge",
];

let __taskToolCache = null;
function loadTaskToolSchemas() {
  if (__taskToolCache) return __taskToolCache;
  try {
    const p = path.join(__dirname, "src/shared/builtin-tools.json");
    const all = JSON.parse(fs.readFileSync(p, "utf-8"));
    __taskToolCache = all
      .filter((t) => TASK_TOOL_ALLOW.includes(t.name))
      .map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  } catch (e) {
    console.error("[scheduler] 工具 schema 读取失败:", e.message);
    __taskToolCache = [];
  }
  return __taskToolCache;
}

/* ─── Webhook 集成（v14.2）：结果推出去、外部事件触发进来 ─── */
function hookSettings() {
  const rows = allSettings();
  const st = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    url: String(st.webhook_url || "").trim(),
    events: String(st.webhook_events || "task_done,task_error,wf_done,wf_error").split(",").map((x) => x.trim()).filter(Boolean),
    token: String(st.hook_token || ""),
  };
}

/** 出站 Webhook：fire-and-forget，5s 超时；失败只记日志不拖主流程 */
function postWebhook(event, data) {
  const cfg = hookSettings();
  if (!cfg.url || !cfg.events.includes(event)) return;
  try {
    fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, ts: Date.now(), source: "jutian-agent", data }),
      signal: AbortSignal.timeout(5000),
    }).catch((e) => console.error("[webhook]", event, e.message));
  } catch (e) { console.error("[webhook]", event, e.message); }
}

/** 入站触发鉴权：token 恒时比较，避免逐字节泄露 */
function hookTokenOk(given) {
  const cfg = hookSettings();
  if (!cfg.token) return false;
  const a = Buffer.from(String(given || ""));
  const b = Buffer.from(cfg.token);
  if (a.length !== b.length) return false;
  return nodeCrypto.timingSafeEqual(a, b);
}

/** 任务收尾：写结果、算下次时间、推通知（text / agent 两种模式共用） */
function finishTask(taskId, type, result) {
  const list = loadTasks();
  const item = list.find((x) => x.id === taskId);
  if (!item) return;
  item.lastResult = String(result || "").slice(0, 8000);
  item.status = "done";
  // 运行历史（v14.2）：最近 20 次，面板可查——只有 lastResult 时无法回答「最近几次成没成」
  item.history = [{ ts: Date.now(), status: "done", summary: String(result || "").slice(0, 120) }, ...(item.history || [])].slice(0, 20);
  postWebhook("task_done", { taskId, title: item.title || item.content, result: item.lastResult });
  pushServerNotice({ type: "system", title: `定时任务完成：${item.title || item.content}`.slice(0, 80), body: String(item.lastResult || "").slice(0, 200) });
  if (type === "once") item.enabled = false;
  else {
    // v14：优先按 cron 算下一次（支持任意表达式），无 cron 时退回周期顺延
    const cronExpr = String(item.cron || "").trim();
    const next = cronExpr && CRON_MOD ? CRON_MOD.nextCronTime(cronExpr, new Date()) : null;
    if (next) item.nextRun = next.toISOString();
    else {
      const n = new Date();
      n.setDate(n.getDate() + (type === "daily" ? 1 : 7));
      item.nextRun = n.toISOString();
    }
  }
  saveTasks(list);
  try {
    pushServerNotice({ type: "system", title: `定时任务完成：${(item.title || item.content || "任务").slice(0, 30)}`, body: String(result || "").slice(0, 120) });
  } catch {}
}
function failTask(taskId, msg) {
  const list = loadTasks();
  const item = list.find((x) => x.id === taskId);
  if (!item) return;
  item.status = "error";
  item.lastResult = String(msg || "执行失败").slice(0, 2000);
  item.history = [{ ts: Date.now(), status: "error", summary: String(msg || "").slice(0, 120) }, ...(item.history || [])].slice(0, 20);
  saveTasks(list);
  postWebhook("task_error", { taskId, title: item.title || item.content, error: item.lastResult });
  // 失败必须可见（v14.1）：无人值守的任务失败后，用户只有翻列表才会发现
  try {
    pushServerNotice({ type: "system", title: "任务失败：" + String(item.title || item.content || "任务").slice(0, 30), body: String(msg || "").slice(0, 160) });
  } catch {}
}

/**
 * 定时任务 agent 模式（v14）：带工具的小型执行循环（最多 6 轮）。
 * 以前定时任务只能让模型「说」该做什么，不能真的读写文件/跑命令；
 * 现在可选 agent 模式，工具走 executeToolCore —— 与主对话完全同一条执行路径。
 */
async function runTaskAgent(base, key, model, task) {
  const tools = loadTaskToolSchemas();
  const sys = "你是一个自动定时任务执行器。按用户要求完成任务。"
    + (tools.length
      ? "你可以调用工具真实执行（读写文件、跑命令、联网搜索），完成后用中文简洁汇报：做了什么、结果如何。"
      : "只用文字完成任务。")
    + "不要提及自己是 AI，不要编造未实际执行的结果。";
  const messages = [
    { role: "system", content: sys },
    { role: "user", content: String(task.content || "") },
  ];
  const trace = [];
  for (let round = 0; round < 6; round++) {
    const reqBody = { model, messages, max_tokens: 2000, stream: false };
    if (tools.length) { reqBody.tools = tools; reqBody.tool_choice = "auto"; }
    const r = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key },
      body: JSON.stringify(reqBody),
      signal: AbortSignal.timeout(120000),
    });
    const d = await r.json().catch(() => null);
    const msg = d && d.choices && d.choices[0] && d.choices[0].message;
    if (!msg) return { result: (d && d.error && d.error.message) || "(无输出)", trace };
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      messages.push({ role: "assistant", content: msg.content || "", tool_calls: msg.tool_calls });
      for (const tc of msg.tool_calls) {
        let targs = {};
        try { targs = JSON.parse(tc.function.arguments || "{}"); } catch {}
        const out = await executeToolCore(tc.function.name, targs);
        const text = out.success ? String(out.output == null ? "" : out.output) : ("错误: " + out.error);
        trace.push({ tool: tc.function.name, ok: !!out.success });
        messages.push({ role: "tool", tool_call_id: tc.id, content: text.slice(0, 8000) });
      }
      continue;
    }
    return { result: String(msg.content || "").trim() || "(无输出)", trace };
  }
  return { result: "(已达工具轮次上限，任务可能未完成；建议拆分任务)", trace };
}

function runScheduler() {  try {
    const rows = allSettings();
    const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    const base = s.apiBaseUrl || "";
    const key = s.apiKey || "";
    const model = s.model || "";
    if (!base || !key || !model) return;
    let tasks = [];
    try { tasks = loadTasks(); } catch {}
    if (!Array.isArray(tasks)) return;
    const now = Date.now();
    const auth = "Bearer " + key;
    for (const t of tasks) {
      if (!t.enabled) continue;
      const next = new Date(t.nextRun).getTime();
      if (!next || next > now) continue;
      t.lastRun = new Date().toISOString();
      t.status = "running";
      saveTasks(tasks);
      const taskId = t.id;
      const type = t.type || "once";
      // v14.1：workflow 模式直接跑已编排好的工作流（最适合「固定流程 + 定时」）
      if (t.mode === "workflow" && t.workflowId) {
        const wf = loadWorkflows().find((x) => x.id === t.workflowId);
        if (!wf) { failTask(taskId, "关联的工作流不存在（可能已被删除）"); continue; }
        const collected = WORKFLOW_MOD ? WORKFLOW_MOD.collectInputs(wf, t.inputs || {}) : { values: t.inputs || {} };
        if (collected.error) { failTask(taskId, collected.error); continue; }
        runWorkflow(wf, collected.values, { base, key, model })
          .then((results) => {
            const failed = results.some((r) => r.status === "error");
            const last = [...results].reverse().find((r) => r.status === "done");
            const summary = WORKFLOW_MOD ? WORKFLOW_MOD.summarizeRun(results) : "";
            finishTask(taskId, type, (failed ? "工作流有步骤失败：" : "工作流完成：") + summary + "\n\n" + String((last && last.output) || "").slice(0, 2000));
          })
          .catch((e) => failTask(taskId, "工作流执行失败：" + String((e && e.message) || e)));
        continue;
      }
      // v14：agent 模式带工具真实执行；text 模式保持原样（纯文本产出）
      if (t.mode === "agent") {
        runTaskAgent(base, key, model, t)
          .then(({ result, trace }) => {
            const tail = trace.length ? "\n\n（工具调用：" + trace.map((x) => x.tool + (x.ok ? "" : "✗")).join("、") + "）" : "";
            finishTask(taskId, type, result + tail);
          })
          .catch((e) => failTask(taskId, "执行失败：" + String((e && e.message) || e)));
        continue;
      }
      fetch(base + "/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": auth },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: "你是一个自动定时任务执行器。执行用户指定的任务，输出结果（中文，简洁可读）。不要提及自己是 AI。只用文字完成任务；如需文件操作请在结果中给出建议而非执行。" },
            { role: "user", content: String(t.content || "") },
          ],
          max_tokens: 1200,
          stream: false,
        }),
        signal: AbortSignal.timeout(120000),
      })
        .then(async (r) => {
          let result = "";
          try {
            const d = await r.json();
            result = (d.choices?.[0]?.message?.content || d.error?.message || "(无输出)").trim();
          } catch {}
          const list = loadTasks();
          const item = list.find((x) => x.id === taskId);
          if (item) {
            item.lastResult = result;
            item.status = "done";
            if (type === "once") { item.enabled = false; }
            else {
              const n = new Date();
              n.setDate(n.getDate() + (type === "daily" ? 1 : 7));
              item.nextRun = n.toISOString();
            }
            saveTasks(list);
            // 定时任务完成 → 通知中心（v7.0 服务端通知桥）
            try {
              pushServerNotice({ type: "system", title: `定时任务完成：${(item.title || item.content || "任务").slice(0, 30)}`, body: result.slice(0, 120) });
            } catch {}
          }
        })
        .catch(() => {
          const list = loadTasks();
          const item = list.find((x) => x.id === taskId);
          if (item) { item.status = "error"; item.lastResult = "执行失败：网络错误"; saveTasks(list); }
        });
    }
  } catch { /* 调度器失败不影响主服务 */ }
}
setInterval(runScheduler, 30000);
console.log("[ly-next] 定时任务调度器已启动（30s 轮询）");

// ─── 合盖保持运行：caffeinate 防止系统休眠（设置 keepAwake，默认开启）───
let caffeinateProc = null;
function syncKeepAwake() {
  let on = true; // 默认开启（未设置过该选项视为开启）
  try {
    if (hasDb) {
      const v = db.getSetting("keepAwake");
      if (v !== undefined && v !== null && v !== "") on = v === "true";
    } else {
      const s = loadJson("settings.json");
      if (s && s.keepAwake !== undefined) on = String(s.keepAwake) === "true";
    }
  } catch {}
  if (on && !caffeinateProc) {
    try {
      caffeinateProc = cp.spawn("caffeinate", ["-dimsu"], { stdio: "ignore" });
      caffeinateProc.on("error", () => { caffeinateProc = null; });
      caffeinateProc.on("exit", () => { caffeinateProc = null; });
      console.log("→ 合盖保持运行已开启 (caffeinate)");
    } catch {}
  } else if (!on && caffeinateProc) {
    try { caffeinateProc.kill(); } catch {}
    caffeinateProc = null;
    console.log("→ 合盖保持运行已关闭");
  }
}
function killCaffeinate() {
  if (caffeinateProc) { try { caffeinateProc.kill(); } catch {} caffeinateProc = null; }
}
// 多设备互联（v18.8）退出清理：mDNS 退播 + 杀 cloudflared 子进程。
// exit 事件回调必须同步；stopDevicesHub 内部全 try/catch，绝不抛。
function killDevicesHub() { try { if (DEVICES_HUB) DEVICES_HUB.stopDevicesHub(); } catch {} }
process.on("exit", killCaffeinate);
process.on("SIGTERM", killCaffeinate);
process.on("SIGINT", killCaffeinate);
process.on("exit", killDevicesHub);
process.on("SIGTERM", killDevicesHub);
process.on("SIGINT", killDevicesHub);
syncKeepAwake();
setInterval(syncKeepAwake, 20000);
// 空会话定期清理：每小时一次。启动时已经跑过一次，但用户可能几天不重启
// 应用（实测遇到过），只在启动时清理等于永远不清。保护集传空——
// 正在被打开的会话都有消息或正被使用，空会话删掉不丢内容。
setInterval(function () { try { runEmptyCleanup(new Set()); } catch {} }, 3600e3);
