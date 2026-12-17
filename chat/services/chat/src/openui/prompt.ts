import { generateSystemPrompt } from '@openuidev/lang-core';
import { library } from './library';
import { promptOptions } from './prompt-options';

export const prompt = generateSystemPrompt({ library: library.toSpec(), promptOptions });
