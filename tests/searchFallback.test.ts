import { describe, expect, test } from 'bun:test'
import { runModel } from '../src/services/modelRuntime'
import { buildPresetProcessModelJsCode } from '../src/services/model/protocol'
import { SearchSession } from '../src/services/search'
import type { SearchSettings } from '../src/services/app/settings'

const MODEL_BASE = 'https://model.example.org/v1'
const CHAT_URL = MODEL_BASE + '/chat/completions'
const SEARCH_BASE = 'https://search.example.org'
const SOURCE_URL = 'https://sources.example.org/fixture'
const SUMMARY = 'Earlier usable fixture evidence'
const ANSWER = JSON.stringify({ answer: '42', needs_review: false })
const REVIEW = JSON.stringify({ answer: '', needs_review: true, reason: '检索资料不足，请人工核查' })
const signal = () => new AbortController().signal
const tool = (query: string) => ({ role: 'assistant', content: '', tool_calls: [{
  id: 'call-' + query, type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query }) },
}] })
const evidence = () => Response.json({ results: [{ url: SOURCE_URL, title: 'Fixture', content: SUMMARY }] })
const textTool = (query: string, name = 'search') => [
  '<｜DSML｜calls>',
  `<｜DSML｜invoke name="${name}">`,
  `<｜DSML｜parameter name="query" string="true">${query}</｜DSML｜parameter>`,
  '</｜DSML｜invoke>',
  '</｜DSML｜calls>',
].join('\n')

const streamResponse = (message: { content?: string; tool_calls?: unknown[] }) => {
  const contentDeltas = (message.content?.match(/[\s\S]{1,7}/g) || []).map(content => ({ content }))
  const deltas = message.tool_calls ? [{ tool_calls: message.tool_calls }, ...contentDeltas] : contentDeltas
  const events = [
    ...deltas.map(delta => ({ choices: [{ index: 0, delta, finish_reason: null }] })),
    { choices: [{ index: 0, delta: {}, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] },
  ]
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

const harness = (options: {
  search: (query: string, count: number) => Response | Promise<Response>
  reply: (body: any, count: number) => any
  settings?: Partial<SearchSettings>
  stream?: boolean
}) => {
  const calls: string[] = [], messages: any[] = []
  const contentUpdates: string[] = []
  let searches = 0
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    if (url.startsWith(SEARCH_BASE + '/search?')) {
      return options.search(new URL(url).searchParams.get('q')!, ++searches)
    }
    if (url === CHAT_URL) {
      const body = JSON.parse(String(init?.body))
      messages.push(body)
      const message = options.reply(body, messages.length)
      return body.stream ? streamResponse(message) : Response.json({ choices: [{ message }] })
    }
    throw new Error('unexpected fixture URL: ' + url)
  }) as typeof fetch
  const session = new SearchSession({
    mode: 'auto', provider: 'searxng', apiKey: '', baseUrl: SEARCH_BASE,
    maxSearches: 3, maxPages: 2, timeoutSeconds: 120, requestTimeoutSeconds: 5, cacheTtlMinutes: 0,
    ...options.settings,
  }, fetcher)
  const process = new Function(buildPresetProcessModelJsCode({ protocol: 'openai-chat', modelId: 'deepseek-v4.1-flash' })
    + '\nreturn processModel;')()
  const run = (abortSignal = signal()) => runModel({
    input: { messages: [{ role: 'user', content: 'original question' }], stream: options.stream ?? false },
    config: { baseUrl: MODEL_BASE, model: 'deepseek-v4.1-flash', protocol: 'openai-chat' },
    process, fetcher, signal: abortSignal, search: session, searchQuery: 'original question',
    onContent: text => contentUpdates.push(text),
  })
  return { calls, contentUpdates, messages, session, run }
}

