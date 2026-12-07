import { expect, test } from 'bun:test';
import * as XLSX from 'xlsx';
import type { AIResponse } from '../src/services/app/database';
import { generateExportData } from '../src/utils/question/exporter';
import { parseQuestionSpreadsheet } from '../src/utils/question/questionSpreadsheet';

const questions: AIResponse[] = [
    {
        id: 1,
        folder_id: 0,
        create_time: '2026-10-20T00:00:00Z',
        question: '阅读 "A,B"，\n选出正确答案',
        options: 'A. 第一项,有逗号\nB. "第二项"',
        answer: 'B',
        question_type: 'single',
        importance: 3,
        mastery: 1,
        difficulty: 2,
    },
    {
        id: 2,
        folder_id: 0,
        create_time: '',
        question: '这是一道判断题',
        answer: 'false',
        question_type: 'judgement',
    },
    {
        id: 3,
        folder_id: 0,
        create_time: '',
        question: '填写编号',
        answer: '00123',
        question_type: 'completion',
    },
    {
        id: 4,
        folder_id: 0,
        create_time: '',
        question: '填写两个空',
        answer: '第一空 "甲,乙"\n第二空',
        question_type: 'completion',
    },
];

for (const format of ['csv', 'xlsx'] as const) {
    test(`${format} 导出再导入保留逗号、引号、换行和原始答案`, async () => {
        const exported = await generateExportData(questions, format);
        const imported = parseQuestionSpreadsheet(exported, format);
        expect(imported).toEqual(questions.map(question => ({
            question: question.question,
            options: question.options ?? null,
            answer: question.answer!,
            question_type: question.question_type,
            importance: question.importance ?? 0,
            mastery: question.mastery ?? 0,
            difficulty: question.difficulty ?? 0,
        })));
        if (format === 'csv') expect(Array.from(exported.slice(0, 3))).toEqual([0xEF, 0xBB, 0xBF]);
    });
}

test('XLSX 布尔 false 和数值 0 答案按文本保留', () => {
    const sheet = XLSX.utils.aoa_to_sheet([
        ['ID', '题目', '选项', '答案', '类型'],
        [1, '判断题', null, false, 'judgement'],
        [2, '填空题', 'A', 0, 'completion'],
    ]);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, '题目列表');
    const content = new Uint8Array(XLSX.write(workbook, { bookType: 'xlsx', type: 'array' }));
    expect(parseQuestionSpreadsheet(content, 'xlsx').map(question => ({ answer: question.answer, options: question.options })))
        .toEqual([{ answer: 'false', options: null }, { answer: '0', options: 'A' }]);
});
