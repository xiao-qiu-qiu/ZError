import { describe, expect, test } from 'bun:test'

import { agreedAnswer, isUncertainAnswer, resolveArbitration, serializeAnswer, validateAnswer } from '../src/utils/answerDecision'

const multipleChoiceContext = {
  title: '下列哪些属于示例选项？',
  type: '多选题',
  options: 'A. 第一项\nB. 第二项\nC. 第三项'
}

describe('answer decision validation', () => {
  test('不确定标记只匹配完整短语', () => {
    for (const marker of ['不确定', '无法确定', '无法判断', '证据不足', '待复核', ' UNKNOWN ', 'uncertain.']) {
      expect(isUncertainAnswer(marker)).toBe(true)
    }
    for (const answer of ['不确定性原理', '研究不确定性', 'unknown variable', 'A', '正确', '']) {
      expect(isUncertainAnswer(answer)).toBe(false)
    }
  })

  test('完整不确定答案进入人工核查，不参与答案一致性', () => {
    const context = { title: '判断题', type: 'judgement', options: '对\n错' }
    const unsure = JSON.stringify({ answer: '无法确定', needs_review: false, reason: '题干缺少时间范围' })
    expect(validateAnswer(unsure, context)).toEqual({
      answer: '', key: '', needs_review: true, reason: '题干缺少时间范围',
    })
    expect(agreedAnswer([unsure, unsure], context)).toBeNull()
    expect(agreedAnswer([JSON.stringify({ answer: '正确' }), unsure], context)).toBeNull()
    expect(validateAnswer('不确定', context).needs_review).toBe(true)
    expect(validateAnswer(JSON.stringify({ answer: 'unknown' }), { title: '问题', type: '简答题' }).needs_review).toBe(true)
    expect(validateAnswer(JSON.stringify({ answer: '不确定性原理' }), { title: '原理名称', type: '简答题' }).needs_review).toBe(false)
  })

  test('裁决明确要求复核时保留原因并输出可见的不确定标记', () => {
    const reason = '题干没有全面二字，现有资料不足以消除歧义'
    const decision = resolveArbitration([
      JSON.stringify({ answer: '不确定', needs_review: true, reason }),
    ], { title: '判断题', type: 'judgement' })
    expect(JSON.parse(serializeAnswer(decision))).toEqual({ answer: '不确定', needs_review: true, reason })
  })

  test('部分裁决不确定或裁决异常时保留具体原因', () => {
    const decision = resolveArbitration([
      JSON.stringify({ answer: '正确' }),
      JSON.stringify({ answer: '', needs_review: true, reason: '资料互相矛盾' }),
    ], { title: '判断题', type: 'judgement' }, ['裁决失败: 搜索服务超时'])
    expect(decision.needs_review).toBe(true)
    expect(decision.reason).toContain('资料互相矛盾')
    expect(decision.reason).toContain('裁决失败: 搜索服务超时')
    expect(resolveArbitration([], { title: '题目' }, ['裁决失败: 工具未启用']).reason).toBe('裁决失败: 工具未启用')
    expect(resolveArbitration([
      JSON.stringify({ answer: '对' }), JSON.stringify({ answer: '正确' }),
    ], { title: '判断题', type: 'judgement' }).answer).toBe('正确')
  })

  test('同一道多选题的选项顺序不同仍能达成一致', () => {
    const decision = agreedAnswer(
      [
        JSON.stringify({ answer: 'B###A' }),
        JSON.stringify({ answer: 'A###B' })
      ],
      multipleChoiceContext
    )

    expect(decision).toEqual({
      answer: '第一项###第二项',
      key: '第一项###第二项',
      needs_review: false
    })
  })

  test('单选题出现多个答案时要求复核', () => {
    const decision = validateAnswer(
      JSON.stringify({ answer: 'A###B' }),
      { ...multipleChoiceContext, type: '单选题' }
    )

    expect(decision.needs_review).toBe(true)
    expect(decision.reason).toContain('单选题')
  })

  test('答案包含题目中不存在的选项时要求复核', () => {
    const decision = validateAnswer(
      JSON.stringify({ answer: 'D' }),
      multipleChoiceContext
    )

    expect(decision.needs_review).toBe(true)
    expect(decision.reason).toContain('未对应')
  })

  test('字符串内容中的大括号不会被误判为额外 JSON', () => {
    const answer = '结果包含 {大括号}，但仍是一条完整答案'
    const decision = validateAnswer(
      JSON.stringify({ answer }),
      { title: '说明题', type: '简答题' }
    )

    expect(decision).toEqual({
      answer,
      key: answer,
      needs_review: false
    })
  })

  test('多个 answer 对象时要求复核', () => {
    const decision = validateAnswer(
      '{"answer":"第一项"}\n{"answer":"第二项"}',
      { title: '说明题', type: '简答题' }
    )

    expect(decision.needs_review).toBe(true)
    expect(decision.reason).toContain('唯一')
  })

  test('模型显式标记 needs_review 时保留复核原因', () => {
    const decision = validateAnswer(
      JSON.stringify({ answer: '', needs_review: true, reason: '资料不足' }),
      { title: '说明题', type: '简答题' }
    )

    expect(decision).toEqual({
      answer: '',
      key: '',
      needs_review: true,
      reason: '资料不足'
    })
  })

  test('填空题中的 C 字母保持原样，不按选择题选项转换', () => {
    const decision = validateAnswer(
      JSON.stringify({ answer: 'C' }),
      { title: '请填写字母：____', type: '填空题' }
    )

    expect(decision).toEqual({ answer: 'C', key: 'C', needs_review: false })
  })

  test('支持同一行的带标签选项', () => {
    const decision = validateAnswer(
      JSON.stringify({ answer: 'C' }),
      { title: '选择正确答案', type: '单选题', options: 'A. 第一项 B. 第二项 C. 第三项' }
    )

    expect(decision).toEqual({ answer: '第三项', key: '第三项', needs_review: false })
  })

  test('支持没有标签的换行选项', () => {
    const decision = validateAnswer(
      JSON.stringify({ answer: 'B' }),
      { title: '选择正确答案', type: '单选题', options: '第一项\n第二项\n第三项' }
    )

    expect(decision).toEqual({ answer: '第二项', key: '第二项', needs_review: false })
  })

  test('填空答案数量与题目空位数量不一致时要求复核', () => {
    const decision = validateAnswer(
      JSON.stringify({ answer: '甲' }),
      { title: '第一空____，第二空____', type: '填空题' }
    )

    expect(decision.needs_review).toBe(true)
    expect(decision.reason).toContain('数量')
  })
})
