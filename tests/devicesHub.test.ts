/**
 * 多设备互联（v18.8 配对码 + v18.9 电脑对等互联）—— 状态机/纯函数单测
 *
 * 被测对象：src/server/devicesHub.ts 导出的纯函数（pairCheck / pairAttempt* /
 * 发现缓存与互联清单的纯函数）与 DeviceHub 的编排。纯函数不碰网络/文件系统，
 * 时间由调用方注入——过期/一次性/限速/锁定/老化这些「时间敏感」行为在测试里
 * 是确定性的。涉及 DeviceHub 私有方法的发现缓存编排用受控 cast 驱动（不起
 * 真实 mDNS socket）。
 *
 * 安全语义对照（serve 端 /api/devices/pair 的门禁）：
 *   · 6 位数字码，120 秒过期，一次性（用掉即失效）
 *   · 每 IP 5 次失败锁 60 秒；锁定结束是全新窗口
 *   · 码空间 10^6 + 短窗口 + 限速 ⇒ 暴力枚举不可行
 * 互联清单（peers）：
 *   · 同 host:port 去重覆盖（保留 id/addedAt/lastOkAt）；上限 PEERS_MAX 拒新增
 *   · host:port 等于自身 → 拒绝（防自环）
 *   · 对外出参永不回传 token
 */
