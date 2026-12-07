import { describe, expect, test } from 'bun:test'
import type { SearchTrace } from '../src/services/search'
import type { RequestLog } from '../src/services/questionServer/types'
import {
  canEnableNativeBingRecovery,
  getModelOutputBadge,
  getModelReviewReason,
  getRequestResult,
  getRequestSearchTrace,
  isArbitrationOutput,
} from '../src/views/home/requestLogDisplay'

const uncertainOutput = JSON.stringify({ answer: '不确定', needs_review: true, reason: '模型所见资料不足' })
const trace: SearchTrace = {
  state: 'unavailable', searches: 2, pages: 0, sources: [], messages: ['供应商未回传来源'],
}

describe('request result display', () => {
  test('keeps the returned answer separate from an uncertain model output', () => {
    const log: RequestLog = {
      id: 'result-with-uncertain-model', timestamp: 0, path: '/query', method: 'POST', ip: '', userAgent: '',
      status: 200, modelResponse: uncertainOutput,
      responseBody: JSON.stringify({ code: 1, data: { answer: '错误', is_ai: true } }),
    }
    expect(getRequestResult(log)).toEqual({ kind: 'returned', label: '已返回答案', detail: '错误' })
    expect(getModelReviewReason(log.modelResponse)).toBe('模型所见资料不足')
  })

  test('labels a confirmed question bank match, not every HTTP 200', () => {
    const responseBody = JSON.stringify({ code: 1, data: [{ answer: '题库答案', is_ai: false }] })
    expect(getRequestResult({ status: 200, responseBody })?.label).toBe('题库命中')
    expect(getRequestResult({ status: 200, responseBody: JSON.stringify({ code: 1, message: uncertainOutput }) })?.kind).toBe('unrecorded')
    expect(getRequestResult({ status: 200, responseBody: undefined })?.kind).toBe('unrecorded')
  })

  test('shows review from the completed response, including a legacy HTTP 200', () => {
    const responseBody = JSON.stringify({ code: 0, data: null, message: '答案待复核：裁决结果仍有分歧' })
    for (const status of [422, 200]) {
      expect(getRequestResult({ status, responseBody })).toEqual({ kind: 'review', label: '待人工复核', detail: '裁决结果仍有分歧' })
    }
    expect(getRequestResult({ status: 422, responseBody: JSON.stringify({ code: 0, message: uncertainOutput }) })?.detail).toBe('模型所见资料不足')
    expect(getRequestResult({ status: 422 })?.kind).toBe('review')
  })

  test('distinguishes a bank miss from a generic HTTP error', () => {
    const responseBody = JSON.stringify({ code: 0, data: null, message: 'No matching records found' })
    expect(getRequestResult({ status: 404, responseBody })?.kind).toBe('miss')
    expect(getRequestResult({ status: 404, responseBody: 'Not found' })).toBeUndefined()
  })

  test('identifies individual arbitration attempts without calling them final results', () => {
    expect(isArbitrationOutput({ modelId: 'summary:model', modelName: '裁决: 模型' })).toBe(true)
    expect(isArbitrationOutput({ modelId: 'historical', modelName: '总结：模型' })).toBe(true)
    expect(isArbitrationOutput({ modelId: 'model', modelName: '普通模型' })).toBe(false)
  })
})

