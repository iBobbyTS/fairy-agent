import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { HttpError, type RequestBody } from './http.mjs';

const options = {
  tone: ['Default', 'Professional', 'Friendly', 'Candid', 'Quirky', 'Efficient', 'Cynical'],
  warmth: ['More', 'Default', 'Less'],
  enthusiasm: ['More', 'Default', 'Less'],
  emoji: ['More', 'Default', 'Less'],
  visualization: ['Default', 'Simple'],
  headers: ['More', 'Default', 'Less'],
} as const;

type Preference = keyof typeof options;
export type Personalization = { [Key in Preference]: (typeof options)[Key][number] } & { customInstructions: string };

const defaults: Personalization = {
  tone: 'Default', warmth: 'Default', enthusiasm: 'Default', emoji: 'Default',
  visualization: 'Default', headers: 'Default', customInstructions: '',
};

function validated(input: RequestBody): Partial<Personalization> {
  for (const [key, value] of Object.entries(input)) {
    if (key === 'customInstructions') {
      if (typeof value !== 'string' || value.length > 4000) {
        throw new HttpError(400, 'Custom instructions must be text of up to 4,000 characters.');
      }
      continue;
    }
    if (!Object.hasOwn(options, key) || !(options[key as Preference] as readonly unknown[]).includes(value)) {
      throw new HttpError(400, 'Choose a valid personalization option.');
    }
  }
  return input as Partial<Personalization>;
}

export function loadPersonalization(path: string) {
  let value = defaults;
  try {
    value = { ...defaults, ...validated(JSON.parse(readFileSync(path, 'utf8'))) };
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
  }
  return {
    get: () => value,
    update(input: RequestBody) {
      const next = { ...value, ...validated(input) };
      const temporary = path + '.new';
      writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
      renameSync(temporary, path);
      value = next;
      return value;
    },
  };
}

// Short verbatim excerpts from public captures. See README for the mapping.
const tones: Record<Personalization['tone'], string> = {
  Default: '',
  Professional: 'Your tone is measured, reflective, and intelligent',
  Friendly: 'warm, curious, witty, and energetic',
  Candid: 'plainspoken and direct',
  Quirky: 'playful and imaginative',
  Efficient: 'Be concise, but not at the expense of readability and user understanding.',
  Cynical: 'snark, wit and comic observations',
};

const characteristics: Record<'warmth' | 'enthusiasm' | 'emoji' | 'headers',
  Record<Personalization['warmth'], string>> = {
  warmth: {
    More: 'Maintain friendly tone with subtle humor and warmth.',
    Default: '',
    Less: 'your responses should be polite but perfunctory.',
  },
  enthusiasm: {
    More: 'Engage warmly, enthusiastically, and honestly with the user while avoiding any ungrounded or sycophantic flattery.',
    Default: '',
    Less: 'Avoid slang, filler, or performative enthusiasm.',
  },
  emoji: {
    More: 'You must use several emojis in your response.',
    Default: '',
    Less: 'DO NOT use emojis or emoticons.',
  },
  headers: {
    More: 'The response MUST utilize Markdown formatting for enhanced clarity and structure (e.g., headings, bold text, bullet points).',
    Default: '',
    Less: 'Keep markdown lists and bullet points to an absolute minimum',
  },
};

export function personalizationPrompt(values: Personalization) {
  const excerpts = [
    tones[values.tone],
    characteristics.enthusiasm[values.enthusiasm],
    characteristics.warmth[values.warmth],
    characteristics.emoji[values.emoji],
    characteristics.headers[values.headers],
  ].filter(Boolean);
  const instructions = values.customInstructions.trim();
  return [
    excerpts.length ? '## Personalization\n\n' + excerpts.join('\n') : '',
    instructions ? '## Custom Instructions\n\n' + instructions : '',
  ].filter(Boolean).join('\n\n');
}
