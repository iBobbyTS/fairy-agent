import { randomUUID } from 'node:crypto';
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '../../../../packages/runtime/index.mjs';

interface Question {
  id: string;
  prompt: string;
  choices: string[];
  multiple: boolean;
  confirmation?: boolean;
}

export interface InteractionView {
  id: string;
  kind: 'question';
  questions: Question[];
}

type PendingInteraction = { view: InteractionView; finish: (value: AskUserQuestionAnswer) => void };

export type Interactions = Map<string, PendingInteraction>;

export function requestInteraction(
  interactions: Interactions,
  questions: Question[],
  signal: AbortSignal | undefined,
  notify: () => void,
  fallback: AskUserQuestionAnswer,
) {
  const id = randomUUID();
  return new Promise<AskUserQuestionAnswer>(resolve => {
    const finish = (value: AskUserQuestionAnswer) => {
      if (!interactions.delete(id)) return;
      signal?.removeEventListener('abort', cancel);
      notify();
      resolve(value);
    };
    const cancel = () => finish(fallback);
    interactions.set(id, { view: { id, kind: 'question', questions }, finish });
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    else notify();
  });
}

export function questionView(questions: readonly AskUserQuestionItem[]): Question[] | null {
  if (!questions.length || questions.length > 8) return null;
  return questions.map(question => ({
    id: question.id,
    prompt: question.question.slice(0, 1000),
    choices: (question.options ?? []).slice(0, 12).map(option => option.label),
    multiple: question.multiSelect === true,
  }));
}

export function questionAnswer(questions: readonly Question[], answers: unknown): AskUserQuestionAnswer | null {
  if (!Array.isArray(answers) || answers.length !== questions.length) return null;
  const result: AskUserQuestionAnswer['answers'] = [];
  for (const { id, choices, multiple } of questions) {
    const item: { selected?: unknown; custom?: unknown } | undefined = answers.find(answer => answer?.id === id);
    const { selected, custom } = item ?? {};
    if (!Array.isArray(selected) || new Set(selected).size !== selected.length ||
        selected.some(label => typeof label !== 'string' || !choices.includes(label)) ||
        (!multiple && selected.length + (custom ? 1 : 0) > 1) ||
        (custom !== undefined && (typeof custom !== 'string' || custom.length > 1000))) return null;
    result.push({ id, selected, ...(custom ? { custom } : {}) });
  }
  return { answers: result };
}
