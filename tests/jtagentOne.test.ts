/**
 * jtagent one 同步引擎纯函数单测（v19.3.0）
 * 覆盖：稳定序列化 / 哈希 / 同步码 / 加密往返 / 3 路合并各分支。
 */
import { describe, it, expect } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const J = require('../src/shared/jtagentOne.cjs')

describe('jtagent one: 基础工具', () => {
  it('stableStringify 与键顺序无关', () => {
    expect(J.stableStringify({ b: 1, a: 2 })).toBe(J.stableStringify({ a: 2, b: 1 }))
    expect(J.hashItem({ b: 1, a: 2 })).toBe(J.hashItem({ a: 2, b: 1 }))
    expect(J.hashItem({ a: 1 })).not.toBe(J.hashItem({ a: 2 }))
  })

  it('genSyncId 形如 JT1-XXXX-XXXX-XXXX-XXXX 且可规范化', () => {
    const id = J.genSyncId()
    expect(id).toMatch(/^JT1-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    expect(J.normalizeSyncId(id.toLowerCase())).toBe(id)
    expect(J.normalizeSyncId('bad')).toBe('')
    expect(J.normalizeSyncId('JT1-ABCD-EFGH-JKMN-PQRS')).toBe('JT1-ABCD-EFGH-JKMN-PQRS')
  })

  it('派生密钥确定性 + 加密往返 + 错密钥/篡改报错', () => {
    const salt = Buffer.alloc(16, 7).toString('base64')
    const k1 = J.deriveKey('my-secret-pass', salt)
    const k2 = J.deriveKey('my-secret-pass', salt)
    const k3 = J.deriveKey('other-pass', salt)
    expect(k1.equals(k2)).toBe(true)
    expect(k1.equals(k3)).toBe(false)

    const obj = { hello: '世界', n: [1, 2, 3], nested: { a: true } }
    const enc = J.encryptBlob(obj, k1)
    expect(enc).not.toContain('世界')
    expect(J.decryptBlob(enc, k1)).toEqual(obj)
    expect(() => J.decryptBlob(enc, k3)).toThrow()
    // 篡改密文任意字节 → 认证失败
    const buf = Buffer.from(enc, 'base64')
    buf[buf.length - 1] ^= 0xff
    expect(() => J.decryptBlob(buf.toString('base64'), k1)).toThrow()
  })
})

describe('jtagent one: 3 路合并 mergeKeyed', () => {
  const now = Date.now()
  const ts = (it: { t?: number } | null | undefined) => Number(it && it.t) || 0
  const snapOf = (map: Record<string, unknown>) => Object.fromEntries(Object.entries(map).map(([k, v]) => [k, J.hashItem(v)]))

  it('只有本地变化 → 本地赢并写回本地时间戳', () => {
    const snap = snapOf({ a: { v: 1, t: 10 } })
    const local = { a: { v: 2, t: 20 } }
    const remote = { items: { a: { value: { v: 1, t: 10 }, ts: 10 } }, tombstones: {} }
    const r = J.mergeKeyed(local, remote, snap, ts, {}, now)
    expect(r.items.a).toEqual({ v: 2, t: 20 })
    expect(r.nextLocalTs.a).toBe(20)
    expect(r.stats.localWins).toBe(1)
  })

  it('只有远端变化 → 远端赢', () => {
    const snap = snapOf({ a: { v: 1, t: 10 } })
    const local = { a: { v: 1, t: 10 } }
    const remote = { items: { a: { value: { v: 9, t: 30 }, ts: 30 } }, tombstones: {} }
    const r = J.mergeKeyed(local, remote, snap, ts, {}, now)
    expect(r.items.a).toEqual({ v: 9, t: 30 })
    expect(r.stats.remoteWins).toBe(1)
  })

  it('两边内容一致 → 直接采用本地，无冲突', () => {
    const snap = snapOf({ a: { v: 1, t: 10 } })
    const local = { a: { v: 2, t: 20 } }
    const remote = { items: { a: { value: { v: 2, t: 20 }, ts: 20 } }, tombstones: {} }
    const r = J.mergeKeyed(local, remote, snap, ts, {}, now)
    expect(r.items.a).toEqual({ v: 2, t: 20 })
    expect(r.stats.conflicts).toBe(0)
  })

  it('两边都改 → 时间戳新者赢（远端更新 / 本地更新）', () => {
    const snap = snapOf({ a: { v: 1, t: 10 } })
    const remoteNewer = { items: { a: { value: { v: 5, t: 50 }, ts: 50 } }, tombstones: {} }
    const r1 = J.mergeKeyed({ a: { v: 2, t: 20 } }, remoteNewer, snap, ts, {}, now)
    expect(r1.items.a).toEqual({ v: 5, t: 50 })
    expect(r1.stats.conflicts).toBe(1)

    const remoteOlder = { items: { a: { value: { v: 5, t: 5 }, ts: 5 } }, tombstones: {} }
    const r2 = J.mergeKeyed({ a: { v: 2, t: 20 } }, remoteOlder, snap, ts, {}, now)
    expect(r2.items.a).toEqual({ v: 2, t: 20 })
    expect(r2.stats.conflicts).toBe(1)
  })

  it('本地删除 → 墓碑传播（远端没变时）', () => {
    const snap = snapOf({ a: { v: 1, t: 10 } })
    const remote = { items: { a: { value: { v: 1, t: 10 }, ts: 10 } }, tombstones: {} }
    const r = J.mergeKeyed({}, remote, snap, ts, {}, now)
    expect(r.items.a).toBeUndefined()
    expect(r.tombstones.a).toBe(now)
    expect(r.stats.deleted).toBe(1)
  })

  it('远端删除 → 本地跟着删（本地没变时）', () => {
    const snap = snapOf({ a: { v: 1, t: 10 } })
    const remote = { items: {}, tombstones: { a: 500 } }
    const r = J.mergeKeyed({ a: { v: 1, t: 10 } }, remote, snap, ts, {}, now)
    expect(r.items.a).toBeUndefined()
    expect(r.stats.deleted).toBe(1)
  })

  it('首次同步（空快照）：本地独有保留、远端独有采纳、不同则比时间戳', () => {
    const remote = { items: { b: { value: { v: 7, t: 70 }, ts: 70 }, c: { value: { v: 3, t: 3 }, ts: 3 } }, tombstones: {} }
    const local = { a: { v: 1, t: 10 }, c: { v: 8, t: 80 } }
    const r = J.mergeKeyed(local, remote, {}, ts, {}, now)
    expect(r.items.a).toEqual({ v: 1, t: 10 })
    expect(r.items.b).toEqual({ v: 7, t: 70 })
    expect(r.items.c).toEqual({ v: 8, t: 80 }) // 本地 t=80 > 远端 3
  })

  it('过期墓碑被清理', () => {
    const old = now - 40 * 24 * 3600 * 1000
    const remote = { items: {}, tombstones: { x: old, y: now - 1000 } }
    const r = J.mergeKeyed({}, remote, {}, ts, {}, now)
    expect(r.tombstones.x).toBeUndefined()
    expect(r.tombstones.y).toBe(now - 1000)
  })
})
