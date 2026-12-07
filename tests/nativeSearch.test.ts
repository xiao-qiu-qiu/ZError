import { describe, expect, test } from 'bun:test'
import { runModel } from '../src/services/modelRuntime'
import { SearchSession, type SearchSource } from '../src/services/search'
import type { SearchSettings } from '../src/services/app/settings'

const baseSettings: SearchSettings = {
  mode: 'always',
  provider: 'native',
  apiKey: '',
  baseUrl: '',
  maxSearches: 2,
  maxPages: 3,
  timeoutSeconds: 120,
  requestTimeoutSeconds: 20,
  cacheTtlMinutes: 0,
}

const settings = (overrides: Partial<SearchSettings> = {}): SearchSettings => ({ ...baseSettings, ...overrides })
const signal = () => new AbortController().signal
const fixtureFetch = (async () => Response.json({})) as typeof fetch

const source = (url: string, title = '', snippet = ''): SearchSource => ({ url, title, snippet })

const nativeEvent = (id: string, sources: SearchSource[], status = 'completed') => ({
  id,
  type: 'web_search_call',
  status,
  action: { type: 'search', sources },
})

const runNative = (session: SearchSession, process: (input: any) => Promise<any>, config: any = { model: 'fixture' }) => runModel({
  input: { messages: [{ role: 'user', content: 'What is the fixture answer?' }] },
  config,
  signal: signal(),
  search: session,
  nativeSearch: true,
  fetcher: fixtureFetch,
  process,
})

