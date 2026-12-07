type EnvelopeFormat = {
  prefix: string
  suffix?: string
  boundary: RegExp
  jsonBoundary?: RegExp
  readQuery: (body: string) => string | undefined
}

const maxRecoverableLength = 16_384
const searchName = '(?:search|web_search)'
const quoted = (pattern: string) => `(?:"${pattern}"|“${pattern}”)`
const jsonString = String.raw`"(?:[^"\\\u0000-\u001f]|\\.)*"|\u201c(?:[^\u201c\u201d\\\u0000-\u001f]|\\.)*\u201d`
const jsonStrings = new RegExp(String.raw`(${jsonString})([ \t\r\n]*:)?`, 'gu')

function cleanQuery(value: unknown): string | undefined {
  return typeof value === 'string' && !/[<>]/u.test(value) ? value.trim() || undefined : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readJsonQuery(body: string, named: boolean): string | undefined {
  let keyCount = 0
  const json = body.replace(jsonStrings, (_match, token: string, colon: string | undefined) => {
    if (colon) keyCount++
    const value = token.startsWith('“') ? `"${token.slice(1, -1).replace(/\\.|"/gu, unit => unit === '"' ? '\\"' : unit)}"` : token
    return value + (colon ?? '')
  })
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return undefined
  }
  if (named && (!isRecord(value) || Object.keys(value).length !== 2
    || (value.name !== 'search' && value.name !== 'web_search'))) return undefined

  const args = named && isRecord(value) ? value.arguments : value
  if (!isRecord(args)) return undefined
  const keys = Object.keys(args)
  if (keys.length + (named ? 2 : 0) !== keyCount || keys.some(key => key !== 'query' && key !== 'count')) return undefined
  const { query, count } = args
  if (keys.includes('count') && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1)) return undefined
  return cleanQuery(query)
}

function xmlFormat(tag: string, readQuery: EnvelopeFormat['readQuery'], jsonBody = false): EnvelopeFormat {
  const boundary = new RegExp(`</?${tag}>`, 'gu')
  const jsonBoundary = jsonBody ? new RegExp(`${jsonString}|${boundary.source}`, 'gu') : undefined
  return { prefix: `<${tag}>`, boundary, jsonBoundary, readQuery }
}

const toolUses = new RegExp(`^<tool_use>\\s*<tool_name>\\s*${searchName}\\s*</tool_name>\\s*`
  + '<parameters>\\s*<query>([^<>]+)</query>\\s*(?:<count>([1-9][0-9]*)</count>\\s*)?</parameters>\\s*</tool_use>$', 'u')

const formats: EnvelopeFormat[] = [
  xmlFormat('tool_search', body => cleanQuery(/^<query>([^<>]+)<\/query>$/u.exec(body)?.[1])),
  xmlFormat('tool_call', body => readJsonQuery(body, true), true),
  xmlFormat('tool_uses', body => {
    const match = toolUses.exec(body)
    return match && (!match[2] || Number.isSafeInteger(Number(match[2]))) ? cleanQuery(match[1]) : undefined
  }),
  ...['｜', '｜｜', '|', '||'].map(bar => {
    const marker = `${bar}DSML${bar}`
    const tag = marker.replace(/\|/g, '\\|') + '[ \\t]*'
    const invoke = new RegExp(`^<${tag}invoke\\s+name=(${quoted(searchName)})\\s*>([\\s\\S]*?)</${tag}invoke>$`, 'u')
    const parameter = (key: string, string: boolean) => `<${tag}parameter\\s+name=${quoted(key)}\\s+string=${quoted(String(string))}\\s*>([^<>]+)</${tag}parameter>`
    const queryOnly = new RegExp(`^${parameter('query', true)}$`, 'u')
    const argsWithName = new RegExp(`^(?:${parameter('name', true)}\\s*)?${parameter('arguments', false)}(?:\\s*${parameter('name', true)})?$`, 'u')
    return {
      prefix: `<${marker}`,
      suffix: 'calls>',
      boundary: new RegExp(`</?${tag}calls>`, 'gu'),
      readQuery(body: string) {
        const invocation = invoke.exec(body)
        if (!invocation) return undefined
        const [, name, parameters] = invocation
        const direct = queryOnly.exec(parameters.trim())
        if (direct) return cleanQuery(direct[1])
        const wrapped = argsWithName.exec(parameters.trim())
        if (!wrapped) return undefined
        const [, leadingName, args, trailingName] = wrapped
        const declaredName = leadingName ?? trailingName
        if ((leadingName && trailingName) || (declaredName !== undefined && declaredName.trim() !== name.slice(1, -1))) return undefined
        return readJsonQuery(args, false)
      },
    }
  }),
]

function afterPrefix(text: string, { prefix, suffix }: EnvelopeFormat): string {
  const rest = text.slice(prefix.length)
  return suffix ? rest.replace(/^[ \t]*/u, '') : rest
}

export function couldBeTextSearchCall(text: string): boolean {
  const start = text.trimStart()
  return formats.some(format => {
    const { prefix, suffix } = format
    if (prefix.startsWith(start)) return true
    if (!start.startsWith(prefix)) return false
    const rest = afterPrefix(start, format)
    return !suffix || suffix.startsWith(rest) || rest.startsWith(suffix)
  })
}

function toolEnvelope(text: string): { format: EnvelopeFormat; body?: string } | undefined {
  const start = text.trimStart()
  for (const format of formats) {
    if (!start.startsWith(format.prefix)) continue
    const rest = afterPrefix(start, format)
    if (format.suffix && !rest.startsWith(format.suffix)) continue
    const inner = rest.slice(format.suffix?.length ?? 0)
    const boundary = format.jsonBoundary && inner.length <= maxRecoverableLength && inner.trimStart().startsWith('{')
      ? format.jsonBoundary
      : format.boundary
    let depth = 1
    for (const tag of inner.matchAll(boundary)) {
      if (!tag[0].startsWith('<')) continue
      depth += tag[0].startsWith('</') ? -1 : 1
      if (depth !== 0) continue
      if (inner.slice(tag.index + tag[0].length).trim()) return undefined
      return { format, body: tag.index <= maxRecoverableLength ? inner.slice(0, tag.index).trim() : undefined }
    }
    return { format }
  }
  return undefined
}

export function isTextToolEnvelope(text: string): boolean {
  return toolEnvelope(text) !== undefined
}

export function parseTextToolEnvelope(text: string): { query?: string } | undefined {
  const envelope = toolEnvelope(text)
  if (!envelope) return undefined
  const query = envelope.body ? envelope.format.readQuery(envelope.body) : undefined
  return query === undefined ? {} : { query }
}

export function textSearchQuery(text: string): string | undefined {
  return parseTextToolEnvelope(text)?.query
}