import { describe, it, expect } from 'vitest'
import {
  PAIR_CODE_TTL_MS, PAIR_MAX_FAILS, PAIR_LOCK_MS,
  PEERS_MAX,
  genPairCode, newPairState, pairCheck, markPairUsed,
  pairAttemptCheck, pairAttemptFail,
  discoveryKey, isSelfDiscovered, isSelfPeer, normalizePeerHost, pickPrimaryIp,
  genPeerId, sanitizePeerInput, peersSanitize, peersUpsert, peersRemove,
  peerIsOnline, peerPublic, peerUrl, parseHealthName,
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

// ═══ v18.9：电脑之间的对等互联 ═══

describe('互发现纯函数', () => {
  it('discoveryKey：去尾部点、小写归一', () => {
    expect(discoveryKey('B-Mac.local.', 4311)).toBe('b-mac.local:4311')
    expect(discoveryKey('b-mac.local', 4311)).toBe('b-mac.local:4311')
    expect(discoveryKey(' 10.0.0.5 ', 4311)).toBe('10.0.0.5:4311')
  })

  it('normalizePeerHost：剥 scheme/路径/尾部端口，容忍粘贴整条 URL', () => {
    expect(normalizePeerHost('http://10.0.0.5:4311/')).toBe('10.0.0.5')
    expect(normalizePeerHost('https://desk-b.local/#/pair')).toBe('desk-b.local')
    expect(normalizePeerHost('[::1]:3211')).toBe('::1')
    expect(normalizePeerHost('Desk-B.local.')).toBe('desk-b.local')
    expect(normalizePeerHost('')).toBe('')
  })

  it('isSelfDiscovered：端口相等 + referer/A 记录命中本机 IP 或 hostname 才算自己', () => {
    const self = { port: 3211, hostname: 'desk-1', lanIps: ['192.168.1.2'] }
    expect(isSelfDiscovered({ host: 'desk-1.local.', port: 3211, referer: { address: '10.9.9.9' } }, self)).toBe(true)
    expect(isSelfDiscovered({ host: 'other.local.', port: 3211, referer: { address: '192.168.1.2' } }, self)).toBe(true)
    expect(isSelfDiscovered({ host: 'other.local.', port: 3211, addresses: ['192.168.1.2'] }, self)).toBe(true)
    expect(isSelfDiscovered({ host: 'other.local.', port: 4311, referer: { address: '192.168.1.2' } }, self)).toBe(false)
    expect(isSelfDiscovered({ host: 'other.local.', port: 4311, referer: { address: '10.9.9.9' } }, self)).toBe(false)
  })

  it('isSelfPeer：本机地址一律拒绝，其他机器放行', () => {
    const self = { port: 3211, hostname: 'desk-1', lanIps: ['192.168.1.2'] }
    expect(isSelfPeer('127.0.0.1', 3211, self)).toBe(true)
    expect(isSelfPeer('localhost', 3211, self)).toBe(true)
    expect(isSelfPeer('192.168.1.2', 3211, self)).toBe(true)
    expect(isSelfPeer('DESK-1', 3211, self)).toBe(true)
    expect(isSelfPeer('10.0.0.9', 4311, self)).toBe(false)
    // 端口不同：即便 IP 是本机也不算（端口不相等必然不是同一服务）
    expect(isSelfPeer('127.0.0.1', 4311, self)).toBe(false)
  })

  it('pickPrimaryIp：优先点分 IPv4，没有则回空串', () => {
    expect(pickPrimaryIp(['desk-b.local', '10.0.0.5'])).toBe('10.0.0.5')
    expect(pickPrimaryIp(['desk-b.local'])).toBe('')
    expect(pickPrimaryIp([])).toBe('')
  })
})

describe('发现缓存编排（cast 驱动私有方法，不起真实 mDNS socket）', () => {
  function makeDiscoverHub() {
    let clock = T0
    const hub = new DeviceHub({ port: 3211, version: 't', hostname: 'desk-1', getRemoteToken: () => 'tok', nowFn: () => clock })
    const tick = (ms: number) => { clock += ms }
    // 受控访问私有编排方法（测试专用，不对外暴露）
    const priv = hub as unknown as {
      onDiscovered: (svc: unknown) => void
      onDiscoveredGone: (svc: unknown) => void
      sweepDiscovery: () => void
      touchFromRawPacket: (packet: { answers?: Array<{ name?: string; data?: unknown }> }) => void
    }
    const svcB = {
      name: 'jutian-agent@b', host: 'b-mac.local.', port: 4311,
      fqdn: 'jutian-agent\\032b._jutian-agent._tcp.local',
      txt: { name: 'B 电脑', ver: '18.9.0', proto: 'http' },
      referer: { address: '10.9.9.9' }, addresses: ['10.9.9.9'],
    }
    return { hub, tick, priv, svcB }
  }

  it('up 进缓存 → discoverList 出参带 IP/ver，排除自己（host:port 等于自身）', () => {
    const { hub, priv, svcB } = makeDiscoverHub()
    priv.onDiscovered(svcB)
    const list = hub.discoverList()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ name: 'B 电脑', host: '10.9.9.9', port: 4311, ver: '18.9.0' })
    expect(list[0].lastSeen).toBeGreaterThan(0)
    // 自己的广播（referer 命中本机任一局域网 IP + 端口相等）绝不进列表
    const lan = hub.lanIps()[0] || '127.0.0.1'
    priv.onDiscovered({ host: 'desk-1.local.', port: 3211, referer: { address: lan }, txt: {} })
    expect(hub.discoverList()).toHaveLength(1)
  })

  it('重复 up（去重）+ down（goodbye 只带 PTR 时按 fqdn 兜底删除）', () => {
    const { hub, priv, svcB } = makeDiscoverHub()
    priv.onDiscovered(svcB)
    priv.onDiscovered({ ...svcB, txt: { name: 'B 电脑改', ver: '18.9.1' } }) // 同 fqdn 更新，不叠加
    expect(hub.discoverList()).toHaveLength(1)
    expect(hub.discoverList()[0].ver).toBe('18.9.1')
    priv.onDiscoveredGone({ fqdn: 'jutian-agent\\032b._jutian-agent._tcp.local' })
    expect(hub.discoverList()).toHaveLength(0)
  })

  it('10 秒无 mDNS 应答 → 老化下线；收到新应答包即从复活缓存秒回', () => {
    const { hub, tick, priv, svcB } = makeDiscoverHub()
    priv.onDiscovered(svcB)
    tick(11_000)
    priv.sweepDiscovery()
    expect(hub.discoverList()).toHaveLength(0)
    // 复活：raw 应答包里出现该实例 fqdn
    priv.touchFromRawPacket({ answers: [{ name: 'jutian-agent\\032b._jutian-agent._tcp.local' }] })
    const back = hub.discoverList()
    expect(back).toHaveLength(1)
    expect(back[0].host).toBe('10.9.9.9') // 细节不丢（ver/name/ips 全保留）
    expect(back[0].ver).toBe('18.9.0')
  })
})

