import type { LlmReasoningEffortInfo } from '../../../../packages/runtime/llm.mjs';

const defaultPriority = ['medium', 'high', 'low', 'off', 'xhigh', 'max'];

export function selectableEfforts(efforts: readonly LlmReasoningEffortInfo[] = []) {
  return efforts.filter(effort => effort.id !== 'default');
}

export function defaultEffort(efforts: readonly LlmReasoningEffortInfo[]) {
  for (const id of defaultPriority) {
    const match = efforts.find(effort => effort.id === id);
    if (match) return match.id;
  }
  return undefined;
}
