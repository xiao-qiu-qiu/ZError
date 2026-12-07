import { describe, expect, test } from 'bun:test'
import { couldBeTextSearchCall, isTextToolEnvelope, parseTextToolEnvelope, textSearchQuery } from '../src/services/model/textSearchCall'

const toolSearch = (body: string) => `<tool_search>${body}</tool_search>`
const toolCall = (body: string) => `<tool_call>\n${body}\n</tool_call>`
const toolUses = (body: string) => `<tool_uses>\n${body}\n</tool_uses>`
const parameter = (name: string, string: boolean, value: string) =>
  `<｜｜DSML｜｜ parameter name=“${name}” string=“${string}”>${value}</｜｜DSML｜｜ parameter>`
const dsml = (body: string, name = 'web_search') =>
  `<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name=“${name}”>\n${body}\n</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>`

const xmlSearch = toolSearch('\n\n<query>“宣传宪法、引导人们尊崇宪法的生动实践”</query>\n\n')
const smartJsonCall = toolCall('{“name”:“web_search”,“arguments”:{“query”:“"随着资本主义意识形态在世界的扩张" "价值观念" 无政府主义 功利主义 集体主义 个人极端主义”,“count”:5}}')
const dsmlArgs = parameter('arguments', false, '{“query”: “"随着资本主义意识形态在世界的扩张" "价值观念"”, “count”: 5}')
const dsmlName = parameter('name', true, 'web_search')
const xmlQuery = '“依法设定权力、规范权力、制约权力、监督权力” “把公权力关进制度的笼子”'
const xmlParameters = `<tool_use>\n<tool_name>web_search</tool_name>\n<parameters>\n<query>${xmlQuery}</query>`
const malformedUses = toolUses(`${xmlParameters}\n</tool_use>\n</tool_use>`)
const validUses = toolUses(`${xmlParameters}\n</parameters>\n</tool_use>`)

