import { describe, expect, test } from 'bun:test'
import { runModel } from '../src/services/modelRuntime'
import { SearchSession } from '../src/services/search'
import type { SearchSettings } from '../src/services/app/settings'

const SOURCE_URL = 'https://source.example.org/fixture'
const SEARCH_URL = 'https://search.example.org'

const baseSettings: SearchSettings = {
  mode: 'auto',
  provider: 'searxng',
  apiKey: '',
  baseUrl: SEARCH_URL,
  maxSearches: 2,
  maxPages: 2,
  timeoutSeconds: 120,
  requestTimeoutSeconds: 20,
  cacheTtlMinutes: 0,
}

const settings = (overrides: Partial<SearchSettings> = {}): SearchSettings => ({ ...baseSettings, ...overrides })
const signal = () => new AbortController().signal

const fixtureFetch = (async (input: RequestInfo | URL) => {
  const url = String(input)
  if (url.startsWith(`${SEARCH_URL}/search?`)) {
    return Response.json({
      results: [{ url: SOURCE_URL, title: 'Fixture source', content: 'A factual fixture summary for the search workflow.' }],
    })
  }
  throw new Error(`unexpected fixture URL: ${url}`)
}) as typeof fetch

const toolNames = (input: any): string[] => (input.tools || []).map((tool: any) => tool.function?.name || tool.type)

const runWithFinalAnswer = (session: SearchSession, seen: any[]) => runModel({
  input: { messages: [{ role: 'user', content: '核对 fixture 事实' }] },
  config: { model: 'fixture' },
  signal: signal(),
  search: session,
  fetcher: fixtureFetch,
  process: async input => {
    seen.push(structuredClone(input))
    return { content: 'fixture answer' }
  },
})

describe('search workflow budget', () => {
  test('搜索预算用完后只把 read_page 交给下一轮，并在 web_search 输出中报告预算', async () => {
    const session = new SearchSession(settings({ maxSearches: 1, maxPages: 1 }), fixtureFetch)
    const first = JSON.parse(await session.execute('web_search', JSON.stringify({ query: 'fixture fact' }), signal()))

    expect(first.budget).toEqual({ searchesRemaining: 0, pagesRemaining: 1 })

    const seen: any[] = []
    await expect(runWithFinalAnswer(session, seen)).resolves.toBe('fixture answer')
    expect(seen).toHaveLength(1)
    expect(toolNames(seen[0])).toEqual(['read_page'])
    expect(seen[0].messages[0].content).toContain('read_page')
    expect(seen[0].messages[0].content).not.toContain('web_search')

    const exhausted = JSON.parse(await session.execute('web_search', JSON.stringify({ query: 'another fact' }), signal()))
    expect(exhausted.budget).toEqual({ searchesRemaining: 0, pagesRemaining: 1 })
  })

  test('网页读取预算用完后移除 read_page，但保留仍有次数的 web_search', async () => {
    const session = new SearchSession(settings({ maxSearches: 2, maxPages: 1 }), fixtureFetch)
    await session.execute('web_search', JSON.stringify({ query: 'fixture fact' }), signal())
    session.trace.pages = 1

    const seen: any[] = []
    await expect(runWithFinalAnswer(session, seen)).resolves.toBe('fixture answer')
    expect(seen).toHaveLength(1)
    expect(toolNames(seen[0])).toEqual(['web_search'])
    expect(seen[0].messages[0].content).toContain('web_search')
    expect(seen[0].messages[0].content).not.toContain('read_page')
    expect(session.budget).toEqual({ searchesRemaining: 1, pagesRemaining: 0 })
  })
})