describe('model output badges', () => {
  const historicalLog = { path: '/query' }
  const newLog = {
    path: '/query',
    requestBody: JSON.stringify({ title: '请选择正确选项', type: 'single', options: 'A. 正确\nB. 错误' }),
  }

  test('does not mark text returned in a tool envelope as an answer', () => {
    const toolResponses = [
      '<tool_search>\n<query>查找证据</query>\n</tool_search>',
      '<tool_call>{"name":"web_search","arguments":{"query":"查找证据","answer":"A"}}</tool_call>',
      '<tool_uses><tool_use><tool_name>web_search</tool_name><query>查找证据</query></tool_use></tool_uses>',
      '<｜DSML｜calls><｜DSML｜invoke name="web_search"></｜DSML｜invoke></｜DSML｜calls>',
      '```xml\n<tool_search>{"answer":"A"}</tool_search>\n```',
    ]
    for (const log of [historicalLog, newLog]) {
      for (const output of toolResponses) {
        expect(getModelOutputBadge(output, false, log)).toEqual({
          kind: 'unanswered', label: '未返回答案', detail: '模型输出的是工具调用文本',
        })
      }
    }
  })

  test('distinguishes in-flight, transport failure, uncertain and invalid answers', () => {
    expect(getModelOutputBadge('<tool_search>', true, newLog)).toEqual({ kind: 'loading', label: '响应中' })
    expect(getModelOutputBadge('裁决失败: 请求超时', false, newLog)?.kind).toBe('failed')
    expect(getModelOutputBadge(uncertainOutput, false, newLog)).toEqual({
      kind: 'review', label: '? 本模型不确定', detail: '模型所见资料不足',
    })
    expect(getModelOutputBadge('   ', false, historicalLog)).toEqual({ kind: 'unanswered', label: '未返回答案' })
    expect(getModelOutputBadge('我认为答案是 A。', false, historicalLog)).toEqual({
      kind: 'unanswered', label: '未返回有效答案', detail: '需要唯一、有效的答案 JSON',
    })
    expect(getModelOutputBadge('{"answer":"C"}', false, newLog)?.detail).toBe('答案未对应题目选项')
  })

  test('continues to recognize valid answers and separate same-question outputs', () => {
    expect(getModelOutputBadge('```json\n{"answer":"A"}\n```', false, newLog).kind).toBe('done')
    expect(getModelOutputBadge('{"answer":"<tool_search> 标签"}', false, historicalLog).kind).toBe('done')
    expect(getModelOutputBadge('{"same":false}', false, newLog).kind).toBe('done')
    expect(getModelOutputBadge('{"same":true,"matched_id":1}', false, newLog).kind).toBe('done')
    expect(getModelOutputBadge('{"same":true}', false, newLog).kind).toBe('unanswered')
  })
})

describe('search evidence restoration', () => {
  test('loads recorded zero-source traces from success and review responses', () => {
    expect(getRequestSearchTrace(JSON.stringify({ code: 1, data: { search_evidence: trace } }))).toEqual(trace)
    expect(getRequestSearchTrace(JSON.stringify({ code: 0, data: null, search_evidence: trace }))).toEqual(trace)
  })

  test('supports legacy data arrays and local completion without creating missing evidence', () => {
    const withSource: SearchTrace = {
      ...trace, state: 'complete', sources: [{ url: 'https://example.com/fact', title: '来源', snippet: '' }],
    }
    expect(getRequestSearchTrace(JSON.stringify({ data: [{ search_evidence: withSource }] }))).toEqual(withSource)
    expect(getRequestSearchTrace(JSON.stringify({ message: JSON.stringify({ _search: withSource }) }))).toEqual(withSource)
    expect(getRequestSearchTrace(JSON.stringify({ code: 0, message: '答案待复核' }))).toBeUndefined()
  })
})

describe('native search recovery action', () => {
  test('requires a completed review, an explicit trace marker, and active native-only settings', () => {
    const markedTrace = getRequestSearchTrace(JSON.stringify({ search_evidence: { ...trace, recovery: 'native-bing' } }))
    const nativeOnly = { provider: 'native', mode: 'auto' } as const
    expect(canEnableNativeBingRecovery(422, markedTrace, nativeOnly)).toBe(true)
    expect(canEnableNativeBingRecovery(200, markedTrace, nativeOnly)).toBe(false)
    expect(canEnableNativeBingRecovery(undefined, markedTrace, nativeOnly)).toBe(false)
    expect(canEnableNativeBingRecovery(422, trace, nativeOnly)).toBe(false)
    expect(canEnableNativeBingRecovery(422, undefined, nativeOnly)).toBe(false)
    expect(canEnableNativeBingRecovery(422, markedTrace, { ...nativeOnly, mode: 'off' })).toBe(false)
    expect(canEnableNativeBingRecovery(422, markedTrace, { ...nativeOnly, provider: 'native-bing' })).toBe(false)
    expect(canEnableNativeBingRecovery(422, markedTrace, { ...nativeOnly, provider: 'tavily' })).toBe(false)
  })
})
