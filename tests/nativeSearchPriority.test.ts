import { describe, expect, test } from 'bun:test'
import { runModel, type ModelRuntimeOptions } from '../src/services/modelRuntime'
import { buildPresetProcessModelJsCode } from '../src/services/model/protocol'
import { SearchSession } from '../src/services/search'
import type { SearchSettings } from '../src/services/app/settings'

const LUNA = 'gpt-5.6-luna'
const GROK = 'grok-4.7'
const MODEL_BASE_URL = 'https://model.example.org/v1'
const RESPONSES_URL = `${MODEL_BASE_URL}/responses`
const CHAT_URL = `${MODEL_BASE_URL}/chat/completions`
const SEARCH_BASE_URL = 'https://search.example.org'
const SEARCH_URL = `${SEARCH_BASE_URL}/search`
const MODEL_KEY = 'fixture-model-key'
const SEARCH_KEY = 'fixture-search-key'
const QUERY = '核对 native priority fixture 的事实'
const NATIVE_SOURCE = 'https://sources.example.org/native'
const TOOL_SOURCE = 'https://sources.example.org/tool'
const TOOL_SNIPPET = 'Evidence obtained by the configured search service.'
const NATIVE_ANSWER = '{"answer":"native-priority"}'
const TOOL_ANSWER = '{"answer":"tool-fallback"}'
const DIRECT_ANSWER = '{"answer":"no-search-needed"}'
const IMAGE_URL = 'data:image/png;base64,ZmFrZS1pbWFnZQ=='

const jsonResponse = (value: unknown, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json' },
})

const sseResponse = (events: unknown[]) => new Response(
  events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
  { headers: { 'content-type': 'text/event-stream' } },
)

const citation = { type: 'url_citation', url: NATIVE_SOURCE, title: 'Native fixture source', start_index: 0, end_index: 6 }
const nativeSearch = (status = 'completed', sources = [{ url: NATIVE_SOURCE, title: 'Native fixture source' }]) => ({
  type: 'web_search_call', id: 'native-search', status, action: { type: 'search', query: QUERY, sources },
})
const nativeMessage = (text = NATIVE_ANSWER, annotations: unknown[] = [citation]) => ({
  type: 'message', id: 'native-message', role: 'assistant', status: 'completed',
  content: [{ type: 'output_text', text, annotations }],
})
const nativePayload = (output: unknown[] = [nativeSearch(), nativeMessage()]) => ({
  id: 'native-response', object: 'response', status: 'completed', output,
})
const nativeEvents = () => [
  { type: 'response.output_item.done', output_index: 0, item: nativeSearch() },
  { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: 'native-message', delta: NATIVE_ANSWER },
  { type: 'response.output_text.annotation.added', output_index: 1, content_index: 0, annotation_index: 0, annotation: citation },
  { type: 'response.output_item.done', output_index: 1, item: nativeMessage() },
  { type: 'response.completed', response: nativePayload() },
]

const chatResponse = (message: any, stream: boolean) => stream
  ? sseResponse([
    { choices: [{ index: 0, delta: message, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] },
  ])
  : jsonResponse({ choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] })

type FetchCall = { url: string; init: RequestInit; body: any }
type FixtureHandler = (call: FetchCall) => Response | Promise<Response>
type FixtureOptions = { native?: FixtureHandler; chat?: FixtureHandler; search?: FixtureHandler }

const makeFetchFixture = (options: FixtureOptions = {}) => {
  const calls: FetchCall[] = []
  const nativeCalls: FetchCall[] = []
  const chatCalls: FetchCall[] = []
  const searchCalls: FetchCall[] = []
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    const call = { url, init, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined }
    calls.push(call)
    if (url === RESPONSES_URL) {
      nativeCalls.push(call)
      if (options.native) return await options.native(call)
      return call.body.stream ? sseResponse(nativeEvents()) : jsonResponse(nativePayload())
    }
    if (url === CHAT_URL) {
      chatCalls.push(call)
      if (options.chat) return await options.chat(call)
      const hasEvidence = call.body.messages.some((message: any) => message.role === 'tool'
        || (typeof message.content === 'string' && message.content.includes(TOOL_SNIPPET)))
      return chatResponse(hasEvidence ? { role: 'assistant', content: TOOL_ANSWER } : {
        role: 'assistant', content: '', tool_calls: [{
          id: 'fixture-search-call', type: 'function',
          function: { name: 'web_search', arguments: JSON.stringify({ query: QUERY }) },
        }],
      }, call.body.stream)
    }
    if (url === SEARCH_URL) {
      searchCalls.push(call)
      if (options.search) return await options.search(call)
      return jsonResponse({ results: [{ url: TOOL_SOURCE, title: 'Tool fixture source', content: TOOL_SNIPPET }] })
    }
    throw new Error(`unexpected fixture URL: ${url}`)
  }) as typeof fetch
  return { fetcher, calls, nativeCalls, chatCalls, searchCalls }
}

