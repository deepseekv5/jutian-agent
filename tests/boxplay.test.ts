/**
 * BoxPlay 集成模块（src/shared/boxplay.cjs）单元测试
 *
 * 只测确定性纯函数（readProject / detectCli 形态）；installSkills 会写
 * 用户主目录，不适合在测试里触发（幂等逻辑靠 E2E 验证）。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const boxplay = require('../src/shared/boxplay.cjs')

let tmp: string

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'boxplay-test-'))
})

afterAll(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ }
})

describe('BoxPlay 集成：readProject', () => {
  it('识别 boxplay.json / package.json / workId / 构建脚本', () => {
    fs.writeFileSync(path.join(tmp, 'boxplay.json'), JSON.stringify({ name: 'my-game', workId: 'w_123', entry: 'index.html' }))
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'pkg-name', scripts: { build: 'vite build' } }))
    fs.mkdirSync(path.join(tmp, 'dist'), { recursive: true })
    const r = boxplay.readProject(tmp)
    expect(r.exists).toBe(true)
    expect(r.hasBoxplayJson).toBe(true)
    expect(r.hasPackageJson).toBe(true)
    expect(r.name).toBe('my-game')
    expect(r.workId).toBe('w_123')
    expect(r.buildScript).toBe('vite build')
    expect(r.hasDist).toBe(true)
  })

  it('空/不存在目录返回 exists=false，不抛异常', () => {
    const r = boxplay.readProject('/definitely/not/exists/' + Date.now())
    expect(r.exists).toBe(false)
    expect(r.hasBoxplayJson).toBe(false)
  })

  it('detectCli 返回字符串（找不到时为空串，不抛）', () => {
    const p = boxplay.detectCli()
    expect(typeof p).toBe('string')
  })

  it('导出四个官方技能名', () => {
    expect(boxplay.SKILL_NAMES).toEqual(['boxplay', 'boxplay-box3', 'boxplay-platform', 'boxplay-voxa'])
  })
})
