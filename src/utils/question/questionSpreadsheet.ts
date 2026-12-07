import * as XLSX from 'xlsx';
import { parseDifficulty, parseImportance, parseMastery } from './questionMetrics';

export interface ImportedQuestion {
    question: string;
    options: string | null;
    answer: string;
    question_type: string;
    importance?: number;
    mastery?: number;
    difficulty?: number;
}

// CSV cells must stay as text: automatic inference would turn answers such as
// "00123" into numbers before they reach the question bank.
export const parseQuestionSpreadsheet = (
    content: Uint8Array,
    format: 'csv' | 'xlsx',
): ImportedQuestion[] => {
    const workbook = format === 'csv'
        ? XLSX.read(new TextDecoder().decode(content), { type: 'string', raw: true, FS: ',' })
        : XLSX.read(content, { type: 'array' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    if (!sheet) return [];

    const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
        header: 1,
        defval: null,
        blankrows: false,
        raw: true,
    });
    const header = (rows[0] || []).map(value => String(value ?? '').replace(/^\uFEFF/, ''));
    const cell = (row: unknown[], name: string, legacyIndex?: number): unknown => {
        const index = header.indexOf(name);
        const fallbackIndex = format === 'csv' ? legacyIndex ?? -1 : -1;
        return row[index >= 0 ? index : fallbackIndex];
    };
    const text = (value: unknown) => String(value ?? '');

    return rows.slice(1).map(row => ({
        question: text(cell(row, '题目', 1)),
        options: text(cell(row, '选项', 2)) || null,
        answer: text(cell(row, '答案', 3)),
        question_type: text(cell(row, '类型', 4)),
        importance: parseImportance(cell(row, '重要性')),
        mastery: parseMastery(cell(row, '掌握程度')),
        difficulty: parseDifficulty(cell(row, '难度')),
    }));
};
