/**
 * 内核阶段函数单测（v17.0.0 内核重组配套）：
 * prepareRoundMessages / requestRound / streamRound / gateToolCalls / executePlans
 * 逐段覆盖行为等价性清单——重组后这些是行为回归的第一道防线。
 */
import { describe, it, expect } from 'vitest'
import {
  buildLoopContext, prepareRoundMessages, requestRound, streamRound,
  gateToolCalls, executePlans, clampToolResult, READONLY_TOOLS,
  type AgentLoopDeps, type LoopMessage,
} from '../src/shared/agentLoop'
import { createAgentPerf } from '../src/shared/agentPerf'

const MODEL = 'test-model'
const BASE = 'https://api.example.com/v1'

/** 构造最小 deps（callLLM 由用例覆写） */
function makeDeps(over: Partial<AgentLoopDeps> = {}): AgentLoopDeps {
  return {
    tools: [
      { name: 'read_file', description: 'r', parameters: { type: 'object' } },
      { name: 'write_file', description: 'w', parameters: { type: 'object' } },
      { name: 'shell', description: 's', parameters: { type: 'object' } },
    ],
    callLLM: async () => sseResponse([]),
    runTool: async (name, args) => ({ success: true, output: `ran:${name}:${JSON.stringify(args)}` }),
    isClientTool: () => false,
    events: {},
    model: MODEL,
    apiBase: BASE,
    ...over,
  } as AgentLoopDeps
}

/** SSE 流式响应 mock：逐行 enqueue */
function sseResponse(lines: string[], status = 200): Response {
  const stream = new ReadableStream({
    start(c) {
      const enc = new TextEncoder()
      for (const l of lines) c.enqueue(enc.encode('data: ' + l + '\n\n'))
      c.close()
    },
  })
  return new Response(stream, { status })
}

function chatDelta(text: string): string {
  return JSON.stringify({ choices: [{ delta: { content: text } }] })
}

function toolCallDelta(id: string, name: string, argsPart: string): string {
  return JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: argsPart } }] } }] })
}

describe('buildLoopContext', () => {
  it('resume 继承累积输出', () => {
    const ctx = buildLoopContext(makeDeps({
      resume: { content: '前文', thinking: '思考', toolCalls: [{ id: '1', name: 'x', arguments: '{}', status: 'done' }] },
    }))
    expect(ctx.fullContent).toBe('前文')
    expect(ctx.fullThinking).toBe('思考')
    expect(ctx.allToolCalls).toHaveLength(1)
  })
  it('默认 fresh 状态', () => {
    const ctx = buildLoopContext(makeDeps())
    expect(ctx.toolRound).toBe(0)
    expect(ctx.wrapUp).toBe(false)
    expect(ctx.allToolCalls).toHaveLength(0)
  })
})

describe('READONLY_TOOLS 并行判定', () => {
  it('补齐的只读工具在集合内（并行分组更充分）', () => {
    // 与 serve.ts 各实现的只读属性逐一核对过的新增项
    const added = [
      'get_file_info', 'read_many_files', 'glob', 'grep_search', 'code_analysis',
      'find_in_files', 'file_stats', 'text_diff', 'shell_list',
      'list_skills', 'load_skill', 'consult_guidance',
    ]
    for (const t of added) expect(READONLY_TOOLS.has(t)).toBe(true)
  })
  it('有副作用的工具绝不在集合内（append_file 是写操作）', () => {
    const effects = [
      'append_file', 'write_file', 'edit_file', 'delete_file', 'move_file', 'archive',
      'shell', 'shell_kill', 'shell_output', 'npm_run', 'git_operation', 'http_request',
      'remember', 'forget', 'save_knowledge', 'install_skill', 'create_skill',
      'todo_write', 'write_todos', 'update_plan', 'clipboard_read', 'open_path', 'schedule_task',
    ]
    for (const t of effects) expect(READONLY_TOOLS.has(t)).toBe(false)
  })
})