const questionInput = (stream = false) => ({ messages: [{ role: 'user', content: QUERY }], stream })
const rateLimited: FixtureHandler = () => jsonResponse({ error: { message: 'fixture rate limit' } }, 429)

const makeHarness = (options: { model?: string; protocol?: 'openai-chat' | 'anthropic'; settings?: Partial<SearchSettings>; fetch?: FixtureOptions } = {}) => {
  const model = options.model || LUNA
  const protocol = options.protocol || 'openai-chat'
  const fixture = makeFetchFixture(options.fetch)
  const session = new SearchSession({
    mode: 'always', provider: 'tavily', baseUrl: SEARCH_BASE_URL, apiKey: SEARCH_KEY,
    maxSearches: 2, maxPages: 3, timeoutSeconds: 120, requestTimeoutSeconds: 5, cacheTtlMinutes: 0,
    ...options.settings,
  }, fixture.fetcher)
  const config = { baseUrl: MODEL_BASE_URL, apiKey: MODEL_KEY, model, modelId: model, protocol }
  const preset = new Function(buildPresetProcessModelJsCode({ protocol, modelId: model })
    + '\nreturn processModel;')() as ModelRuntimeOptions['process']
  const originalCalls: Array<{ input: any; config: any; signal: AbortSignal }> = []
  // Record the caller's process, but execute its real protocol adapter too.
  const process: ModelRuntimeOptions['process'] = async (input, cfg, fetcher, signal) => {
    originalCalls.push({ input: structuredClone(input), config: structuredClone(cfg), signal })
    return preset(input, cfg, fetcher, signal)
  }
  const run = (overrides: Partial<ModelRuntimeOptions> = {}) => runModel({
    input: questionInput(), config, process, fetcher: fixture.fetcher,
    signal: new AbortController().signal, search: session, searchQuery: QUERY, ...overrides,
  })
  return { ...fixture, session, originalCalls, run }
}

