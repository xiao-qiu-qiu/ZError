import { resolveArbitration, type AnswerContext, type AnswerDecision } from '../../utils/answerDecision'
import type { SearchSession } from '../search'

type JudgeResult = { response: string } | { error: string }
type ArbitrationSearchState = Pick<SearchSession, 'hasShareableEvidence' | 'nativeSearchFailures'>

export async function runAnswerArbitration<Judge extends { id: string }>(
  judges: readonly Judge[],
  context: AnswerContext,
  search: ArbitrationSearchState | undefined,
  callJudge: (judge: Judge) => Promise<JudgeResult | null>,
): Promise<AnswerDecision | null> {
  const responses: string[] = []
  const errors = [...(search?.nativeSearchFailures.values() ?? [])]
  for (const judge of judges) {
    if (search?.nativeSearchFailures.has(judge.id) && !search.hasShareableEvidence) continue
    const result = await callJudge(judge)
    if (!result) return null
    if ('error' in result) errors.push(result.error)
    else responses.push(result.response)
  }
  return resolveArbitration(responses, context, errors)
}
