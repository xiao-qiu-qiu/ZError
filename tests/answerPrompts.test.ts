import { describe, expect, test } from 'bun:test'
import { buildSearchInstructions } from '../src/services/search'
import { buildMultimodalContent } from '../src/services/questionServer/visionImage'
import { buildAnswerChatMessages } from '../src/utils/answer/answerFewShot'
import { ANSWER_EVIDENCE_RULES, ANSWER_REVIEW_JSON, buildAnswerJudgePrompt } from '../src/utils/answer/answerPrompt'
import { buildUrlQuestionPromptParts, resolveUrlAnswer } from '../src/utils/answer/urlQuestion'
import { validateAnswer } from '../src/utils/answerDecision'

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1kAAAAASUVORK5CYII='

describe('答题和裁决提示词', () => {
  test('普通答题核对首次与完整命题，保持输出格式且不引导调用工具', () => {
    const query = '【题目类型：判断题】\n【题目】\n甲是首次完成此项实验的人。'
    const messages = buildAnswerChatMessages(query)
    expect(messages.at(-1)).toEqual({ role: 'user', content: query })
    const system = messages[0].content
    expect(system).toContain('证明“发生过”不等于证明“首次”')
    expect(system).toContain('工具调用文本、链接、标题')
    expect(system).toContain(ANSWER_REVIEW_JSON)
    expect(system).not.toMatch(/web_search|read_page/)
  })

  test('图片答题共用证据规则，保留有把握时的 ANSWER 格式与需复核时的 JSON', () => {
    const options = new Map([['1', '甲'], ['2', '乙']])
    const { answerRule } = buildUrlQuestionPromptParts('single', 'A. 甲\nB. 乙', options, '单选题')
    expect(answerRule).toContain(ANSWER_EVIDENCE_RULES)
    expect(answerRule).toContain('ANSWER: 2')
    expect(answerRule).toContain(ANSWER_REVIEW_JSON)
    expect(resolveUrlAnswer('ANSWER: 2', options, 'single')).toBe('乙')
    expect(resolveUrlAnswer(ANSWER_REVIEW_JSON, options, 'single')).toBe('')
    expect(validateAnswer(ANSWER_REVIEW_JSON, { title: '看图选择' }).needs_review).toBe(true)
  })

  test('上传图片随裁决一起传递，候选的一致和格式通过不是证据', async () => {
    const context = {
      title: '哪位人物最早完成图中实验 https://example.test/chart.png？',
      suggestion_title: '哪位人物最早完成图中实验 [图片1]？',
      options: 'A. https://example.test/portrait.png\nB. 乙',
      suggestion_options: 'A. [图片2]\nB. 乙', type: 'single', images: [png, png],
    }
    const query = `【题目】\n${context.title}\n【选项】\n${context.options}`
    const candidates = ['{"answer":"乙"}', '{"answer":"乙"}', ANSWER_REVIEW_JSON]
      .map(answer => ({ answer, validation: validateAnswer(answer, context) }))
    const parts = await buildMultimodalContent(buildAnswerJudgePrompt(query, candidates), context)
    const text = parts.filter(part => part.type === 'text').map(part => part.text).join('')
    expect(text).toContain(context.suggestion_title)
    expect(text).toContain(context.suggestion_options)
    expect(text).not.toContain('https://')
    expect(text).toContain(JSON.stringify(candidates))
    expect(text).toContain('都不构成新证据')
    expect(text).toContain(ANSWER_REVIEW_JSON)
    expect(parts.filter(part => part.type === 'image_url').map(part => part.image_url.url)).toEqual([png, png])
  })
})

describe('联网提示只列出实际可用工具', () => {
  const budget = { searchesRemaining: 2, pagesRemaining: 1 }

  test('函数工具按本轮可用性独立提示检索和读取', () => {
    const searchOnly = buildSearchInstructions(['web_search'], budget)
    expect(searchOnly).toContain('web_search')
    expect(searchOnly).toContain('搜索 2 次')
    expect(searchOnly).not.toMatch(/read_page|读取 1 页/)
    const readOnly = buildSearchInstructions(['read_page'], budget)
    expect(readOnly).toContain('read_page')
    expect(readOnly).toContain('读取 1 页')
    expect(readOnly).not.toMatch(/web_search|搜索 2 次/)
  })

  test('原生搜索提示真实名称，要求用实际内容核验', () => {
    const native = buildSearchInstructions(['web_search'], budget, true)
    expect(native).toContain('原生工具 web_search')
    expect(native).not.toContain('read_page')
    expect(native).toContain('搜索请求或工具调用不等于搜索结果')
    expect(native).toContain('只使用实际返回且能支持题意的摘要或正文')
  })

  test('按需模式允许有把握时直接作答，必搜和补证轮不提示跳过查证', () => {
    expect(buildSearchInstructions(['web_search'], budget, true, true)).toContain('直接作答，不必为每个选项搜索')
    expect(buildSearchInstructions(['web_search'], budget, true)).not.toContain('不必为每个选项搜索')
  })

  test('无工具时以现有材料为准，剩余预算并不意味着可以检索', () => {
    const disabled = buildSearchInstructions([], budget)
    expect(disabled).toContain('本轮没有可用的联网工具')
    expect(disabled).toContain('已提供的材料和可靠知识')
    expect(disabled).not.toMatch(/web_search|read_page|搜索 2 次|读取 1 页/)
  })
})