describe('已知型号优先原生搜索，失败后回原模型与通用搜索', () => {
  for (const stream of [false, true]) test(`Luna 原生成功时不执行原 process 或通用工具（stream=${stream}）`, async () => {
    const h = makeHarness()
    expect(await h.run({ input: questionInput(stream) })).toBe(NATIVE_ANSWER)

    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL])
    expect(h.originalCalls).toHaveLength(0)
    expect(h.nativeCalls[0].body.model).toBe(LUNA)
    expect(h.nativeCalls[0].body.tools).toEqual([{ type: 'web_search' }])
    expect(h.nativeCalls[0].body.tool_choice).toBe('required')
    expect(h.session.trace.searches).toBe(1) // SSE completion replays the same search ID.
    expect(h.session.trace.sources).toEqual([{ url: NATIVE_SOURCE, title: 'Native fixture source', snippet: '', cited: true }])
    expect(h.session.trace.state).toBe('complete')
    expect(h.session.nativeUnavailable.size).toBe(0)
  })

  test('grok-4.7 完成的原生搜索事件配合 citation 可直接作答', async () => {
    const h = makeHarness({ model: GROK, fetch: { native: () => jsonResponse(nativePayload([
      { type: 'web_search_call', id: 'grok-search', status: 'completed' },
      nativeMessage(),
    ])) } })

    expect(await h.run()).toBe(NATIVE_ANSWER)
    expect(h.nativeCalls[0].body.model).toBe(GROK)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL])
    expect(h.originalCalls).toHaveLength(0)
    expect(h.session.trace.sources[0]?.cited).toBe(true)
  })

  for (const model of [LUNA, GROK]) test(`${model} 原生 HTTP 429 后用原 process 完成函数搜索循环`, async () => {
    const h = makeHarness({ model, settings: { mode: 'auto' }, fetch: { native: rateLimited } })
    expect(await h.run()).toBe(TOOL_ANSWER)

    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, CHAT_URL, SEARCH_URL, CHAT_URL])
    expect(h.originalCalls).toHaveLength(2)
    expect(h.originalCalls[0].config.model).toBe(model)
    expect(h.originalCalls[0].config.protocol).toBe('openai-chat')
    expect(h.chatCalls[0].body.tools.map((tool: any) => tool.function.name)).toContain('web_search')
    expect(h.chatCalls[1].body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'fixture-search-call', content: expect.stringContaining(TOOL_SNIPPET) }),
    ]))
    expect(new Headers(h.nativeCalls[0].init.headers).get('authorization')).toBe(`Bearer ${MODEL_KEY}`)
    expect(new Headers(h.searchCalls[0].init.headers).get('authorization')).toBe(`Bearer ${SEARCH_KEY}`)
    expect(JSON.stringify(h.nativeCalls[0])).not.toContain(SEARCH_KEY)
    expect(JSON.stringify(h.searchCalls[0])).not.toContain(MODEL_KEY)
    expect(h.session.nativeUnavailable.size).toBe(1)
  })

  test('Anthropic 配置的 Luna 原生 429 后通过 Responses functions 搜索及回传，不请求 messages', async () => {
    const callId = 'responses-search-call'
    let responses = 0
    const h = makeHarness({ model: LUNA, protocol: 'anthropic', settings: { mode: 'auto' }, fetch: {
      native: call => {
        switch (responses++) {
          case 0: return rateLimited(call)
          case 1: return jsonResponse(nativePayload([{
            type: 'function_call', id: 'responses-function-item', call_id: callId,
            name: 'web_search', arguments: JSON.stringify({ query: QUERY }), status: 'completed',
          }]))
          case 2: return jsonResponse(nativePayload([nativeMessage(TOOL_ANSWER, [])]))
          default: throw new Error('unexpected repeated Responses attempt')
        }
      },
    } })

    expect(await h.run()).toBe(TOOL_ANSWER)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, RESPONSES_URL, SEARCH_URL, RESPONSES_URL])
    expect(h.calls.some(call => new URL(call.url).pathname.endsWith('/messages'))).toBe(false)
    expect(h.originalCalls).toHaveLength(0)
    expect(h.chatCalls).toHaveLength(0)
    expect(h.nativeCalls).toHaveLength(3)
    expect(h.nativeCalls.filter(call => call.body.tools?.some((tool: any) => tool.type === 'web_search' || tool.type === 'web_search_preview'))).toHaveLength(1)
    expect(h.nativeCalls[0].body.tools).toEqual([{ type: 'web_search' }])
    for (const call of h.nativeCalls.slice(1)) {
      expect(call.body.model).toBe(LUNA)
      expect(call.body.tools.length).toBeGreaterThan(0)
      expect(call.body.tools.every((tool: any) => tool.type === 'function')).toBe(true)
      expect(call.body.tools.map((tool: any) => tool.name)).toContain('web_search')
    }
    expect(h.nativeCalls[1].body.input.some((item: any) => item.type === 'function_call' || item.type === 'function_call_output')).toBe(false)
    expect(h.nativeCalls[2].body.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'function_call', call_id: callId, name: 'web_search', arguments: JSON.stringify({ query: QUERY }) }),
      expect.objectContaining({ type: 'function_call_output', call_id: callId, output: expect.stringContaining(TOOL_SNIPPET) }),
    ]))
    expect(h.searchCalls).toHaveLength(1)
    expect(h.session.trace.sources.map(source => source.url)).toEqual([TOOL_SOURCE])
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.nativeUnavailable.size).toBe(1)
  })

  test('always 下原生静默忽略搜索时，客户端预搜后交原 process 核对', async () => {
    const h = makeHarness({ fetch: { native: () => jsonResponse(nativePayload([nativeMessage(NATIVE_ANSWER, [])])) } })
    expect(await h.run()).toBe(TOOL_ANSWER)

    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, SEARCH_URL, CHAT_URL])
    expect(JSON.stringify(h.chatCalls[0].body.messages)).toContain(TOOL_SNIPPET)
    expect(JSON.stringify(h.chatCalls[0].body.messages)).not.toContain(NATIVE_ANSWER)
    expect(h.session.nativeUnavailable.size).toBe(1)
  })

  test('always 下 grok-4.7 仅返回搜索事件却没有来源时回通用搜索', async () => {
    const h = makeHarness({ model: GROK, fetch: { native: () => jsonResponse(nativePayload([
      nativeSearch('completed', []), nativeMessage(NATIVE_ANSWER, []),
    ])) } })

    expect(await h.run()).toBe(TOOL_ANSWER)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, SEARCH_URL, CHAT_URL])
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.nativeUnavailable.size).toBe(1)
  })

  test('auto 下 grok-4.7 没有真实搜索时回原 process，由原模型选择直接回答', async () => {
    const h = makeHarness({ model: GROK, settings: { mode: 'auto' }, fetch: {
      native: () => jsonResponse(nativePayload([nativeMessage('我先联网核实', [])])),
      chat: call => chatResponse({ role: 'assistant', content: DIRECT_ANSWER }, call.body.stream),
    } })

    expect(await h.run()).toBe(DIRECT_ANSWER)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, CHAT_URL])
    expect(h.nativeCalls[0].body.tool_choice).toBe('auto')
    expect(h.chatCalls[0].body.tool_choice).toBe('auto')
    expect(h.chatCalls[0].body.tools.map((tool: any) => tool.function.name)).toContain('web_search')
    expect(h.originalCalls).toHaveLength(1)
    expect(h.searchCalls).toHaveLength(0)
    expect(h.session.trace.searches).toBe(0)
    expect(h.session.trace.sources).toEqual([])
    expect(h.session.nativeUnavailable.size).toBe(1)
    expect(JSON.stringify(h.chatCalls[0].body.messages)).not.toContain('我先联网核实')
  })

  test('auto 下 grok-4.7 原生只作联网承诺时，回原 process 完成真实工具循环', async () => {
    const h = makeHarness({ model: GROK, settings: { mode: 'auto' }, fetch: {
      native: () => jsonResponse(nativePayload([nativeMessage('我先联网核实', [])])),
    } })

    expect(await h.run()).toBe(TOOL_ANSWER)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, CHAT_URL, SEARCH_URL, CHAT_URL])
    expect(h.chatCalls[0].body.tool_choice).toBe('auto')
    expect(h.originalCalls).toHaveLength(2)
    expect(h.searchCalls).toHaveLength(1)
    expect(h.chatCalls[1].body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'fixture-search-call', content: expect.stringContaining(TOOL_SNIPPET) }),
    ]))
    expect(h.session.trace.sources.map(source => source.url)).toEqual([TOOL_SOURCE])
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.nativeUnavailable.size).toBe(1)
    expect(JSON.stringify(h.chatCalls[0].body.messages)).not.toContain('我先联网核实')
  })

  test('同题同一模型失败后，后续调用复用通用资料且不再尝试原生', async () => {
    const h = makeHarness({ settings: { mode: 'auto' }, fetch: { native: rateLimited } })
    expect(await h.run()).toBe(TOOL_ANSWER)
    expect(h.session.nativeUnavailable.size).toBe(1)

    expect(await h.run()).toBe(TOOL_ANSWER)
    expect(h.nativeCalls).toHaveLength(1)
    expect(h.searchCalls).toHaveLength(1)
    expect(h.originalCalls).toHaveLength(3)
    expect(JSON.stringify(h.originalCalls[2].input.messages)).toContain(TOOL_SNIPPET)
  })

  test('maxSearches=1 时失败 native 事件保留计数但退还有效搜索预算', async () => {
    const h = makeHarness({ settings: { maxSearches: 1 }, fetch: { native: () => jsonResponse(nativePayload([
      nativeSearch('failed', []), nativeMessage(NATIVE_ANSWER, []),
    ])) } })

    expect(await h.run()).toBe(TOOL_ANSWER)
    expect(h.nativeCalls).toHaveLength(1)
    expect(h.searchCalls).toHaveLength(1)
    expect(h.session.trace.searches).toBe(2)
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.budget).toEqual({ searchesRemaining: 0, pagesRemaining: 3 })
    expect(h.session.trace.sources.map(source => source.url)).toContain(TOOL_SOURCE)
  })

  test('原生失败只退还 nativeSearchCount 的增量，保留并行通用搜索成功的预算', async () => {
    let signalNativeStarted!: () => void
    let releaseNative!: () => void
    const nativeStarted = new Promise<void>(resolve => { signalNativeStarted = resolve })
    const nativeGate = new Promise<void>(resolve => { releaseNative = resolve })
    const h = makeHarness({ settings: { maxSearches: 2 }, fetch: { native: async () => {
      signalNativeStarted()
      await nativeGate
      return jsonResponse(nativePayload([nativeSearch('failed', []), nativeMessage(NATIVE_ANSWER, [])]))
    } } })

    const pending = h.run()
    try {
      await nativeStarted
      const concurrent = JSON.parse(await h.session.execute('web_search', JSON.stringify({ query: 'parallel successful fixture search' }), new AbortController().signal))
      expect(concurrent.sources.map((source: { url: string }) => source.url)).toEqual([TOOL_SOURCE])
      expect(h.session.trace.searches).toBe(1)
      expect(h.session.nativeSearchCount).toBe(0)
      expect(h.session.searchBudgetUsed).toBe(1)

      releaseNative()
      expect(await pending).toBe(TOOL_ANSWER)
      expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, SEARCH_URL, CHAT_URL])
      expect(h.session.trace.searches).toBe(2)
      expect(h.session.nativeSearchCount).toBe(1)
      expect(h.session.searchBudgetUsed).toBe(1)
      expect(h.session.budget).toEqual({ searchesRemaining: 1, pagesRemaining: 3 })
      expect(h.searchCalls).toHaveLength(1)
      expect(JSON.stringify(h.originalCalls[0].input.messages)).toContain(TOOL_SNIPPET)
    } finally {
      releaseNative()
      await pending.catch(() => {})
    }
  })

  test('原生和通用搜索均失败时终止，不从通用路径再次回原生', async () => {
    const h = makeHarness({ settings: { mode: 'auto' }, fetch: {
      native: rateLimited,
      search: () => jsonResponse({ error: 'fixture search unavailable' }, 500),
    } })

    await expect(h.run()).rejects.toThrow()
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, CHAT_URL, SEARCH_URL, CHAT_URL])
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.nativeUnavailable.size).toBe(1)
    expect(h.session.trace.state).toBe('failed')
  })

  test('调用前已取消时不执行任何模型或搜索请求', async () => {
    const controller = new AbortController()
    controller.abort(new Error('fixture cancelled before call'))
    const h = makeHarness()

    await expect(h.run({ signal: controller.signal })).rejects.toThrow('fixture cancelled before call')
    expect(h.calls).toHaveLength(0)
    expect(h.originalCalls).toHaveLength(0)
    expect(h.session.nativeUnavailable.size).toBe(0)
  })

  test('原生请求中取消时向上传播取消，不启动通用兜底或标记模型不可用', async () => {
    const controller = new AbortController()
    const reason = new Error('fixture cancelled in native request')
    const h = makeHarness({ fetch: { native: call => {
      controller.abort(reason)
      throw call.init.signal?.reason || reason
    } } })

    await expect(h.run({ signal: controller.signal })).rejects.toThrow(reason.message)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL])
    expect(h.nativeCalls[0].init.signal?.aborted).toBe(true)
    expect(h.originalCalls).toHaveLength(0)
    expect(h.session.nativeUnavailable.size).toBe(0)
  })

  test('off 下已知型号只执行原 process，不注入任何搜索工具', async () => {
    const h = makeHarness({ model: GROK, settings: { mode: 'off' }, fetch: {
      chat: call => chatResponse({ role: 'assistant', content: DIRECT_ANSWER }, call.body.stream),
    } })

    expect(await h.run()).toBe(DIRECT_ANSWER)
    expect(h.calls.map(call => call.url)).toEqual([CHAT_URL])
    expect(h.originalCalls).toHaveLength(1)
    expect(h.chatCalls[0].body.tools || []).toEqual([])
    expect(h.chatCalls[0].body.tool_choice).toBeUndefined()
    expect(h.session.trace.searches).toBe(0)
    expect(h.session.nativeUnavailable.size).toBe(0)
  })

  test('原生流失败后从原始图片消息重启，不带未完成工具历史并清空临时输出', async () => {
    const partialText = 'native partial answer'
    const partialReasoning = 'native partial reasoning'
    const abandonedCallId = 'native-abandoned-call'
    const controller = new AbortController()
    const originalInput = { messages: [
      { role: 'system', content: 'Original fixture system message' },
      { role: 'user', content: [
        { type: 'text', text: QUERY },
        { type: 'image_url', image_url: { url: IMAGE_URL, detail: 'high' } },
      ] },
    ], stream: true }
    const snapshot = structuredClone(originalInput)
    const contentUpdates: string[] = []
    const reasoningUpdates: string[] = []
    const h = makeHarness({ settings: { mode: 'auto' }, fetch: { native: () => sseResponse([
      { type: 'response.reasoning_text.delta', delta: partialReasoning },
      { type: 'response.output_text.delta', delta: partialText },
      { type: 'response.output_item.added', item: { type: 'function_call', id: 'native-function-item', call_id: abandonedCallId, name: 'web_search' } },
      { type: 'response.function_call_arguments.delta', item_id: 'native-function-item', delta: '{"query":' },
      { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } },
    ]) } })

    expect(await h.run({ input: originalInput, signal: controller.signal,
      onContent: text => { contentUpdates.push(text) }, onReasoning: text => { reasoningUpdates.push(text) },
    })).toBe(TOOL_ANSWER)

    expect(h.nativeCalls[0].body.input).toEqual(expect.arrayContaining([
      { role: 'user', content: [
        { type: 'input_text', text: QUERY },
        { type: 'input_image', image_url: IMAGE_URL, detail: 'high' },
      ] },
    ]))
    const fallback = h.chatCalls[0].body
    expect(fallback.messages).toEqual(expect.arrayContaining(snapshot.messages))
    expect(fallback.messages.some((message: any) => message.role === 'tool' || message.tool_calls || message.response_items)).toBe(false)
    expect(JSON.stringify(fallback)).not.toContain(abandonedCallId)
    expect(JSON.stringify(fallback)).not.toContain(partialText)
    expect(JSON.stringify(fallback)).not.toContain(partialReasoning)
    expect(h.originalCalls[0].signal).toBe(controller.signal)
    expect(originalInput).toEqual(snapshot)
    expect(contentUpdates).toContain(partialText)
    expect(contentUpdates.indexOf('')).toBeGreaterThan(contentUpdates.indexOf(partialText))
    expect(contentUpdates.at(-1)).toBe(TOOL_ANSWER)
    expect(reasoningUpdates).toEqual([partialReasoning, ''])
    expect(h.nativeCalls).toHaveLength(1)
    expect(h.searchCalls).toHaveLength(1)
  })

  test('native incomplete JSON 即使带完成搜索和有效答案也拒绝，回工具作答', async () => {
    const h = makeHarness({ fetch: { native: () => jsonResponse({
      ...nativePayload(), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    }) } })

    expect(await h.run()).toBe(TOOL_ANSWER)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, SEARCH_URL, CHAT_URL])
    expect(h.originalCalls).toHaveLength(1)
    expect(h.session.nativeUnavailable.size).toBe(1)
    expect(JSON.stringify(h.chatCalls[0].body.messages)).not.toContain(NATIVE_ANSWER)
  })

  test('native SSE 已有搜索来源和完整答案但 EOF 前缺少 completed 时仍回工具', async () => {
    const h = makeHarness({ fetch: { native: () => sseResponse(nativeEvents().filter(event => event.type !== 'response.completed')) } })

    expect(await h.run({ input: questionInput(true) })).toBe(TOOL_ANSWER)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL, SEARCH_URL, CHAT_URL])
    expect(h.session.trace.searches).toBe(2)
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.nativeUnavailable.size).toBe(1)
    expect(JSON.stringify(h.chatCalls[0].body.messages)).not.toContain(NATIVE_ANSWER)
  })

  test('未知型号通用搜索失败后保持原协议，不擅自转到 Responses', async () => {
    const h = makeHarness({ model: 'fixture-unknown-model', settings: { mode: 'auto' }, fetch: {
      search: () => jsonResponse({ error: 'fixture search unavailable' }, 500),
    } })

    await expect(h.run()).rejects.toThrow('没有取得证据')
    expect(h.calls.map(call => call.url)).toEqual([CHAT_URL, SEARCH_URL, CHAT_URL])
    expect(h.originalCalls).toHaveLength(2)
    expect(h.session.searchBudgetUsed).toBe(1)
    expect(h.session.nativeUnavailable.size).toBe(0)
  })

  test('原生模型明确返回不确定时不再强迫另一轮搜索', async () => {
    const review = '{"answer":"不确定","needs_review":true,"reason":"现有资料存在矛盾"}'
    const h = makeHarness({ fetch: { native: () => jsonResponse(nativePayload([nativeMessage(review, [])])) } })
    expect(await h.run()).toBe(review)
    expect(h.calls.map(call => call.url)).toEqual([RESPONSES_URL])
    expect(h.session.trace.messages.at(-1)).toContain('待人工核查')
  })
})