describe('SearchSession query recovery', () => {
  test('空结果消耗一次预算，同词复用结果而新关键词仍可搜索', async () => {
    const queries: string[] = []
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const query = new URL(String(input)).searchParams.get('q')!
      queries.push(query)
      return query === 'empty' ? Response.json({ results: [] }) : fixtureFetch(input, init)
    }) as typeof fetch
    const session = new SearchSession(settings(), fetcher)
    const search = (query: string) => session.execute('web_search', JSON.stringify({ query }), signal()).then(JSON.parse)

    const empty = await search('empty')
    expect(empty).toMatchObject({ sources: [], no_results: true, budget: { searchesRemaining: 1 } })
    expect(empty.error).toBeUndefined()
    expect(empty.instruction).toContain('换词')
    expect(session.trace.state).toBe('unavailable')
    expect(await search('empty')).toEqual(empty)
    expect((await search('rephrased')).sources[0].url).toBe(SOURCE_URL)
    expect(queries).toEqual(['empty', 'rephrased'])
    expect(session.searchBudgetUsed).toBe(2)
  })

  test('已有摘要经历空查询、HTTP 故障与预算耗尽后仍可使用', async () => {
    let calls = 0
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls++
      const query = new URL(String(input)).searchParams.get('q')
      if (query === 'empty') return Response.json({ results: [] })
      if (query === 'broken') return Response.json({ error: 'fixture failure' }, { status: 503 })
      return fixtureFetch(input, init)
    }) as typeof fetch
    const session = new SearchSession(settings({ maxSearches: 3 }), fetcher)
    const search = (query: string) => session.execute('web_search', JSON.stringify({ query }), signal()).then(JSON.parse)
    await search('good')
    const sources = structuredClone(session.trace.sources)

    expect((await search('empty')).no_results).toBe(true)
    expect(session.trace.state).toBe('complete')
    const failure = await search('broken')
    expect(failure.error).toBe('搜索服务 HTTP 503')
    expect(failure.instruction).toContain('换词')
    expect(failure.instruction).toContain('已有有效证据')
    expect(session.trace.state).toBe('complete')
    expect((await search('over-budget')).error).toBe('本题搜索次数已用完')
    expect(session.trace.sources).toEqual(sources)
    expect(session.trace.state).toBe('complete')
    expect(session.searchBudgetUsed).toBe(3)
    expect(calls).toBe(3)
  })

  test('连续真实请求故障消耗有限预算，同词可重试且不会锁死新关键词', async () => {
    let calls = 0
    const fetcher = (async () => { calls++; throw new Error('fixture transport failure') }) as typeof fetch
    const session = new SearchSession(settings({ maxSearches: 3 }), fetcher)
    for (const query of ['first', 'first', 'different', 'exhausted']) {
      const result = JSON.parse(await session.execute('web_search', JSON.stringify({ query }), signal()))
      expect(result.error).toBeTruthy()
    }
    expect(calls).toBe(3)
    expect(session.trace.searches).toBe(3)
    expect(session.searchBudgetUsed).toBe(3)
    expect(session.budget.searchesRemaining).toBe(0)
  })

  test('SearXNG 仅记录原始/可用统计与脱敏引擎错误分类', async () => {
    const secret = 'fixture-search-secret'
    const fetcher = (async () => Response.json({
      results: [
        { url: SOURCE_URL, content: 'Usable evidence' },
        { url: 'http://127.0.0.1/private', content: 'Private URL' },
        { url: 'https://source.example.org/bare', content: '' },
      ],
      unresponsive_engines: [
        ['engine-' + secret, 'timeout https://private.example.org/?token=' + secret],
        ['bing', 'CAPTCHA ' + secret],
        ['google', { debug: secret }],
      ],
      debug: secret,
    })) as typeof fetch
    const session = new SearchSession(settings({ apiKey: secret }), fetcher)
    const output = await session.execute('web_search', '{"query":"diagnostic fact"}', signal())

    expect(JSON.parse(output).sources).toHaveLength(1)
    expect(session.trace.messages).toContain('SearXNG：原始结果 3 条，可用 1 条；3 个引擎异常（超时 1、限流或验证 1、其他 1）')
    expect(JSON.stringify(session.trace)).not.toContain(secret)
    expect(output).not.toContain(secret)
  })

  test('SearXNG 异常响应及网络错误不回显凭据，下一次仍可恢复', async () => {
    const secret = 'fixture-private-token'
    let calls = 0
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (++calls === 1) return Response.json({ error: secret, unresponsive_engines: [['private-' + secret, secret]] })
      if (calls === 2) throw new Error('Authorization: Bearer ' + secret)
      return fixtureFetch(input, init)
    }) as typeof fetch
    const session = new SearchSession(settings({ maxSearches: 3, apiKey: secret }), fetcher)
    for (const query of ['provider-error', 'network-error', 'recovered']) {
      const output = await session.execute('web_search', JSON.stringify({ query }), signal())
      expect(output).not.toContain(secret)
    }
    expect(session.trace.sources[0].url).toBe(SOURCE_URL)
    expect(session.trace.state).toBe('complete')
    expect(JSON.stringify(session.trace)).not.toContain(secret)
  })
})