describe('普通模型通过原协议函数工具恢复检索', () => {
  test('先成功再空查询时保留摘要、工具历史与原协议', async () => {
    const h = harness({
      search: query => query === 'good' ? evidence() : Response.json({ results: [] }),
      reply: (_body, count) => count === 1 ? tool('good') : count === 2 ? tool('empty') : { content: ANSWER },
    })

    expect(await h.run()).toBe(ANSWER)
    expect(h.calls.map(url => new URL(url).pathname)).toEqual([
      '/v1/chat/completions', '/search', '/v1/chat/completions', '/search', '/v1/chat/completions',
    ])
    const outputs = h.messages[2].messages.filter((message: any) => message.role === 'tool').map((message: any) => JSON.parse(message.content))
    expect(outputs[0].sources[0].snippet).toBe(SUMMARY)
    expect(outputs[1].no_results).toBe(true)
    expect(h.session.searchBudgetUsed).toBe(2)
    expect(h.session.trace.sources[0].snippet).toBe(SUMMARY)
    expect(h.session.trace.state).toBe('complete')
  })

  test('always 预搜为空时把结果交给模型换词，第二次可成功', async () => {
    const h = harness({
      settings: { mode: 'always', maxSearches: 2 },
      search: query => query === 'rephrased' ? evidence() : Response.json({ results: [] }),
      reply: (body, count) => {
        if (count === 1) {
          expect(JSON.stringify(body.messages)).toContain('no_results')
          expect(JSON.stringify(body.messages)).toContain('换词')
          return tool('rephrased')
        }
        return { content: ANSWER }
      },
    })

    expect(await h.run()).toBe(ANSWER)
    expect(h.calls.map(url => new URL(url).pathname)).toEqual([
      '/search', '/v1/chat/completions', '/search', '/v1/chat/completions',
    ])
    expect(h.session.searchBudgetUsed).toBe(2)
  })

  for (const failure of ['HTTP 503', 'network error']) test(`${failure}后原模型可返回明确 needs_review`, async () => {
    const h = harness({
      search: () => {
        if (failure === 'network error') throw new Error('fixture network error')
        return Response.json({ error: 'fixture unavailable' }, { status: 503 })
      },
      reply: (_body, count) => count === 1 ? tool('failed-query') : { content: REVIEW },
    })

    expect(await h.run()).toBe(REVIEW)
    expect(h.calls.map(url => new URL(url).pathname)).toEqual(['/v1/chat/completions', '/search', '/v1/chat/completions'])
    const output = JSON.parse(h.messages[1].messages.at(-1).content)
    expect(output.error).toBeTruthy()
    expect(output.instruction).toContain('换词')
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.trace.sources).toHaveLength(0)
  })

  test('always 无搜索证据时允许明确人工核查输出', async () => {
    const h = harness({
      settings: { mode: 'always', maxSearches: 1 },
      search: () => Response.json({ results: [] }),
      reply: () => ({ content: REVIEW }),
    })
    expect(await h.run()).toBe(REVIEW)
    expect(h.calls.map(url => new URL(url).pathname)).toEqual(['/search', '/v1/chat/completions'])
  })

  test('本模型已尝试检索却无证据时拦截硬答', async () => {
    const h = harness({
      search: () => Response.json({ results: [] }),
      reply: (_body, count) => count === 1 ? tool('empty') : { content: ANSWER },
    })
    await expect(h.run()).rejects.toThrow()
    expect(h.calls.map(url => new URL(url).pathname)).toEqual(['/v1/chat/completions', '/search', '/v1/chat/completions'])
    expect(h.session.trace.sources).toHaveLength(0)
  })

  test('调用前取消时保留取消原因且不发起请求', async () => {
    const h = harness({ search: evidence, reply: () => ({ content: REVIEW }) })
    const abort = new AbortController()
    abort.abort(new Error('fixture cancelled'))
    await expect(h.run(abort.signal)).rejects.toThrow('fixture cancelled')
    expect(h.calls).toHaveLength(0)
  })
})

