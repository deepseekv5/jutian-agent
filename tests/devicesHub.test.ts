/**
 * 多设备互联（v18.8）—— 配对码状态机单测
 *
 * 被测对象：src/server/devicesHub.ts 导出的纯函数（pairCheck / pairAttempt*）
 * 与 DeviceHub 的配对编排。纯函数不碰网络/文件系统，时间由调用方注入——
 * 过期/一次性/限速/锁定这些「时间敏感」行为在测试里是确定性的。
 *
 * 安全语义对照（serve 端 /api/devices/pair 的门禁）：
 *   · 6 位数字码，120 秒过期，一次性（用掉即失效）
 *   · 每 IP 5 次失败锁 60 秒；锁定结束是全新窗口
 *   · 码空间 10^6 + 短窗口 + 限速 ⇒ 暴力枚举不可行
 */
import { describe, it, expect } from 'vitest'
import {
  PAIR_CODE_TTL_MS, PAIR_MAX_FAILS, PAIR_LOCK_MS,
  genPairCode, newPairState, pairCheck, markPairUsed,
  pairAttemptCheck, pairAttemptFail,
  DeviceHub,
} from '../src/server/devicesHub'

const T0 = 1_700_000_000_000

describe('配对码生成', () => {
  it('是 6 位数字字符串且保留前导零', () => {
    expect(genPairCode(() => 0)).toBe('000000')          // 边界：全零也要补齐 6 位
    expect(genPairCode(() => 0.999999)).toBe('999999')
    expect(genPairCode()).toMatch(/^\d{6}$/)
    expect(genPairCode()).not.toMatch(/^\d{7,}$/)
  })
})

describe('pairCheck：过期 / 一次性 / 格式 / 不匹配', () => {
  it('120 秒内有效，到期即拒（临界：TTL-1ms 可用，TTL 整点过期）', () => {
    const s = newPairState(T0)
    expect(s.expiresAt - s.createdAt).toBe(PAIR_CODE_TTL_MS)
    expect(pairCheck(s, s.code, T0 + PAIR_CODE_TTL_MS - 1).ok).toBe(true)
    const expired = pairCheck(s, s.code, T0 + PAIR_CODE_TTL_MS)
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.reason).toBe('expired')
  })

  it('一次性：正确码用掉后，同一码再提交必须失效', () => {
    const s = newPairState(T0)
    const first = pairCheck(s, s.code, T0 + 1000)
    expect(first.ok).toBe(true)
    markPairUsed(s, T0 + 1000)
    const second = pairCheck(s, s.code, T0 + 2000)
    expect(second.ok).toBe(false)
    if (!second.ok) expect(second.reason).toBe('used')
  })

  it('非 6 位数字一律 format 拒绝（垃圾输入不泄露码的存活状态）', () => {
    const s = newPairState(T0)
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 456', '+12345', '123456.0', '１２３４５６', null, undefined]) {
      const r = pairCheck(s, bad as string, T0 + 1000)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.reason).toBe('format')
    }
    // 首尾空格会被 trim：' 123456 ' 走码比对而不是 format（s.code 是固定 rand 生成的非 123456 值）
    const s2 = newPairState(T0, PAIR_CODE_TTL_MS, () => 0.42)
    const r2 = pairCheck(s2, ` ${s2.code} `, T0 + 1000)
    expect(r2.ok).toBe(true)
  })

  it('错误码报 mismatch；无活动码报 no_code', () => {
    const s = newPairState(T0, PAIR_CODE_TTL_MS, () => 0.42)
    const wrong = pairCheck(s, s.code === '000000' ? '000001' : '000000', T0 + 1000)
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.reason).toBe('mismatch')
    const none = pairCheck(null, '123456', T0 + 1000)
    expect(none.ok).toBe(false)
    if (!none.ok) expect(none.reason).toBe('no_code')
  })
})

describe('每 IP 限速 / 锁定状态机', () => {
  it('未达 5 次失败不锁定；第 5 次失败触发 60 秒锁定', () => {
    let rec = null as ReturnType<typeof pairAttemptFail> | null
    for (let i = 1; i < PAIR_MAX_FAILS; i++) {
      rec = pairAttemptFail(rec, T0)
      expect(pairAttemptCheck(rec, T0).locked).toBe(false)
    }
    rec = pairAttemptFail(rec, T0) // 第 5 次
    const chk = pairAttemptCheck(rec, T0 + 1)
    expect(chk.locked).toBe(true)
    expect(chk.retryAfterMs).toBeGreaterThan(0)
    expect(chk.retryAfterMs).toBeLessThanOrEqual(PAIR_LOCK_MS)
  })

  it('锁定 60 秒后自动解除，且计数清零（全新窗口）', () => {
    let rec = null as ReturnType<typeof pairAttemptFail> | null
    for (let i = 0; i < PAIR_MAX_FAILS; i++) rec = pairAttemptFail(rec, T0)
    expect(pairAttemptCheck(rec, T0 + PAIR_LOCK_MS - 1).locked).toBe(true)
    expect(pairAttemptCheck(rec, T0 + PAIR_LOCK_MS).locked).toBe(false)
    // 解锁后历史失败不再累计：再错 4 次不锁，第 5 次才锁
    for (let i = 0; i < PAIR_MAX_FAILS - 1; i++) rec = pairAttemptFail(rec, T0 + PAIR_LOCK_MS + 1000)
    expect(pairAttemptCheck(rec, T0 + PAIR_LOCK_MS + 2000).locked).toBe(false)
    rec = pairAttemptFail(rec, T0 + PAIR_LOCK_MS + 3000)
    expect(pairAttemptCheck(rec, T0 + PAIR_LOCK_MS + 3001).locked).toBe(true)
  })

  it('无记录的 IP 视为未锁定、零失败', () => {
    expect(pairAttemptCheck(null, T0)).toEqual({ locked: false, retryAfterMs: 0, fails: 0 })
  })
})