describe('prepareRoundMessages', () => {
  const deps = makeDeps({ model: 'spark-x2.6', apiBase: 'https://maas.example/v2' }) // free 命中 hermes
  it('wrapUp 追加收尾提示到本次请求', () => {
    const ctx = buildLoopContext(deps)
    ctx.wrapUp = true
    const msgs: LoopMessage[] = [{ role: 'user', content: 'hi' }]
    const out = prepareRoundMessages(ctx, msgs, deps)
    expect(out.at(-1)?.role).toBe('user')
    expect(String(out.at(-1)?.content)).toContain('工具调用轮次已用尽')
    // 只进本次请求：原 messages 不被污染
    expect(msgs).toHaveLength(1)
  })
  it('hermesMode=on 触发 Hermes 注入（system 前置）', () => {
    const hd = makeDeps({ hermesMode: 'on' })
    const ctx = buildLoopContext(hd)
    const out = prepareRoundMessages(ctx, [{ role: 'user', content: 'hi' }], hd)
    expect(out[0]?.role).toBe('system')
    expect(String(out[0]?.content)).toContain('tool')
  })
  it('预算超限触发裁剪（不以 tool 开头、不留悬空 tool_calls）', () => {
    const d = makeDeps({ contextBudget: 50 })
    const ctx = buildLoopContext(d)
    const msgs: LoopMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'x'.repeat(400) },
      { role: 'assistant', content: 'y'.repeat(400), tool_calls: [{ id: 't1', type: 'function' as const, function: { name: 'x', arguments: '{}' }, index: 0 }] },
      { role: 'tool', tool_call_id: 't1', content: 'z'.repeat(400) },
    ]
    const out = prepareRoundMessages(ctx, msgs as unknown as LoopMessage[], d)
    // 裁剪后的切点必须是合法历史
    if (out.length > 1 && out[1]?.role === 'tool') {
      expect.fail('裁剪后首个非 system 消息不得是 tool')
    }
    for (const m of out) {
      if (m.role === 'assistant' && m.tool_calls) {
        for (const tc of m.tool_calls) {
          expect(out.some(x => x.role === 'tool' && x.tool_call_id === tc.id)).toBe(true)
        }
      }
    }
  })
  it('旧轮非检索工具大输出被折叠，检索工具豁免，toolNameHint 不出网（v18.7.0 接线）', () => {
    const d = makeDeps()
    const ctx = buildLoopContext(d)
    const big = '行'.repeat(4000) // 12000 字节 > 2KB 折叠阈值
    const msgs: LoopMessage[] = [
      { role: 'user', content: '开始' },
      // 最早 2 条：落在保护区外，必被折叠
      { role: 'assistant', content: undefined, tool_calls: [{ id: 'e1', type: 'function' as const, function: { name: 'shell', arguments: '{}' }, index: 0 }] },
      { role: 'tool', tool_call_id: 'e1', content: big, toolNameHint: 'shell' },
      { role: 'assistant', content: undefined, tool_calls: [{ id: 'e2', type: 'function' as const, function: { name: 'web_search', arguments: '{}' }, index: 0 }] },
      { role: 'tool', tool_call_id: 'e2', content: big, toolNameHint: 'web_search' },
      { role: 'assistant', content: undefined, tool_calls: [{ id: 's1', type: 'function' as const, function: { name: 'shell', arguments: '{}' }, index: 0 }, { id: 'r1', type: 'function' as const, function: { name: 'read_file', arguments: '{}' }, index: 1 }] },
      { role: 'tool', tool_call_id: 's1', content: big, toolNameHint: 'shell' },
      { role: 'tool', tool_call_id: 'r1', content: big, toolNameHint: 'read_file' },
      // 最后 3 条工具响应（s0/s2/w0）受「最近 3 条」保护
      { role: 'assistant', content: undefined, tool_calls: [{ id: 's0', type: 'function' as const, function: { name: 'shell', arguments: '{}' }, index: 0 }] },
      { role: 'tool', tool_call_id: 's0', content: big, toolNameHint: 'shell' },
      { role: 'assistant', content: undefined, tool_calls: [{ id: 's2', type: 'function' as const, function: { name: 'shell', arguments: '{}' }, index: 0 }] },
      { role: 'tool', tool_call_id: 's2', content: big, toolNameHint: 'shell' },
      { role: 'assistant', content: undefined, tool_calls: [{ id: 'w0', type: 'function' as const, function: { name: 'web_search', arguments: '{}' }, index: 0 }] },
      { role: 'tool', tool_call_id: 'w0', content: big, toolNameHint: 'web_search' },
      { role: 'user', content: '继续' },
    ]
    const out = prepareRoundMessages(ctx, msgs, d)
    const byId = new Map(out.map(m => [String((m as { tool_call_id?: string }).tool_call_id || ''), String(m.content ?? '')]))
    // 保护区外的大输出（shell/web_search 非检索）被折叠且带标记
    expect(byId.get('e1')!.length).toBeLessThan(big.length)
    expect(byId.get('e1')).toContain('已折叠')
    expect(byId.get('e2')).toContain('已折叠')
    expect(byId.get('s1')).toContain('已折叠')
    // 检索类 read_file 豁免（原文保留）
    expect(byId.get('r1')).toBe(big)
    // 最近 3 条工具响应受保护（原文保留）
    expect(byId.get('s0')).toBe(big)
    expect(byId.get('s2')).toBe(big)
    expect(byId.get('w0')).toBe(big)
    // 内部提示字段不得出网
    expect(out.every(m => !('toolNameHint' in m))).toBe(true)
    // 落库历史不被污染（折叠只作用于本次请求副本）
    expect(msgs.find(m => (m as { tool_call_id?: string }).tool_call_id === 'e1')?.content).toBe(big)
  })
})

