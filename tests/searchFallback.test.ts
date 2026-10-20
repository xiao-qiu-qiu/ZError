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

const harness = (options: {
  search: (query: string, count: number) => Response | Promise<Response>
  reply: (body: any, count: number) => any
  settings?: Partial<SearchSettings>
}) => {
  const calls: string[] = [], messages: any[] = []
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
      return Response.json({ choices: [{ message: options.reply(body, messages.length) }] })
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
    input: { messages: [{ role: 'user', content: 'original question' }], stream: false },
    config: { baseUrl: MODEL_BASE, model: 'deepseek-v4.1-flash', protocol: 'openai-chat' },
    process, fetcher, signal: abortSignal, search: session, searchQuery: 'original question',
  })
  return { calls, messages, session, run }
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
