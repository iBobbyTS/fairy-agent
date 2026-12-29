import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Tokenizer } from 'tokenizers';

// Chat's standalone image pins the same tokenizer that Memory ships in the monorepo.
const packaged = new URL('../../runtime/tokenizer/tokenizer.json', import.meta.url);
const shared = new URL('../../../../../memory/services/memory/tokenizer/tokenizer.json', import.meta.url);
let tokenizer: Tokenizer | undefined;

export function countTokens(text: string): number {
  tokenizer ??= Tokenizer.fromFile(fileURLToPath(existsSync(packaged) ? packaged : shared));
  return tokenizer.encode(text, { addSpecialTokens: false }).length;
}