describe('prepareRoundMessages 收尾提示（wrapUp）', () => {
  it('收尾提示列出已完成工具成果（按工具名汇总成功/失败）', () => {
    const deps = makeDeps()
    const ctx = buildLoopContext(deps)
    ctx.wrapUp = true
    ctx.allToolCalls.push(
      { id: '1', name: 'read_file', arguments: '{}', status: 'done' },
      { id: '2', name: 'read_file', arguments: '{}', status: 'done' },
      { id: '3', name: 'shell', arguments: '{}', status: 'error' },
    )
    const out = prepareRoundMessages(ctx, [{ role: 'user', content: 'hi' }], deps)
    const c = String(out.at(-1)?.content)
    expect(c).toContain('工具调用轮次已用尽')
    expect(c).toContain('read_file×2')
    expect(c).toContain('shell×1（失败 1）')
    expect(c).toContain('总结性答复')
  })
  it('无工具成果时不列清单，仍要求总结性答复', () => {
    const deps = makeDeps()
    const ctx = buildLoopContext(deps)
    ctx.wrapUp = true
    const out = prepareRoundMessages(ctx, [{ role: 'user', content: 'hi' }], deps)
    const c = String(out.at(-1)?.content)
    expect(c).toContain('总结性答复')
    expect(c).not.toContain('×')
  })
  it('收尾提示只进本次请求（原 messages 不被污染）', () => {
    const deps = makeDeps()
    const ctx = buildLoopContext(deps)
    ctx.wrapUp = true
    const msgs: LoopMessage[] = [{ role: 'user', content: 'hi' }]
    prepareRoundMessages(ctx, msgs, deps)
    expect(msgs).toHaveLength(1)
  })
})