describe('内置搜索调用被供应商写进正文', () => {
  const query = '首次将“参加中国共产党领导的政治协商”作为民主党派基本职能之一 文件'
  const markup = `<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name=“search”>\n<｜｜DSML｜｜ parameter name=“query” string=“true”>${query}</｜｜DSML｜｜ parameter>\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>`
  const answer = '{"answer":"已核对"}'

  test('自动模式在同一供应商重试，只统计真实事件', async () => {
    const session = new SearchSession(settings({ mode: 'auto' }), fixtureFetch)
    let turns = 0
    expect(await runNative(session, async input => {
      if (++turns === 1) return { content: markup }
      expect(turns).toBe(2)
      expect(input.tools).toEqual([{ type: 'web_search' }])
      expect(input.tool_choice).toBe('required')
      expect(input.messages.at(-1).content).toContain(query)
      expect(JSON.stringify(input.messages)).not.toContain('DSML')
      expect(session.searchBudgetUsed).toBe(0)
      return { content: answer, search_items: [nativeEvent('actual-search', [source('https://example.org/result')])] }
    })).toBe(answer)
    expect(session.trace.searches).toBe(1)
    expect(session.trace.state).toBe('complete')
  })

  for (const retry of [markup, answer]) test(`重试${retry === markup ? '仍为调用文本' : '有答案但没有来源'}时给出具体复核理由`, async () => {
    const session = new SearchSession(settings({ mode: 'auto' }), fixtureFetch)
    let turns = 0
    const result = await runNative(session, async () => ({ content: ++turns === 1 ? markup : retry }))
    expect(turns).toBe(2)
    expect(JSON.parse(result)).toMatchObject({ needs_review: true, reason: expect.stringContaining('内置搜索') })
    expect(session.trace.state).toBe('unavailable')
    expect(session.trace.searches).toBe(0)
  })

  test('返回了真实事件和来源但缺答案时，不把该模型记为不支持搜索', async () => {
    const session = new SearchSession(settings({ mode: 'auto' }), fixtureFetch)
    let turns = 0
    const result = await runNative(session, async () => ({ content: markup,
      search_items: ++turns === 1 ? [] : [nativeEvent('actual', [source('https://example.org/archive')])],
    }), { id: 'original' })
    expect(JSON.parse(result)).toMatchObject({ needs_review: true, reason: expect.stringContaining('最终答案') })
    expect(session.nativeSearchFailures.size).toBe(0)
    expect(session.trace.searches).toBe(1)
  })

  test('同供应商重试又返回损坏的信封，记录缺证原因但不执行其中的参数', async () => {
    const session = new SearchSession(settings({ mode: 'auto' }), fixtureFetch)
    let turns = 0
    const review = await runNative(session, async input => {
      if (++turns === 1) return { content: '<tool_search><query>博物馆协会</query></tool_search>' }
      expect(input.tool_choice).toBe('required')
      return { content: '<tool_call>{"name":"web_search","arguments":{"query":"其他内容"}}' }
    }, { id: 'original' })
    expect(JSON.parse(review).needs_review).toBe(true)
    expect(turns).toBe(2)
    expect(session.evidenceQuery).toBe('博物馆协会')
    expect(session.nativeSearchFailures.has('original')).toBe(true)
    expect(session.trace).toMatchObject({ recovery: 'native-bing', searches: 0, sources: [] })
  })

  test('畸形原生调用只用原题重试，随后没有真实来源仍拒绝把裸答案标为确定', async () => {
    const session = new SearchSession(settings({ mode: 'auto' }), fixtureFetch)
    let turns = 0
    const review = await runModel({
      input: { messages: [{ role: 'user', content: 'original topic' }] }, config: { id: 'same' },
      search: session, nativeSearch: true, signal: signal(), fetcher: fixtureFetch, searchQuery: 'original topic',
      process: async input => {
        if (++turns === 1) return { content: '<tool_uses><tool_use><query>not-for-replay</query></tool_uses>' }
        expect(JSON.stringify(input.messages)).not.toContain('not-for-replay')
        expect(input.tool_choice).toBe('required')
        return { content: answer }
      },
    })
    expect(JSON.parse(review).needs_review).toBe(true)
    expect(turns).toBe(2)
    expect(session.evidenceQuery).toBe('original topic')
    expect(session.nativeSearchFailures.has('same')).toBe(true)
    expect(session.trace.recovery).toBe('native-bing')
  })

  test('同题裁决继承查证要求，单凭模型改口不能将待复核升为正式答案', async () => {
    const session = new SearchSession(settings({ mode: 'auto' }), fixtureFetch)
    let turns = 0
    const first = await runNative(session, async () => ({ content: ++turns === 1 ? markup : answer }))
    expect(JSON.parse(first).needs_review).toBe(true)
    const judge = await runNative(session, async input => {
      expect(input.tool_choice).toBe('required')
      return { content: answer }
    })
    expect(JSON.parse(judge)).toMatchObject({ needs_review: true, reason: expect.stringContaining('来源') })
    expect(session.trace.searches).toBe(0)
    expect(await runNative(session, async () => ({ content: answer,
      search_items: [nativeEvent('judge-search', [source('https://example.org/record')])] }))).toBe(answer)
    const other = new SearchSession(settings({ mode: 'auto' }), fixtureFetch)
    expect(await runNative(other, async input => {
      expect(input.tool_choice).toBe('auto')
      return { content: answer }
    })).toBe(answer)
  })
})

