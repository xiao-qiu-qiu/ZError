import { describe, expect, test } from 'bun:test'
import { runModel } from '../src/services/modelRuntime'
import { runAnswerArbitration } from '../src/services/questionServer/answerArbitration'
import { SearchSession } from '../src/services/search'
import { serializeAnswer, validateAnswer } from '../src/utils/answerDecision'

const fixtureFetch = (async () => { throw new Error('unexpected network request') }) as typeof fetch
const createSession = () => new SearchSession({
  mode: 'auto', provider: 'native', apiKey: '', baseUrl: '', maxSearches: 2, maxPages: 1,
  timeoutSeconds: 60, requestTimeoutSeconds: 10, cacheTtlMinutes: 0,
}, fixtureFetch)
const original = { id: 'original-model', model: 'deepseek' }
const independent = { id: 'independent-model', model: 'other' }
const context = { title: 'Which result is supported by the source?' }
const answer = '{"answer":"42"}'
const textCall = `<｜｜DSML｜｜ calls>
<｜｜DSML｜｜ invoke name=“search”>
<｜｜DSML｜｜ parameter name=“query” string=“true”>fixture evidence</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>`

const runNative = (
  search: SearchSession,
  config: typeof original,
  process: Parameters<typeof runModel>[0]['process'],
) => runModel({
  input: { messages: [{ role: 'user', content: context.title }] },
  config, process, search, nativeSearch: true, fetcher: fixtureFetch, signal: new AbortController().signal,
})

describe('native evidence arbitration', () => {
  test('已知能力失败且只有链接时，同一模型不额外裁决并保留原始原因', async () => {
    const session = createSession()
    const callKinds: string[] = []
    const base = await runNative(session, original, async () => {
      callKinds.push('base')
      return { content: textCall }
    })
    session.annotations([{ type: 'url_citation', url: 'https://example.org/record', title: 'Title only' }])
    const baseReview = validateAnswer(base, context)
    expect(baseReview.needs_review).toBe(true)

    const decision = await runAnswerArbitration([original], context, session, async () => {
      callKinds.push('judge')
      return { error: 'HTTP 524' }
    })

    expect(callKinds).toEqual(['base', 'base'])
    expect(decision).toEqual(baseReview)
    expect(JSON.parse(serializeAnswer(decision!))).toMatchObject({ needs_review: true, reason: baseReview.reason })
  })

  test('不同模型仍能裁决，且裁决网络错误和原始失因都保留', async () => {
    const session = createSession()
    const base = await runNative(session, original, async () => ({ content: textCall }))
    const calls: string[] = []
    const judgeError = '裁决失败: other: HTTP 524'
    const decision = await runAnswerArbitration([original, independent], context, session, async judge => {
      calls.push(judge.id)
      return { error: judgeError }
    })

    expect(calls).toEqual([independent.id])
    expect(decision?.needs_review).toBe(true)
    expect(decision?.reason).toBe(`${validateAnswer(base, context).reason}；${judgeError}`)
  })

  test('其他裁决模型取得真实摘要后，原模型可读取并参与裁决', async () => {
    const session = createSession()
    await runNative(session, original, async () => ({ content: textCall }))
    const calls: string[] = []
    const decision = await runAnswerArbitration([independent, original], context, session, async judge => {
      calls.push(judge.id)
      return { response: await runNative(session, judge, async input => {
        if (judge.id === original.id) {
          expect(JSON.stringify(input.messages)).toContain('The recorded count is 42')
          return { content: answer }
        }
        expect(input.tool_choice).toBe('required')
        return { content: answer, search_items: [{
          type: 'web_search_call', id: 'new-evidence', status: 'completed',
          action: { type: 'search', sources: [{ url: 'https://example.org/record', snippet: 'The recorded count is 42' }] },
        }] }
      }) }
    })

    expect(calls).toEqual([independent.id, original.id])
    expect(decision).toEqual({ answer: '42', key: '42', needs_review: false })
  })

  test('另一题只有普通复核文本时不会按措辞或旧失败跳过同一模型', async () => {
    const first = createSession()
    const oldReview = await runNative(first, original, async () => ({ content: textCall }))
    const second = createSession()
    const base = await runNative(second, original, async () => ({ content: oldReview }))
    expect(validateAnswer(base, context).needs_review).toBe(true)

    const decision = await runAnswerArbitration([original], context, second, async judge => ({
      response: await runNative(second, judge, async () => ({ content: answer })),
    }))
    expect(decision).toEqual({ answer: '42', key: '42', needs_review: false })
  })
})
