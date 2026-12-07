import { describe, expect, test } from 'bun:test'
import { mergeRequestLogSnapshot, type RequestLogSnapshotEntry } from '../src/services/questionServer/requestLogSnapshot'
import type { RequestLog } from '../src/services/questionServer/types'

const snapshotEntry = (overrides: Partial<RequestLogSnapshotEntry> = {}): RequestLogSnapshotEntry => ({
  id: 'request-id',
  timestamp: '2026-12-07T12:00:00Z',
  method: 'POST',
  path: '/query',
  status: null,
  response_time: null,
  request_body: '{"title":"题目"}',
  response_body: null,
  headers: { 'content-type': 'application/json' },
  ip: '192.0.2.1',
  user_agent: 'Test client',
  stage: 'started',
  ...overrides,
})

describe('request log snapshot recovery', () => {
  test('restores complete request and response details under the original ID', () => {
    const logs: RequestLog[] = []
    const entry = snapshotEntry({ stage: 'completed', status: 422, response_time: 0, response_body: '{"code":0}' })

    mergeRequestLogSnapshot(logs, [entry, snapshotEntry({ id: 'unrelated', path: '/api/status' })])

    expect(logs).toEqual([{
      id: entry.id,
      timestamp: Date.parse(entry.timestamp),
      method: entry.method,
      path: entry.path,
      stage: 'completed',
      status: 422,
      responseTime: 0,
      requestBody: entry.request_body,
      responseBody: entry.response_body,
      headers: entry.headers,
      ip: entry.ip,
      userAgent: entry.user_agent,
    }])
  })

  test('keeps live model details and completion when an empty or stale snapshot arrives', () => {
    const entry = snapshotEntry()
    const selected: RequestLog = {
      id: entry.id, timestamp: Date.parse(entry.timestamp), method: 'POST', path: '/query',
      ip: '192.0.2.1', userAgent: 'Test client', stage: 'started', modelResponse: '模型原始输出',
      reasoningContent: '思考过程', isModelCalling: true,
    }
    const logs = [selected]
    mergeRequestLogSnapshot(logs, [snapshotEntry({ stage: 'completed', status: 200, response_body: '{"code":1}' })])
    mergeRequestLogSnapshot(logs, [entry])
    mergeRequestLogSnapshot(logs, [])

    expect(logs).toHaveLength(1)
    expect(logs[0]).toBe(selected)
    expect(selected).toMatchObject({
      stage: 'completed', status: 200, responseBody: '{"code":1}', isModelCalling: false,
      modelResponse: '模型原始输出', reasoningContent: '思考过程',
    })
  })

  test('joins older split-stage logs and orders requests by their start time', () => {
    const started = snapshotEntry({ id: 'older' })
    const completed = snapshotEntry({
      id: started.id, timestamp: '2026-12-07T12:02:00Z', stage: 'completed', status: 200,
      response_body: '{"code":1}', request_body: null, headers: null, ip: null, user_agent: null,
    })
    const newer = snapshotEntry({ id: 'newer', timestamp: '2026-12-07T12:01:00Z' })
    const logs: RequestLog[] = []

    mergeRequestLogSnapshot(logs, [completed, newer, started])

    expect(logs.map(log => log.id)).toEqual(['newer', 'older'])
    expect(logs[1]).toMatchObject({
      stage: 'completed', status: 200, timestamp: Date.parse(started.timestamp),
      requestBody: started.request_body, headers: started.headers, ip: started.ip,
      userAgent: started.user_agent, responseBody: completed.response_body,
    })
  })
})