describe('正文中的搜索调用', () => {
  test('读取观测到的独立工具信封，拒绝缺失 parameters 闭合和重复 tool_use 闭合', () => {
    expect(textSearchQuery(xmlSearch)).toBe('“宣传宪法、引导人们尊崇宪法的生动实践”')
    expect(textSearchQuery(smartJsonCall)).toBe('"随着资本主义意识形态在世界的扩张" "价值观念" 无政府主义 功利主义 集体主义 个人极端主义')
    expect(textSearchQuery(dsml(`${dsmlArgs}\n${dsmlName}`))).toBe('"随着资本主义意识形态在世界的扩张" "价值观念"')
    expect(textSearchQuery(validUses)).toBe(xmlQuery)
    expect(isTextToolEnvelope(malformedUses)).toBe(true)
    expect(textSearchQuery(malformedUses)).toBeUndefined()
  })

  test('读取标准 JSON、保留检索词中的中文引号，并忽略已校验的 count', () => {
    expect(textSearchQuery(toolCall('{"arguments":{"count":5,"query":"  查证“原文”  "},"name":"search"}'))).toBe('查证“原文”')
    expect(textSearchQuery(toolCall('{"name":"web_search","arguments":{"query":"a {b} \\"c\\""}}'))).toBe('a {b} "c"')
    expect(textSearchQuery(toolCall('{“name”:“search”,“arguments”:{“query”:“查证 \\"原文\\"”}}'))).toBe('查证 "原文"')
    expect(textSearchQuery(toolUses(`${xmlParameters}\n<count>5</count></parameters></tool_use>`))).toBe(xmlQuery)
  })

  test('兼容单、双横杠的 DSML 原始 query 参数和可选的匹配 name', () => {
    const direct = dsml(parameter('query', true, ' 中文检索词 '), 'search')
    for (const bar of ['｜', '｜｜', '|', '||']) {
      const markup = direct.replaceAll('｜｜', bar).replaceAll(`${bar} `, bar).replaceAll(/[“”]/gu, '"')
      expect(textSearchQuery(markup)).toBe('中文检索词')
    }
    expect(textSearchQuery(dsml(dsmlArgs))).toBe('"随着资本主义意识形态在世界的扩张" "价值观念"')
    expect(textSearchQuery(dsml(`${dsmlName}\n${dsmlArgs}`))).toBe('"随着资本主义意识形态在世界的扩张" "价值观念"')
  })

  test('流式候选在标签截断时继续等待，只有打开明确的工具标签才可判为信封', () => {
    for (const markup of [xmlSearch, smartJsonCall, dsml(dsmlArgs), validUses]) {
      const openEnd = markup.indexOf('>') + 1
      for (let length = 0; length <= markup.length; length++) {
        const fragment = `  ${markup.slice(0, length)}`
        expect(couldBeTextSearchCall(fragment)).toBe(true)
        expect(isTextToolEnvelope(fragment)).toBe(length >= openEnd)
      }
      expect(textSearchQuery(markup.slice(0, -1))).toBeUndefined()
    }
    expect(couldBeTextSearchCall('<tool_use')).toBe(true)
    expect(couldBeTextSearchCall('<tool_use>')).toBe(false)
    expect(couldBeTextSearchCall('<｜｜DSML｜｜ invoke')).toBe(false)
    expect(couldBeTextSearchCall('<tool_searchbox')).toBe(false)
  })

  test('普通 JSON、一般 XML、混合正文和多个独立工具块均不作搜索解释', () => {
    for (const text of [
      JSON.stringify({ answer: xmlSearch }),
      '{"name":"web_search","arguments":{"query":"原文"}}',
      '<tool_search description="not an envelope"><query>原文</query></tool_search>',
      '<explanation><query>原文</query></explanation>',
      `工具使用示例：${xmlSearch}`,
      `${xmlSearch}\n{"answer":"A"}`,
      `${xmlSearch}\n${xmlSearch}`,
      `${smartJsonCall}\n${xmlSearch}`,
      `\`\`\`xml\n${xmlSearch}\n\`\`\``,
    ]) {
      expect(isTextToolEnvelope(text)).toBe(false)
      expect(textSearchQuery(text)).toBeUndefined()
    }
  })

  test('一次区分可恢复搜索、仅可复核的信封与普通正文', () => {
    expect(parseTextToolEnvelope(toolSearch('<query>文献来源</query>'))).toEqual({ query: '文献来源' })
    expect(parseTextToolEnvelope(malformedUses)).toEqual({})
    expect(parseTextToolEnvelope(toolCall('{"name":"search","arguments":{"query":"' + 'a'.repeat(20_000) + '"}}'))).toEqual({})
    expect(parseTextToolEnvelope('<tool_search><query>文献')).toEqual({})
    expect(parseTextToolEnvelope('{"answer":"正式答案"}')).toBeUndefined()
  })

  test('不从畸形、复合、非搜索和嵌套歧义的信封提取检索词', () => {
    for (const markup of [
      toolSearch('<query> </query>'),
      toolSearch('<query>原文</query><query>另一条</query>'),
      toolSearch('<query><em>原文</em></query>'),
      toolSearch(xmlSearch),
      toolCall('{"name":"read_page","arguments":{"query":"原文"}}'),
      toolCall('{"name":"web_search","arguments":{"query":"原文", "url":"https://example.org/"}}'),
      toolCall('{"name":"web_search","arguments":{"query":"原文", "count":0}}'),
      toolCall('{"name":"web_search","arguments":{"query":"原文", "count":"5"}}'),
      toolCall('{"name":"web_search","arguments":{"query":["原文"]}}'),
      toolCall('{"name":"web_search","arguments":"{\\"query\\":\\"原文\\"}"}'),
      toolCall('{"name":"web_search","arguments":{"query":"原文"},"answer":"A"}'),
      toolCall('{"name":"web_search","arguments":{"query":"原文"},}'),
      toolCall('{"name":"read_page","name":"web_search","arguments":{"query":"原文"}}'),
      toolCall('{"name":"web_search","arguments":{"query":"原文","\\u0071uery":"重复"}}'),
      toolCall('{"name":"web_search","arguments":{"query":"<tool_call>嵌套</tool_call>"}}'),
      toolCall('{"answer":"</tool_call>"}'),
      toolCall('{"name":"web_search","arguments":{"query":"原文"}} {"name":"web_search","arguments":{"query":"另一条"}}'),
      dsml(dsmlArgs, 'read_page'),
      dsml(`${dsmlArgs}\n${parameter('name', true, 'search')}`),
      dsml(`${dsmlArgs}\n${parameter('name', true, ' ')}`),
      dsml(`${dsmlName}\n${dsmlArgs}\n${dsmlName}`),
      dsml(`${dsmlArgs}\n${parameter('query', true, '原文')}`),
      dsml(parameter('arguments', true, '{"query":"原文"}')),
      toolUses(`${xmlParameters}\n</parameters></tool_use>${xmlParameters}\n</parameters></tool_use>`),
      validUses.replace('web_search', 'read_page'),
      malformedUses,
    ]) {
      expect(isTextToolEnvelope(markup)).toBe(true)
      expect(textSearchQuery(markup)).toBeUndefined()
    }
  })
})