describe('DeepSeek 正文搜索调用', () => {
  const query = '真空光速 299792458'

  for (const stream of [false, true]) test(`完整 DSML 搜索回传工具结果后作答（stream=${stream}）`, async () => {
    const h = harness({
      stream,
      search: evidence,
      reply: (_body, count) => ({ content: count === 1 ? textTool(query) : ANSWER }),
    })

    expect(await h.run()).toBe(ANSWER)
    expect(h.calls.map(url => new URL(url).pathname)).toEqual(['/v1/chat/completions', '/search', '/v1/chat/completions'])
    expect(new URL(h.calls[1]).searchParams.get('q')).toBe(query)
    const [request, result] = h.messages[1].messages.slice(-2)
    expect(request.role).toBe('assistant')
    expect(request.content).not.toContain('DSML')
    expect(request.tool_calls).toHaveLength(1)
    const [call] = request.tool_calls
    expect(call.id).toEqual(expect.any(String))
    expect(call.id.length).toBeGreaterThan(0)
    expect(call.type).toBe('function')
    expect(call.function.name).toBe('web_search')
    expect(JSON.parse(call.function.arguments)).toEqual({ query })
    expect(result).toMatchObject({ role: 'tool', tool_call_id: call.id })
    expect(JSON.parse(result.content).sources[0]).toMatchObject({ url: SOURCE_URL, snippet: SUMMARY })
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.trace.state).toBe('complete')
    expect(h.contentUpdates.at(-1)).toBe(ANSWER)
    expect(h.contentUpdates.every(text => ANSWER.startsWith(text))).toBe(true)
  })

  test('标准 tool_calls 优先，正文中相同调用不再回传一次', async () => {
    const standard = tool(query)
    const h = harness({
      search: evidence,
      reply: (_body, count) => count === 1 ? { ...standard, content: textTool(query) } : { content: ANSWER },
    })

    expect(await h.run()).toBe(ANSWER)
    expect(h.calls.map(url => new URL(url).pathname)).toEqual(['/v1/chat/completions', '/search', '/v1/chat/completions'])
    const [request, result] = h.messages[1].messages.slice(-2)
    expect(request.tool_calls).toEqual(standard.tool_calls)
    expect(result).toMatchObject({ role: 'tool', tool_call_id: standard.tool_calls[0].id })
    expect(h.messages[1].messages.filter((message: { role: string }) => message.role === 'tool')).toHaveLength(1)
  })

  for (const [label, content] of [
    ['答案字段包含标记', JSON.stringify({ answer: textTool(query), needs_review: false })],
    ['完整 JSON 答案后带标记', `${ANSWER}\n${textTool(query)}`],
    ['引号内的示例', `“${textTool(query)}”`],
    ['代码围栏内的示例', `\`\`\`xml\n${textTool(query)}\n\`\`\``],
  ]) test(`${label}不触发搜索`, async () => {
    const h = harness({ search: evidence, reply: () => ({ content }) })

    expect(await h.run()).toBe(content)
    expect(h.calls).toEqual([CHAT_URL])
    expect(h.session.searchBudgetUsed).toBe(0)
  })

  for (const content of [textTool(query).replace('\n</｜DSML｜calls>', ''), textTool(query, 'read_page'),
    '<tool_uses><tool_use><tool_name>web_search</tool_name><parameters><query>无效</query></tool_use></tool_use></tool_uses>',
  ]) test(`独立但无效的工具信封交给复核，不执行参数：${content.slice(0, 16)}`, async () => {
    const h = harness({ search: evidence, reply: () => ({ content }), stream: true })
    expect(JSON.parse(await h.run())).toMatchObject({ needs_review: true, reason: expect.stringContaining('未被执行') })
    expect(h.calls).toEqual([CHAT_URL])
    expect(h.session.searchBudgetUsed).toBe(0)
    expect(h.contentUpdates.some(update => update.includes('<'))).toBe(false)
  })

  test('搜索关闭时不执行正文调用', async () => {
    const h = harness({ settings: { mode: 'off' }, search: evidence, reply: () => ({ content: textTool(query) }) })

    await h.run().catch(() => undefined)
    expect(h.calls).toEqual([CHAT_URL])
    expect(h.messages[0].tools || []).toEqual([])
    expect(h.session.searchBudgetUsed).toBe(0)
  })

  test('搜索预算用完时额外的正文调用不发起搜索请求', async () => {
    const h = harness({
      settings: { maxSearches: 1 },
      search: evidence,
      reply: (_body, count) => ({ content: count === 1 ? textTool(query) : count === 2 ? textTool('重复核对') : ANSWER }),
    })

    await h.run().catch(() => undefined)
    expect(h.calls.slice(0, 3).map(url => new URL(url).pathname)).toEqual(['/v1/chat/completions', '/search', '/v1/chat/completions'])
    expect(h.calls.filter(url => url.startsWith(`${SEARCH_BASE}/search?`))).toHaveLength(1)
    expect((h.messages[1].tools || []).map((candidate: { function: { name: string } }) => candidate.function.name)).not.toContain('web_search')
    expect(h.session.searchBudgetUsed).toBe(1)
  })
})