describe('DeviceHub.pair：编排层（状态机接线）', () => {
  function makeHub() {
    const tokens: string[] = []
    let clock = T0
    const hub = new DeviceHub({
      port: 3211,
      version: 'test',
      hostname: 'desk-1',
      getRemoteToken: () => { const t = 'tok-' + (tokens.length + 1); tokens.push(t); return tokens[0] },
      nowFn: () => clock,
    })
    const tick = (ms: number) => { clock += ms }
    return { hub, tick, tokens }
  }

  it('正确码 → 换回远程令牌（与门卫同一份，不造第二套）+ 记历史 + 码消费', () => {
    const { hub, tick } = makeHub()
    const { code } = hub.createPairCode()
    tick(1000)
    const r = hub.pair(code, { ip: '192.168.1.7', ua: 'iPhone Safari', deviceName: '我的手机' })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.token).toBe('tok-1')      // 惰性读取的那份远程令牌
      expect(r.name).toBe('desk-1')
    }
    const hist = hub.pairHistory()
    expect(hist).toHaveLength(1)
    expect(hist[0]).toMatchObject({ ip: '192.168.1.7', deviceName: '我的手机' })
    expect(hist[0].ua).toContain('iPhone')
    // 一次性：同码重放被拒
    tick(1000)
    const replay = hub.pair(code, { ip: '192.168.1.7' })
    expect(replay.ok).toBe(false)
    expect(hub.pairHistory()).toHaveLength(1) // 失败不记历史
    // info 里 pairCode 已不活动
    expect(hub.info().pairCode.active).toBe(false)
  })

  it('过期码拒绝；错误码累计限速：第 5 次失败后同 IP 被 429 锁定，其他 IP 不受影响', () => {
    const { hub, tick } = makeHub()
    // 必然错误的码：与真码恒不同（覆盖真码恰为 000000 的情形）
    const wrongOf = (c: string) => (c === '000000' ? '111111' : '000000')
    const { code } = hub.createPairCode()
    tick(PAIR_CODE_TTL_MS + 1)
    const expired = hub.pair(code, { ip: '10.0.0.1' })
    expect(expired.ok).toBe(false)
    if (!expired.ok) expect(expired.status).toBe(400)

    // 换新码，用错误码打 5 次（同一 IP 10.0.0.2）
    const active = hub.createPairCode()
    tick(1000)
    for (let i = 0; i < PAIR_MAX_FAILS; i++) {
      const r = hub.pair(wrongOf(active.code), { ip: '10.0.0.2' })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.status).toBe(400)
    }
    // 第 6 次尝试（哪怕提交的是**正确**码）：先查锁 → 429，码比对根本不发生
    tick(100)
    const lockedRight = hub.pair(active.code, { ip: '10.0.0.2' })
    expect(lockedRight.ok).toBe(false)
    if (!lockedRight.ok) {
      expect(lockedRight.status).toBe(429)
      expect(lockedRight.retryAfterMs).toBeGreaterThan(0)
    }
    // 另一个 IP 完全不受影响：同一时刻同一个码可以正常配对
    const other = hub.pair(active.code, { ip: '10.0.0.3' })
    expect(other.ok).toBe(true)
  })

  it('info() 只暴露非敏感字段：pairCode 只给 active/expiresIn，不给码本身', () => {
    const { hub } = makeHub()
    const { code } = hub.createPairCode()
    const info = hub.info()
    expect(info.pairCode.active).toBe(true)
    expect(info.pairCode.expiresIn).toBeGreaterThan(0)
    expect(info.pairCode.expiresIn).toBeLessThanOrEqual(120)
    expect(JSON.stringify(info)).not.toContain(code) // 公开端点绝不回配对码
    // 隧道未启动时状态诚实为未运行
    expect(info.tunnel.running).toBe(false)
    expect(info.tunnel.url).toBe('')
    // lanIps 是数组（无网卡信息的环境退化为空，不抛）
    expect(Array.isArray(info.lanIps)).toBe(true)
  })
})
