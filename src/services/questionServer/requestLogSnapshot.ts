import type { RequestLog } from './types'

export interface RequestLogSnapshotEntry {
  id: string
  timestamp: string
  method: string
  path: string
  status: number | null
  response_time: number | null
  request_body: string | null
  response_body: string | null
  headers: Record<string, string> | null
  ip: string | null
  user_agent: string | null
  stage: 'started' | 'completed'
}

export const mergeRequestLogSnapshot = (logs: RequestLog[], snapshot: RequestLogSnapshotEntry[]) => {
  const byId = new Map(logs.map(log => [log.id, log]))
  let merged = false

  for (const entry of snapshot) {
    if (!entry.id || entry.path !== '/query' || (entry.method !== 'GET' && entry.method !== 'POST')) continue
    const timestamp = Date.parse(entry.timestamp)
    if (!Number.isFinite(timestamp)) continue
    merged = true

    const current = byId.get(entry.id)
    if (!current) {
      const added: RequestLog = {
        id: entry.id,
        timestamp,
        method: entry.method,
        path: entry.path,
        stage: entry.stage,
        status: entry.status ?? undefined,
        responseTime: entry.response_time ?? undefined,
        requestBody: entry.request_body ?? undefined,
        responseBody: entry.response_body ?? undefined,
        headers: entry.headers ?? undefined,
        ip: entry.ip || '127.0.0.1',
        userAgent: entry.user_agent || 'Unknown',
      }
      logs.push(added)
      byId.set(entry.id, added)
      continue
    }

    const provisional = !current.method
    current.timestamp = provisional ? timestamp : Math.min(current.timestamp, timestamp)
    current.method = entry.method
    if (entry.request_body && (provisional || !current.requestBody)) current.requestBody = entry.request_body
    if (entry.headers && !Object.keys(current.headers || {}).length) current.headers = entry.headers
    if (entry.ip && (!current.ip || current.ip === '127.0.0.1')) current.ip = entry.ip
    if (entry.user_agent && (!current.userAgent || current.userAgent === 'Unknown')) current.userAgent = entry.user_agent
    if (entry.stage === 'completed') {
      current.stage = 'completed'
      current.status = entry.status ?? current.status
      current.responseTime = entry.response_time ?? current.responseTime
      current.responseBody = entry.response_body || current.responseBody
      current.isModelCalling = false
    }
  }

  if (merged) logs.sort((left, right) => right.timestamp - left.timestamp)
}
