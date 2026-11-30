/**
 * terminalHub —— 网页端远程终端的会话内核（v18.9.1）。
 *
 * **授权语义**：终端是已配对设备的最高权限功能（与远程桌面/VNC 同级）——
 * 门卫（App 令牌 / 配对令牌 / ?t=）在 serve 路由层已把关，这里只管进程与会话。
 *
 * 实现：会话式交互 shell（bash -i 管道模式，提示符由 wrapper 设置）。
 * 不用 node-pty（原生模块编译/ABI 链路重）也不用 script（BSD 版要求 stdin 为
 * tty，实测 tcgetattr 失败）——用 **wrapper 脚本中转**：内容完全静态（无变量
 * 拼接），spawn 参数数组里只有静态路径，无任何用户输入参与。
 * 局限：无全屏程序（vim/htop，无 PTY 尺寸语义）；输入回显由前端 xterm 处理。
 */
import * as path from 'path'
import * as crypto from 'crypto'
import * as cp from 'child_process'
import * as fs from 'fs'

/** SSE 订阅连接：http.ServerResponse（write SSE data 帧），断开由路由层清理 */
type StreamRes = { write: (chunk: string) => void }

export interface TerminalSession {
  id: string
  proc: cp.ChildProcess
  buf: string
  closed: boolean
  lastAt: number
  streams: Set<StreamRes>
  cwd: string
}

const __termSessions = new Map<string, TerminalSession>()

export function terminalSessions(): TerminalSession[] {
  return [...__termSessions.values()]
}

export function getTerminalSession(id: string): TerminalSession | undefined {
  return __termSessions.get(String(id || ''))
}

/** shell 输出 → 环形缓冲（5MB 上限）+ fan-out 给所有 SSE 订阅 */
export function terminalPush(sess: TerminalSession, chunk: Buffer | string): void {
  sess.buf += String(chunk)
  if (sess.buf.length > 5 * 1024 * 1024) sess.buf = sess.buf.slice(sess.buf.length - 2 * 1024 * 1024)
  for (const r of sess.streams) {
    try { r.write("data: " + JSON.stringify({ type: "data", offset: sess.buf.length, chunk: String(chunk) }) + "\n\n") } catch {}
  }
}

/** wrapper 脚本路径：静态内容（exec 交互 shell + 提示符），会话目录下一次写盘反复使用 */
function wrapperPath(dataDir: string): string {
  return path.join(dataDir, 'terminal-wrapper.sh')
}

/**
 * 启动终端 shell 会话。spawn 参数全部为静态值（PATH 里的 sh + 静态 wrapper 路径）。
 * 全平台：POSIX 用 sh（安卓 toybox sh / Linux dash / macOS bash 的 sh 模式均可），
 * Windows 由 serve 层单独走 powershell 分支（见 serve.ts）。
 * 不硬编码 /bin/bash——安卓没有该路径（记忆里的 ABI/工具坑）。
 */
export function spawnTerminalSession(cwd: string, dataDir: string, platform?: string): TerminalSession {
  const wp = wrapperPath(dataDir)
  let proc: cp.ChildProcess
  if (platform === 'win32') {
    // Windows：PowerShell 交互会话（参数数组，无字符串拼接）
    proc = cp.spawn('powershell.exe', ['-NoExit', '-NoProfile'], { cwd, env: { ...process.env as Record<string, string>, TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'] })
  } else {
    try {
      fs.writeFileSync(wp, [
        '#!/bin/sh',
        '# 巨天agent 远程终端 wrapper（静态内容，由 serve 写入；勿手改）',
        "export PS1='jt> '",
        'exec sh -i',
        '',
      ].join('\n'), { mode: 0o755 })
    } catch { /* 写盘失败则 wrapper 缺失，下方回退直连 sh（参数数组 spawn） */ }
    const useWrapper = fs.existsSync(wp)
    proc = useWrapper
      ? cp.spawn('sh', [wp], { cwd, env: { ...process.env as Record<string, string>, TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'] })
      : cp.spawn('sh', ['-i'], { cwd, env: { ...process.env as Record<string, string>, TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'] })
  }
  const id = 't' + crypto.randomBytes(4).toString('hex')
  const sess: TerminalSession = { id, proc, buf: '', closed: false, lastAt: Date.now(), streams: new Set(), cwd }
  __termSessions.set(id, sess)
  if (proc.stdout) proc.stdout.on('data', (c) => terminalPush(sess, c))
  if (proc.stderr) proc.stderr.on('data', (c) => terminalPush(sess, c))
  proc.on('close', () => {
    sess.closed = true
    for (const r of sess.streams) {
      try { r.write("data: " + JSON.stringify({ type: 'exit' }) + "\n\n") } catch {}
    }
    try { sess.proc.stdin?.end() } catch {}
  })
  return sess
}

/** 写 stdin（终端输入 / stty / 控制序列） */
export function writeTerminalSession(sess: TerminalSession, data: string): boolean {
  if (sess.closed || !sess.proc.stdin) return false
  try {
    sess.proc.stdin.write(data)
    sess.lastAt = Date.now()
    return true
  } catch { return false }
}

/** 结束会话（杀进程 + 清理） */
export function killTerminalSession(id: string): boolean {
  const s = getTerminalSession(id)
  if (!s) return false
  try { s.proc.kill('SIGKILL') } catch {}
  __termSessions.delete(String(id || ''))
  return true
}

/** 30 分钟空闲回收（stdin 无写入即视为空闲）；unref 不阻止进程退出 */
setInterval(() => {
  const now = Date.now()
  for (const [id, s] of __termSessions) {
    if (now - s.lastAt > 30 * 60 * 1000) killTerminalSession(id)
  }
}, 60 * 1000).unref?.()