describe('native search evidence', () => {
  test('merges duplicate URLs without degrading title or snippet', () => {
    const session = new SearchSession(settings(), fixtureFetch)
    const url = 'https://example.org/reference'

    session.addSources([source(url, url)])
    session.addSources([source(url, 'Referenced title', 'A useful evidence snippet')])
    expect(session.trace.sources).toEqual([{ url, title: 'Referenced title', snippet: 'A useful evidence snippet' }])

    session.addSources([source(url, url, '')])
    expect(session.trace.sources[0]).toEqual({ url, title: 'Referenced title', snippet: 'A useful evidence snippet' })
  })

  test('updates an existing URL even when the source list is already full', () => {
    const session = new SearchSession(settings(), fixtureFetch)
    const firstUrl = 'https://example.org/first'
    session.addSources([source(firstUrl, firstUrl)])
    session.addSources(Array.from({ length: 99 }, (_, index) => source(`https://example.org/source-${index + 1}`, `Source ${index + 1}`, 'summary')))
    expect(session.trace.sources).toHaveLength(100)

    session.addSources([source(firstUrl, 'Recovered title', 'Recovered summary')])
    expect(session.trace.sources).toHaveLength(100)
    expect(session.trace.sources[0]).toEqual({ url: firstUrl, title: 'Recovered title', snippet: 'Recovered summary' })
  })

  test('repeated native events preserve the richer source record', () => {
    const session = new SearchSession(settings(), fixtureFetch)
    const url = 'https://example.org/repeated'

    session.nativeEvent(nativeEvent('search-1', [source(url, 'Detailed title', 'Detailed snippet')]))
    session.nativeEvent(nativeEvent('search-1', [source(url, url, '')]))

    expect(session.trace.searches).toBe(1)
    expect(session.trace.sources).toEqual([{ url, title: 'Detailed title', snippet: 'Detailed snippet' }])
  })

  test('late citation titles survive replay of URL-only search events', () => {
    const session = new SearchSession(settings(), fixtureFetch)
    const url = 'https://example.org/citation'
    const event = nativeEvent('citation-search', [source(url)])
    session.nativeEvent(event)
    session.annotations([{ type: 'url_citation', url, title: 'Actual page title' }])
    session.nativeEvent(event)
    expect(session.trace.sources).toEqual([{ url, title: 'Actual page title', snippet: '', cited: true }])
  })

  test('accepts a current native search event whose source has only a URL', async () => {
    const session = new SearchSession(settings(), fixtureFetch)
    let calls = 0

    const answer = await runNative(session, async input => {
      calls++
      expect(input.tools).toEqual([{ type: 'web_search' }])
      expect(input.tool_choice).toBe('required')
      return { content: 'The fixture answer', search_items: [nativeEvent('current-search', [source('https://example.org/url-only')])] }
    })

    expect(answer).toBe('The fixture answer')
    expect(calls).toBe(1)
    expect(session.trace.sources).toEqual([{ url: 'https://example.org/url-only', title: 'https://example.org/url-only', snippet: '' }])
    expect(session.trace.messages.at(-1)).toMatch(/供应商侧内置搜索/)
  })

  test('budget exhaustion allows explicit uncertainty but not an unverified answer', async () => {
    const session = new SearchSession(settings({ maxSearches: 1 }), fixtureFetch)
    session.nativeEvent(nativeEvent('previous-search', [source('https://example.org/bare')]))
    let calls = 0

    await expect(runNative(session, async () => {
      calls++
      return { content: 'should not be returned' }
    })).rejects.toThrow(/真实搜索来源/)
    expect(calls).toBe(1)
    const review = '{"answer":"不确定","needs_review":true,"reason":"只有来源链接，缺少正文"}'
    expect(await runNative(session, async input => {
      expect(input.tools).toEqual([])
      return { content: review }
    })).toBe(review)
  })

  test('a later model must search for itself when budget remains but only URLs were shared', async () => {
    const session = new SearchSession(settings(), fixtureFetch)
    session.nativeEvent(nativeEvent('first-model', [source('https://example.org/previous')]))
    await runNative(session, async input => {
      expect(input.tool_choice).toBe('required')
      expect(JSON.stringify(input.messages)).not.toContain('https://example.org/previous')
      return { content: 'Verified independently', search_items: [nativeEvent('second-model', [source('https://example.org/current')])] }
    })
    expect(session.trace.searches).toBe(2)
  })

  test('shares only non-empty snippets with the next model and labels provider search separately', async () => {
    const session = new SearchSession(settings({ maxSearches: 3 }), fixtureFetch)
    const bareUrl = 'https://example.org/bare'
    const citedUrl = 'https://example.org/cited'
    session.nativeEvent(nativeEvent('bare-search', [source(bareUrl)]))
    session.nativeEvent(nativeEvent('cited-search', [source(citedUrl, 'Cited title', 'Cited evidence')]))
    let calls = 0

    const answer = await runNative(session, async input => {
      calls++
      const shared = input.messages.find((message: any) => message.role === 'user' && String(message.content).includes('前序模型'))
      expect(shared).toBeDefined()
      expect(String(shared.content)).toContain(citedUrl)
      expect(String(shared.content)).toContain('Cited evidence')
      expect(String(shared.content)).not.toContain(bareUrl)
      expect(input.tool_choice).toBe('auto')
      return { content: 'Shared answer' }
    })

    expect(answer).toBe('Shared answer')
    expect(calls).toBe(1)
    const completion = session.trace.messages.at(-1) || ''
    expect(completion).toMatch(/摘要/)
    expect(completion).not.toMatch(/供应商侧内置搜索/)
  })
})