describe('互联清单纯函数（peers）', () => {
  const mkPeer = (over: Record<string, unknown> = {}) => ({ name: 'B 电脑', host: '10.0.0.5', port: 4311, token: 'tok-b', ...over })

  it('genPeerId 确定性（注入 rand）', () => {
    expect(genPeerId(T0, () => 0)).toBe(genPeerId(T0, () => 0))
    expect(genPeerId(T0, () => 0)).not.toBe(genPeerId(T0 + 1, () => 0))
    expect(genPeerId(T0, () => 0.5)).toMatch(/^p_[0-9a-z]+_[0-9a-z]{4}$/)
  })

  it('sanitizePeerInput：清洗/校验入参（host 剥 scheme、端口范围、token 必填）', () => {
    const ok = sanitizePeerInput({ host: 'http://10.0.0.5:4311/', port: '4311', token: ' t ' })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.value).toEqual({ name: '10.0.0.5', host: '10.0.0.5', port: 4311, token: 't' })
    for (const bad of [{ host: '', port: 1, token: 't' }, { host: 'x', port: 0, token: 't' }, { host: 'x', port: 70000, token: 't' }, { host: 'x', port: Number.NaN, token: 't' }, { host: 'x', port: 1, token: '' }]) {
      expect(sanitizePeerInput(bad as never).ok).toBe(false)
    }
  })

  it('peersUpsert：新增；同 host:port 覆盖但保留 id/addedAt/lastOkAt；上限拒新增不拒更新', () => {
    const r1 = peersUpsert([], mkPeer(), T0)
    expect(r1.ok && r1.created).toBe(true)
    const items = r1.ok ? r1.items : []
    const first = r1.ok ? r1.entry : (null as never)
    expect(first.id).toMatch(/^p_/)

    const r2 = peersUpsert(items, mkPeer({ token: 'tok-b2', name: '改名' }), T0 + 5000)
    expect(r2.ok && !r2.created).toBe(true)
    if (r2.ok) {
      expect(r2.items).toHaveLength(1)
      expect(r2.entry.id).toBe(first.id)          // 历史事实保留
      expect(r2.entry.addedAt).toBe(T0)
      expect(r2.entry.lastOkAt).toBe(0)
      expect(r2.entry.token).toBe('tok-b2')       // 令牌/名字更新
      expect(r2.entry.name).toBe('改名')
    }

    let full: typeof items = []
    for (let i = 0; i < PEERS_MAX; i++) {
      const r = peersUpsert(full, mkPeer({ host: `host-${i}`, port: 4000 + i }), T0)
      if (r.ok) full = r.items
    }
    expect(full).toHaveLength(PEERS_MAX)
    const over = peersUpsert(full, mkPeer({ host: 'new-host', port: 9999 }), T0)
    expect(!over.ok && over.reason === 'limit').toBe(true)
    // 覆盖（更新）不受上限约束
    const upd = peersUpsert(full, mkPeer({ host: full[0].host, port: full[0].port, token: 'tok-x' }), T0)
    expect(upd.ok && !upd.created).toBe(true)
  })

  it('peersRemove：按 id 移除；未知 id 幂等返回 removed:false', () => {
    const r1 = peersUpsert([], mkPeer(), T0)
    const items = r1.ok ? r1.items : []
    const id = r1.ok ? r1.entry.id : ''
    expect(peersRemove(items, id)).toEqual({ items: [], removed: true })
    expect(peersRemove(items, 'nope')).toEqual({ items, removed: false })
  })

  it('peersSanitize：坏条目丢弃、截断上限、字段归一', () => {
    const good = { id: 'p_1', name: 'B', host: '10.0.0.5.', port: 4311, token: 'tok-b', addedAt: 'x', lastOkAt: 0 }
    const bad = [{}, { host: 'x' }, { host: 'x', port: 0, token: 't' }, null, 'str']
    const out = peersSanitize([good, ...bad])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ id: 'p_1', host: '10.0.0.5', port: 4311, token: 'tok-b' })
    expect(typeof out[0].addedAt).toBe('number')
    expect(peersSanitize(undefined)).toEqual([])
    expect(peersSanitize(Array.from({ length: PEERS_MAX + 5 }, (_, i) => ({ host: `h${i}`, port: i + 1, token: 't' })))).toHaveLength(PEERS_MAX)
  })

  it('peerPublic 永不回传 token；peerIsOnline 按 lastOkAt 窗口推断；peerUrl 回根地址', () => {
    const p = { id: 'p_1', name: 'B', host: '10.0.0.5', port: 4311, token: 'secret-token', addedAt: T0, lastOkAt: T0 + 1000 }
    const pub = peerPublic(p, T0 + 60_000)
    expect(JSON.stringify(pub)).not.toContain('secret-token')
    expect(pub).toEqual({ id: 'p_1', name: 'B', host: '10.0.0.5', port: 4311, addedAt: T0, lastOkAt: T0 + 1000, online: true })
    // 窗口边界：恰好 5 分钟仍算在线，超 1ms 即离线；从未成功过 → 离线
    expect(peerIsOnline(p, T0 + 1000 + 5 * 60 * 1000)).toBe(true)
    expect(peerIsOnline(p, T0 + 1000 + 5 * 60 * 1000 + 1)).toBe(false)
    expect(peerIsOnline({ lastOkAt: 0 }, T0)).toBe(false)
    expect(peerUrl(p)).toBe('http://10.0.0.5:4311/')
  })

  it('parseHealthName：只认非空 name 字符串（前瞻兼容，现行健康端点不返回）', () => {
    expect(parseHealthName({ name: 'B 电脑' })).toBe('B 电脑')
    expect(parseHealthName({ name: '  x  ' })).toBe('x')
    expect(parseHealthName({ name: '' })).toBe(null)
    expect(parseHealthName({ agent: '巨天agent' })).toBe(null)
    expect(parseHealthName('str')).toBe(null)
    expect(parseHealthName(null)).toBe(null)
  })
})