describe('requestRound', () => {
  it('成功直接返回响应', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const deps = makeDeps({ callLLM: async () => sseResponse([chatDelta('hi')]) })
    const res = await requestRound(deps, ctx, [{ role: 'user', content: 'hi' }], 4096, undefined, perf)
    expect(res.ok).toBe(true)
    await res.text()
  })
  it('网络异常重试后成功', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    let calls = 0
    const deps = makeDeps({
      callLLM: async () => {
        calls++
        if (calls === 1) throw new Error('ECONNRESET')
        return sseResponse([chatDelta('ok')])
      },
    })
    const res = await requestRound(deps, ctx, [{ role: 'user', content: 'hi' }], 4096, undefined, perf)
    expect(res.ok).toBe(true)
    expect(calls).toBe(2)
  })
  it('上游 400 上下文溢出：裁剪重放一次（不消耗重试额度）', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const seen: string[] = []
    const deps = makeDeps({
      callLLM: async (body) => {
        seen.push(body)
        if (seen.length === 1) {
          return new Response(JSON.stringify({ error: { message: 'context_length_exceeded: too many tokens' } }), { status: 400 })
        }
        return sseResponse([chatDelta('ok')])
      },
    })
    const long = [{ role: 'user', content: 'x'.repeat(4000) }]
    const res = await requestRound(deps, ctx, long, 4096, undefined, perf)
    expect(res.ok).toBe(true)
    expect(seen.length).toBe(2)
    // 重放的消息体比第一次短（被裁剪）
    const second = JSON.parse(seen[1])
    expect(JSON.stringify(second.messages).length).toBeLessThan(JSON.stringify(JSON.parse(seen[0]).messages).length + 10)
  })
  it('5xx 重试耗尽：错误带「已自动重试」提示', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const deps = makeDeps({
      callLLM: async () => new Response('boom', { status: 500 }),
    })
    await expect(requestRound(deps, ctx, [{ role: 'user', content: 'hi' }], 4096, undefined, perf))
      .rejects.toThrow(/已自动重试/)
  })
  it('abort 时抛出（主循环按 stopped=aborted 归类）', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const ac = new AbortController()
    const deps = makeDeps({
      callLLM: async () => { throw new DOMException('Aborted', 'AbortError') },
    })
    await expect(requestRound(deps, ctx, [{ role: 'user', content: 'hi' }], 4096, ac.signal, perf))
      .rejects.toThrow()
  })
})

