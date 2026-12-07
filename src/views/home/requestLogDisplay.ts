import { answerObjects, isUncertainAnswer, validateAnswer, type AnswerContext } from '../../utils/answerDecision'
import type { SearchSettings } from '../../services/app/settings'
import { isTextToolEnvelope } from '../../services/model/textSearchCall'
import { LOCAL_QUESTION_BANK_MISS_MESSAGE, MODEL_REQUEST_CANCELLED_MESSAGE } from '../../services/questionServer/errors'
import type { SearchTrace } from '../../services/search'
import type { RequestLog } from './types'

export const isModelResponseErrorText = (text?: string | null) =>
  !!text && /^(?:错误|裁决失败)[:：]/.test(text.trim())

export const getModelReviewReason = (text?: string | null): string => {
  if (!text) return ''
  const objects = answerObjects(text)
  if (objects.length === 1) {
    const result = objects[0]
    if (result.needs_review === true || (typeof result.answer === 'string' && isUncertainAnswer(result.answer))) {
      return typeof result.reason === 'string' && result.reason.trim() ? result.reason.trim() : '模型尚未确定答案，请人工核查'
    }
  }
  return isUncertainAnswer(text) ? '模型尚未确定答案，请人工核查' : ''
}

type ModelOutputBadge = { kind: 'loading' | 'failed' | 'review' | 'unanswered' | 'done'; label: string; detail?: string }

const readAnswerContext = (requestBody?: string): AnswerContext => {
  try {
    const data = JSON.parse(requestBody || '{}')
    return {
      title: typeof data?.title === 'string' ? data.title : '',
      options: typeof data?.options === 'string' ? data.options : '',
      type: typeof data?.type === 'string' ? data.type : '',
    }
  } catch { return { title: '' } }
}

const isSameQuestionOutput = (text: string) => {
  try {
    const data = JSON.parse(text)
    if (data?.same === false) return Object.keys(data).length === 1
    return data?.same === true && Number.isFinite(data.matched_id) && Object.keys(data).length === 2
  } catch { return false }
}