describe('SearXNG optional authentication', () => {
  test('Token 去除首尾空白，搜索入口带认证而 read_page 不带', async () => {
    const requests: { url: string; authorization: string | null }[] = []
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      requests.push({ url, authorization: new Headers(init?.headers).get('Authorization') })
      if (url === SOURCE_URL) return new Response('fixture attachment', { headers: { 'Content-Type': 'application/octet-stream' } })
      return fixtureFetch(input, init)
    }) as typeof fetch
    const session = new SearchSession(settings({ apiKey: '  fixture-search-token \t' }), fetcher)

    const search = JSON.parse(await session.execute('web_search', JSON.stringify({ query: 'authenticated fact' }), signal()))
    expect(search.sources[0].url).toBe(SOURCE_URL)
    await session.execute('read_page', JSON.stringify({ url: SOURCE_URL }), signal())

    expect(requests).toEqual([
      { url: `${SEARCH_URL}/search?q=authenticated+fact&format=json`, authorization: 'Bearer fixture-search-token' },
      { url: SOURCE_URL, authorization: null },
    ])
    expect(JSON.stringify(session.trace)).not.toContain('fixture-search-token')
  })

  test.each(['', ' \t\r\n '])('空 Token %j 兼容无鉴权实例', async apiKey => {
    const authorization: (string | null)[] = []
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      authorization.push(new Headers(init?.headers).get('Authorization'))
      return fixtureFetch(input, init)
    }) as typeof fetch
    const session = new SearchSession(settings({ apiKey }), fetcher)

    const result = JSON.parse(await session.execute('web_search', JSON.stringify({ query: 'public fact' }), signal()))

    expect(result.sources[0].url).toBe(SOURCE_URL)
    expect(authorization).toEqual([null])
  })

  test('同源重定向保留 Token，跨源删除且返回原站也不恢复', async () => {
    const urls = [
      `${SEARCH_URL}/search?q=redirect+fact&format=json`,
      `${SEARCH_URL}/forwarded-search`,
      'https://redirect.example.org/search',
      `${SEARCH_URL}/returned-search`,
    ]
    const requests: { url: string; authorization: string | null }[] = []
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      requests.push({ url, authorization: new Headers(init?.headers).get('Authorization') })
      const index = urls.indexOf(url)
      if (index < 0) throw new Error(`unexpected fixture URL: ${url}`)
      if (index < urls.length - 1) return new Response(null, { status: 302, headers: { Location: urls[index + 1] } })
      return fixtureFetch(urls[0], init)
    }) as typeof fetch
    const session = new SearchSession(settings({ apiKey: 'fixture-search-token' }), fetcher)

    const result = JSON.parse(await session.execute('web_search', JSON.stringify({ query: 'redirect fact' }), signal()))

    expect(result.sources[0].url).toBe(SOURCE_URL)
    expect(requests).toEqual(urls.map((url, index) => ({ url, authorization: index < 2 ? 'Bearer fixture-search-token' : null })))
  })
})