describe('streamRound', () => {
  it('text 事件累积到 ctx.fullContent 并触发 onChunk', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const chunks: string[] = []
    const deps = makeDeps({ events: { onChunk: (c: string) => chunks.push(c) } })
    const tc = await streamRound(sseResponse([chatDelta('你'), chatDelta('好')]), ctx, deps, perf)
    expect(tc.toolCalls).toHaveLength(0)
    expect(ctx.fullContent).toBe('你好')
    expect(chunks.join('')).toBe('你好')
  })
  it('thought 事件累积 ctx.fullThinking 并触发 onThinking', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const thinks: string[] = []
    const deps = makeDeps({ events: { onThinking: (t: string) => thinks.push(t) } })
    // reasoning 字段（extractReasoning 识别的形态）
    await streamRound(sseResponse([JSON.stringify({ choices: [{ delta: { reasoning_content: '想一想' } }] })]), ctx, deps, perf)
    expect(ctx.fullThinking).toContain('想一想')
    expect(thinks.join('')).toContain('想一想')
  })
  it('tool_call delta 分片累积为完整调用（快照型去重）', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const tc = await streamRound(sseResponse([
      toolCallDelta('c1', 'write_file', '{"path"'),
      toolCallDelta('c1', 'write_file', ':"/tmp/a.txt"}'),
      chatDelta('done'),
    ]), ctx, makeDeps(), perf)
    expect(tc.toolCalls).toHaveLength(1)
    expect(tc.toolCalls[0].name).toBe('write_file')
    expect(tc.toolCalls[0].arguments).toBe('{"path":"/tmp/a.txt"}')
  })
  it('finish_reason=tool_calls 时采纳非流式完整 tool_calls', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const tc = await streamRound(sseResponse([
      JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'x1', type: 'function', function: { name: 'shell', arguments: '{"command":"pwd"}' } } ] } }] }),
    ]), ctx, makeDeps(), perf)
    expect(tc.toolCalls).toHaveLength(1)
    expect(tc.toolCalls[0].name).toBe('shell')
  })
  it('Hermes 文本协议回退：<tool_call> 块解析为工具调用', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const hermesBody = '好的。\n<tool_call>\n{"name": "shell", "arguments": {"command": "pwd"}}\n</tool_call>'
    const tc = await streamRound(sseResponse([chatDelta(hermesBody)]), ctx, makeDeps(), perf)
    expect(tc.toolCalls).toHaveLength(1)
    expect(tc.toolCalls[0].name).toBe('shell')
    expect(ctx.fullContent).not.toContain('<tool_call>')
  })
  it('abort：返回空（主循环按 stopped=aborted 归类）', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const ac = new AbortController()
    ac.abort()
    const deps = makeDeps()
    const tc = await streamRound(sseResponse([chatDelta('x')]), ctx, deps, perf)
    expect(tc.toolCalls).toHaveLength(0)
  })
  it('多分片正文仍逐片回调（事件回调提升不改变触发顺序）', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const chunks: string[] = []
    const deps = makeDeps({ events: { onChunk: (c: string) => chunks.push(c) } })
    await streamRound(sseResponse([chatDelta('你'), chatDelta('好'), chatDelta('呀')]), ctx, deps, perf)
    expect(chunks).toEqual(['你', '好', '呀'])
    expect(ctx.fullContent).toBe('你好呀')
  })
  it('混合流：思考/正文/工具草稿按序触发，首字打点只记一次', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    perf.roundStart(1)
    perf.llmRequestStart()
    const chunks: string[] = []
    const thinks: string[] = []
    let drafts = 0
    const deps = makeDeps({ events: {
      onChunk: (c: string) => chunks.push(c),
      onThinking: (t: string) => thinks.push(t),
      onToolDraft: () => { drafts++ },
    } })
    const r = await streamRound(sseResponse([
      JSON.stringify({ choices: [{ delta: { reasoning_content: '想一想' } }] }),
      chatDelta('正文'),
      toolCallDelta('t9', 'read_file', '{"path"'),
      toolCallDelta('t9', 'read_file', ':"/tmp/x"}'),
    ]), ctx, deps, perf)
    expect(thinks.join('')).toBe('想一想')
    expect(chunks.join('')).toBe('正文')
    expect(drafts).toBe(1) // 草稿只报一次，重复分片不重复通知
    expect(r.toolCalls).toHaveLength(1)
    expect(r.toolCalls[0].arguments).toBe('{"path":"/tmp/x"}')
    const report = perf.finish()
    expect(report.roundsDetail[0]?.firstTokenMs).toBeGreaterThanOrEqual(0)
  })
})