export const getModelOutputBadge = (
  response: string | undefined,
  isLoading: boolean | undefined,
  log: Pick<RequestLog, 'path' | 'requestBody' | 'urlQuestion'>,
): ModelOutputBadge => {
  if (isLoading) return { kind: 'loading', label: '响应中' }
  const text = response?.trim() || ''
  if (isModelResponseErrorText(text)) return { kind: 'failed', label: '✗ 失败' }
  if (text === MODEL_REQUEST_CANCELLED_MESSAGE) return { kind: 'unanswered', label: '已取消' }
  if (!text) return { kind: 'unanswered', label: '未返回答案' }
  const unfenced = text.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n```$/)?.[1] ?? text
  if (isTextToolEnvelope(unfenced)) {
    return { kind: 'unanswered', label: '未返回答案', detail: '模型输出的是工具调用文本' }
  }
  const reviewReason = getModelReviewReason(text)
  if (reviewReason) return { kind: 'review', label: '? 本模型不确定', detail: reviewReason }
  if (log.path === '/query' && !log.urlQuestion && !isSameQuestionOutput(unfenced)) {
    const validated = validateAnswer(text, readAnswerContext(log.requestBody))
    if (validated.needs_review) return { kind: 'unanswered', label: '未返回有效答案', detail: validated.reason }
  }
  return { kind: 'done', label: '✓ 完成' }
}

type LoggedAnswer = { answer?: unknown; is_ai?: unknown; needs_review?: unknown; reason?: unknown; search_evidence?: SearchTrace }
type LoggedResponse = { code?: unknown; message?: unknown; data?: LoggedAnswer | LoggedAnswer[]; search_evidence?: SearchTrace; _search?: SearchTrace }
type RequestResult = { kind: 'returned' | 'review' | 'miss' | 'unrecorded'; label: string; detail: string }

const parseLoggedResponse = (body?: string): LoggedResponse | undefined => {
  if (!body) return undefined
  try { return JSON.parse(body) } catch { return undefined }
}

const firstAnswer = (data?: LoggedResponse['data']) => Array.isArray(data) ? data[0] : data
const reviewPrefix = /^答案待复核(?:[:：]\s*|$)/

export const getRequestResult = ({ status, responseBody }: Pick<RequestLog, 'status' | 'responseBody'>): RequestResult | undefined => {
  if (!status) return undefined
  const response = parseLoggedResponse(responseBody)
  const message = typeof response?.message === 'string' ? response.message.trim() : ''
  if (status === 422 || (response?.code === 0 && reviewPrefix.test(message))) {
    const detail = reviewPrefix.test(message) ? message.replace(reviewPrefix, '')
      : getModelReviewReason(message) || message || getModelReviewReason(responseBody)
    return { kind: 'review', label: '待人工复核', detail: detail || '未返回可提交的答案。' }
  }
  if (message === LOCAL_QUESTION_BANK_MISS_MESSAGE || responseBody === LOCAL_QUESTION_BANK_MISS_MESSAGE ||
      (response?.code === 0 && message === 'No matching records found')) {
    return { kind: 'miss', label: '题库未命中', detail: message === 'No matching records found' ? '' : '未选择答题模型。' }
  }
  if (status < 200 || status >= 300) return undefined
  const data = firstAnswer(response?.data)
  const answer = typeof data?.answer === 'string' ? data.answer.trim() : ''
  if (response?.code === 1 && (data?.needs_review === true || isUncertainAnswer(answer))) {
    const detail = typeof data?.reason === 'string' ? data.reason.trim() : ''
    return { kind: 'review', label: '待人工复核', detail: detail || '未返回确定的答案。' }
  }
  if (response?.code === 1 && answer) {
    return { kind: 'returned', label: data?.is_ai === false ? '题库命中' : '已返回答案', detail: answer }
  }
  return { kind: 'unrecorded', label: '未记录最终答案', detail: '' }
}

export const getRequestSearchTrace = (body?: string): SearchTrace | undefined => {
  const response = parseLoggedResponse(body)
  const message = typeof response?.message === 'string' ? parseLoggedResponse(response.message) : undefined
  const trace = firstAnswer(response?.data)?.search_evidence ?? response?.search_evidence ?? response?._search ?? message?._search
  if (trace && Number.isFinite(trace.searches) && Number.isFinite(trace.pages) &&
      Array.isArray(trace.sources) && Array.isArray(trace.messages)) {
    return {
      ...trace,
      sources: trace.sources.filter(source => typeof source?.url === 'string' && /^https?:\/\//i.test(source.url) &&
        typeof source.title === 'string' && typeof source.snippet === 'string'),
      messages: trace.messages.filter(message => typeof message === 'string'),
    }
  }
  return undefined
}

export const canEnableNativeBingRecovery = (
  status: RequestLog['status'],
  trace: SearchTrace | undefined,
  settings: Pick<SearchSettings, 'mode' | 'provider'>,
) => status === 422 && trace?.recovery === 'native-bing' && settings.provider === 'native' && settings.mode !== 'off'

export const isArbitrationOutput = (model: { modelId: string; modelName: string }) =>
  model.modelId.startsWith('summary:') || /^(?:总结|裁决)[:：]/.test(model.modelName)

export const formatTime = (timestamp: number) => {
  const date = new Date(timestamp)
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}

export const getStatusClass = (status?: number) => {
  if (status == null) return 'unknown'
  if (status >= 200 && status < 300) return 'success'
  if (status >= 300 && status < 400) return 'redirect'
  if (status >= 400 && status < 500) return 'client-error'
  if (status >= 500) return 'server-error'
  return 'unknown'
}

export const getTitleFromRequestBody = (requestBody?: string) => {
  if (!requestBody) return 'Unknown'
  try {
    const parsed = JSON.parse(requestBody)
    return parsed.title || 'Unknown'
  } catch {
    return 'Unknown'
  }
}

export const truncateTitle = (title: string) => {
  if (title.length <= 50) return title
  return `${title.substring(0, 47)}...`
}

export const formatJSON = (jsonString: string) => {
  try {
    return JSON.stringify(JSON.parse(jsonString), null, 2)
  } catch {
    return jsonString
  }
}