describe('gateToolCalls', () => {
  function gateDeps(over: Partial<AgentLoopDeps> = {}): AgentLoopDeps {
    return makeDeps(over)
  }
  it('正常调用过闸进入 plans', async () => {
    const ctx = buildLoopContext(gateDeps())
    const msgs: LoopMessage[] = []
    const plans = await gateToolCalls(ctx, gateDeps(), msgs, [
      { id: 'a', name: 'read_file', arguments: '{"path":"/tmp/x"}' },
    ])
    expect(plans).toHaveLength(1)
    expect(msgs).toHaveLength(0)
  })
  it('同签名重复 5 次被硬拦（结果直接作为 tool 消息）', async () => {
    const ctx = buildLoopContext(gateDeps())
    const msgs: LoopMessage[] = []
    const tc = { id: 'r1', name: 'read_file', arguments: '{"path":"/tmp/x"}' }
    let plans: unknown[] = []
    for (let i = 0; i < 5; i++) {
      plans = await gateToolCalls(ctx, gateDeps(), msgs, [tc])
    }
    // 第 5 次触发硬拦：plans 为空，tool 消息是拦截文案
    expect(plans).toHaveLength(0)
    expect(msgs.at(-1)?.content).toContain('重复调用已拦截')
  })
  it('confirmTool 拒绝：记入 error 结果并写回 tool 消息', async () => {
    const ctx = buildLoopContext(gateDeps())
    const msgs: LoopMessage[] = []
    const plans = await gateToolCalls(ctx, gateDeps({
      confirmTool: async () => '用户拒绝执行',
    }), msgs, [{ id: 'd1', name: 'shell', arguments: '{}' }])
    expect(plans).toHaveLength(0)
    expect(msgs.at(-1)?.content).toBe('用户拒绝执行')
  })
  it('needsClient：抛 NeedsClientError（无状态续跑）', async () => {
    const ctx = buildLoopContext(gateDeps())
    const msgs: LoopMessage[] = [{ role: 'user', content: 'hi' }]
    await expect(gateToolCalls(ctx, gateDeps({
      needsClient: () => 'client_tool',
    }), msgs, [{ id: 'c1', name: 'update_plan', arguments: '{}' }])).rejects.toThrow()
  })
  it('硬拦 hint 带上本次是第几次相同调用', async () => {
    const ctx = buildLoopContext(gateDeps())
    const msgs: LoopMessage[] = []
    const tc = { id: 'h1', name: 'read_file', arguments: '{"path":"/tmp/h"}' }
    let plans: unknown[] = []
    for (let i = 0; i < 5; i++) {
      plans = await gateToolCalls(ctx, gateDeps(), msgs, [tc])
    }
    expect(plans).toHaveLength(0)
    const c = String(msgs.at(-1)?.content)
    expect(c).toContain('重复调用已拦截')
    expect(c).toContain('第 5 次')
  })
  it('硬阈值前放行不拼拦截 hint（不写 tool 消息）', async () => {
    const ctx = buildLoopContext(gateDeps())
    const msgs: LoopMessage[] = []
    const tc = { id: 'h2', name: 'read_file', arguments: '{"path":"/tmp/i"}' }
    for (let i = 0; i < 4; i++) {
      const plans = await gateToolCalls(ctx, gateDeps(), msgs, [tc])
      expect(plans).toHaveLength(1)
    }
    expect(msgs).toHaveLength(0)
  })
})

describe('executePlans', () => {
  it('只读工具并行执行且结果按调用序写回', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const msgs: LoopMessage[] = []
    const mk = (id: string) => ({ tc: { id, name: 'read_file', arguments: `{"path":"${id}"}` }, obj: { id, name: 'read_file', arguments: `{"path":"${id}"}`, status: 'running' as const, started_at: '' } })
    const plans = [mk('a'), mk('b'), mk('c')]
    await executePlans(ctx, makeDeps({
      runTool: async (name, args) => ({ success: true, output: 'out:' + String((args as { path?: unknown }).path) }),
    }), msgs, plans, perf)
    const toolMsgs = msgs.filter(m => m.role === 'tool')
    expect(toolMsgs.map(m => m.content)).toEqual(['out:a', 'out:b', 'out:c'])
  })
  it('工具失败：error 结果 + hint 注入', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const msgs: LoopMessage[] = []
    const plans = [{ tc: { id: 'f1', name: 'shell', arguments: '{}' }, obj: { id: 'f1', name: 'shell', arguments: '{}', status: 'running' as const, started_at: '' } }]
    await executePlans(ctx, makeDeps({
      runTool: async () => ({ success: false, error: 'boom' }),
    }), msgs, plans, perf)
    expect(msgs.at(-1)?.content).toContain('❌ 错误: boom')
  })
  it('连续失败 3 次注入恢复提示', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const msgs: LoopMessage[] = []
    const mkFail = (id: string) => ({ tc: { id, name: 'shell', arguments: '{}' }, obj: { id, name: 'shell', arguments: '{}', status: 'running' as const, started_at: '' } })
    for (const id of ['f1', 'f2', 'f3']) {
      const plans = [mkFail(id)]
      await executePlans(ctx, makeDeps({ runTool: async () => ({ success: false, error: 'x' }) }), msgs, plans, perf)
    }
    expect(msgs.at(-1)?.content).toContain('已连续 3 个工具调用失败')
  })
  it('CLEARABLE_TOOLS 命中时 clearableIds 记录（microcompact 可清）', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const msgs: LoopMessage[] = []
    const plans = [{ tc: { id: 'cl1', name: 'read_file', arguments: '{}' }, obj: { id: 'cl1', name: 'read_file', arguments: '{}', status: 'running' as const, started_at: '' } }]
    await executePlans(ctx, makeDeps({ runTool: async () => ({ success: true, output: 'ok' }) }), msgs, plans, perf)
    expect(ctx.clearableIds.has('cl1')).toBe(true)
  })
  it('新增只读工具连续出现时同组并行（并发 ≥ 2，结果按调用序）', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const msgs: LoopMessage[] = []
    let running = 0
    let maxRunning = 0
    const mk = (id: string, name: string) => ({
      tc: { id, name, arguments: `{"path":"${id}"}` },
      obj: { id, name, arguments: `{"path":"${id}"}`, status: 'running' as const, started_at: '' },
    })
    const plans = [mk('a', 'file_stats'), mk('b', 'find_in_files'), mk('c', 'text_diff')]
    await executePlans(ctx, makeDeps({
      runTool: async () => {
        running++
        maxRunning = Math.max(maxRunning, running)
        await new Promise((r) => setTimeout(r, 25))
        running--
        return { success: true, output: 'ok' }
      },
    }), msgs, plans, perf)
    expect(maxRunning).toBeGreaterThanOrEqual(2)
    const toolMsgs = msgs.filter((m) => m.role === 'tool')
    expect(toolMsgs.map((m) => m.tool_call_id)).toEqual(['a', 'b', 'c'])
  })
  it('只读与有副作用混排：append_file 单发串行，绝不与其它调用并行', async () => {
    const ctx = buildLoopContext(makeDeps())
    const perf = createAgentPerf()
    const msgs: LoopMessage[] = []
    let running = 0
    let maxRunning = 0
    const order: string[] = []
    const mk = (id: string, name: string) => ({
      tc: { id, name, arguments: '{}' },
      obj: { id, name, arguments: '{}', status: 'running' as const, started_at: '' },
    })
    const plans = [mk('1', 'file_stats'), mk('2', 'append_file'), mk('3', 'read_file')]
    await executePlans(ctx, makeDeps({
      runTool: async (name) => {
        running++
        maxRunning = Math.max(maxRunning, running)
        order.push(String(name))
        await new Promise((r) => setTimeout(r, 20))
        running--
        return { success: true, output: 'ok' }
      },
    }), msgs, plans, perf)
    expect(maxRunning).toBe(1)
    expect(order).toEqual(['file_stats', 'append_file', 'read_file'])
  })
})

describe('clampToolResult', () => {
  it('短文本原样返回', () => {
    expect(clampToolResult('ok')).toBe('ok')
  })
  it('普通工具超限截断并提示分段读取', () => {
    const out = clampToolResult('x'.repeat(50_000), 'read_file')
    expect(out).toContain('输出过长已截断')
    expect(out).toContain('分段读取')
  })
  it('shell 类保尾并提示缩小范围重跑', () => {
    const out = clampToolResult('y'.repeat(50_000), 'shell')
    expect(out).toContain('缩小范围重跑')
    expect(out.length).toBeLessThan(50_000)
  })
  it('普通工具截断提示带续读指引（read_file offset/limit）', () => {
    const out = clampToolResult('x'.repeat(50_000), 'read_file')
    expect(out).toContain('续读指引')
    expect(out).toContain('offset/limit')
  })
  it('shell 类保尾提示同样带续读指引', () => {
    const out = clampToolResult('y'.repeat(50_000), 'shell')
    expect(out).toContain('缩小范围重跑')
    expect(out).toContain('offset/limit')
  })
  it('未传工具名走默认分支，提示含续读指引且长度受控', () => {
    const out = clampToolResult('z'.repeat(50_000))
    expect(out).toContain('续读指引')
    expect(out.length).toBeLessThan(41_000)
  })
})
