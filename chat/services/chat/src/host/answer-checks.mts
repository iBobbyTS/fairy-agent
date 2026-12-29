// Local checks only. Keep untrusted source text, search terms and URLs out of the projection.
export type AnswerCheck = { kind: 'calculation' | 'range' | 'date'; actual: string; expected: string; line: number };
type Evidence = Map<string, string | null>;

const monthNames = 'January February March April May June July August September October November December'.split(' ');
const datePattern = /(?<!\d)(?:(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?|([A-Za-z]{3,9}) (\d{1,2}), (\d{4}))(?!\d)/g;

function oneDate(text: string): string | undefined {
  const matches = [...text.matchAll(datePattern)];
  if (matches.length !== 1) return;
  const [, year, month, day, word, d, y] = matches[0];
  const m = word ? monthNames.findIndex(n => n.toLowerCase() === word.toLowerCase()) + 1 : Number(month);
  const value = new Date(Date.UTC(Number(year || y), m - 1, Number(day || d)));
  if (!m || value.getUTCMonth() !== m - 1 || value.getUTCDate() !== Number(day || d)) return;
  return value.toISOString().slice(0, 10);
}

function recordDate(evidence: Evidence, url: unknown, body: string) {
  if (typeof url !== 'string' || url.length > 2048 || !/^https?:\/\//i.test(url) || evidence.size >= 128) return;
  // A publication date, query, link label or unrelated date is not evidence of effect.
  for (const match of body.slice(0, 64000).matchAll(/(?:^|[.。\n])\s*(?:effective date(?: of this rule)?(?: is|:)|生效日期[：:])\s*([^。\n.]{1,96})/gi)) {
    const date = oneDate(match[1]);
    if (date) evidence.set(url, evidence.has(url) && evidence.get(url) !== date ? null : date);
  }
}

export function collectAnswerEvidence(evidence: Evidence, tool: string, meta: unknown, content: () => string) {
  if (!meta || typeof meta !== 'object') return;
  const value = meta as Record<string, unknown>;
  if (tool === 'web_search' && Array.isArray(value.sources)) {
    for (const item of value.sources.slice(0, 64)) {
      if (typeof item?.snippet === 'string') recordDate(evidence, item.url, item.snippet);
    }
  } else if (tool === 'web_fetch' && typeof value.statusCode === 'number' && value.statusCode >= 200 && value.statusCode < 300) {
    recordDate(evidence, value.url, content());
  }
}

// Only complete, isolated decimal arithmetic. Ignore prose approximations, chains, code, quotes and units.
const equation = /^(?:[-*] +)?(-?\d{1,9}(?:\.\d{1,6})?) *([+−×÷*/-]) *(-?\d{1,9}(?:\.\d{1,6})?) *= *(-?\d{1,15}(?:\.\d{1,6})?)[。.]?$/;

function calculation(line: string, n: number): AnswerCheck | undefined {
  const m = equation.exec(line);
  if (m) {
    const a = Number(m[1]), b = Number(m[3]);
    const result = m[2] === '+' ? a + b : /[-−]/.test(m[2]) ? a - b : /[×*]/.test(m[2]) ? a * b : a / b;
    if (!Number.isFinite(result) || Math.abs(result) > 1e12) return;
    const places = m[4].split('.')[1]?.length ?? 0;
    if (Math.abs(result - Number(m[4])) > 0.5 * 10 ** -places + 1e-9) {
      return { kind: 'calculation', line: n, actual: m[4], expected: String(Number(result.toFixed(6))) };
    }
  }
  // Compare an explicit ratio, never an increase percentage or an ambiguous “increased by”.
  const ratio = /从 *(\d{1,9}(?:\.\d{1,8})?) *(?:涨到|升至|变为|增至) *约? *(\d{1,9}(?:\.\d{1,8})?) *[（(，,](?:[A-Za-z] *= *[0-9]+[KM]? *时)? *(?:相差|差|是原来的) *(\d{1,8}(?:\.\d{1,3})?) *倍/.exec(line);
  if (ratio && Number(ratio[1]) > 0) {
    const factor = Number(ratio[2]) / Number(ratio[1]);
    if (factor > 1 && factor < 1e9 && Math.abs(factor - Number(ratio[3])) > Math.max(1, factor * 0.05)) {
      return { kind: 'calculation', line: n, actual: ratio[3] + '×', expected: Number(factor.toFixed(3)) + '×' };
    }
  }
}

// Recompute the extrema only when the same statement explicitly pairs a per-use
// price, count and projected total. It is a comparison, not a billing estimate.
function unitRange(line: string, n: number): AnswerCheck | undefined {
  if (!line.includes('单次') || /折扣|折后|含税|套餐|附加|均价|补贴/.test(line)) return;
  const clean = line.replaceAll('**', '').replaceAll('\\$', '$');
  const m = /单次 *(US\$|\$|¥|￥) *(\d{1,6}) *[–~-] *\1?(\d{1,6})[，,] *[^\d。，,]{0,12}(\d{1,6}) *[–~-] *(\d{1,6}) *次[^\d。，,]{0,12}\1(\d{1,3}(?:,\d{3})*|\d{1,8}) *[–~-] *\1?(\d{1,3}(?:,\d{3})*|\d{1,8})(?![\d.,万千亿])/.exec(clean);
  if (!m || +m[2] > +m[3] || +m[4] > +m[5]) return;
  const low = +m[2] * +m[4], high = +m[3] * +m[5];
  const a = Number(m[6].replaceAll(',', '')), b = Number(m[7].replaceAll(',', ''));
  if (Math.abs(low - a) <= Math.max(1, low * .1) && Math.abs(high - b) <= Math.max(1, high * .1)) return;
  return { kind: 'range', line: n, actual: `${m[1]}${a}–${b}`, expected: `${m[1]}${low}–${high}` };
}

// Require the full subject, including any model or other qualifiers. A shared
// currency or category alone cannot identify the item being budgeted.
function rateEstimate(lines: string[]): AnswerCheck | undefined {
  let rate: { subject: string; currency: string; low: number; high: number } | undefined;
  for (const line of lines) {
    const m = /^(?:[-*] +)?([^。；|$¥￥]+?)(US\$|\$|¥|￥) *(\d{1,6}(?:\.\d{1,4})?) *[–~～-] *(\d{1,6}(?:\.\d{1,4})?) *\/ *(?:小时|h)[。.]?$/i.exec(line);
    if (!m || !/(?:GPU|算力|租用|时薪|工时费|小时费率)/i.test(m[1])) continue;
    const label = m[1].trim().replace(/[：:]$/, '').trimEnd();
    const subject = label.replace(/(?:单价|小时费率|费率)$/, '').trimEnd().replace(/租用$/, '').trimEnd();
    if (rate || !subject || !(+m[3] > 0 && +m[4] >= +m[3])) return;
    rate = { subject: subject.toLowerCase(), currency: m[2], low: +m[3], high: +m[4] };
  }
  if (!rate) return;
  for (const [i, line] of lines.entries()) {
    const row = /^\|([^|]+)\|([^|]+)\|?$/.exec(line);
    if (!row || row[1].trim().toLowerCase() !== rate.subject || /套餐|赠|折扣|抵扣|分档|免费|折算|最多|不同|仅需/.test(line)) continue;
    const m = /^\s*(US\$|\$|¥|￥) *(\d{1,7}) *[–~～-] *(\d{1,7}) *[（(] *(\d{1,7}) *[–~～-] *(\d{1,7}) *(?:小时|h)[）)]\s*$/i.exec(row[2]);
    if (!m || m[1] !== rate.currency || !(+m[5] >= +m[4] && +m[4] > 0)) continue;
    const low = rate.low * +m[4], high = rate.high * +m[5];
    if (Math.abs(+m[2] - low) > Math.max(1, low * .05) || Math.abs(+m[3] - high) > Math.max(1, high * .05)) {
      return { kind: 'range', line: i + 1, actual: `${m[1]}${m[2]}–${m[3]}`, expected: `${m[1]}${+low.toFixed(2)}–${+high.toFixed(2)}` };
    }
  }
}

export function checkAnswer(text: string, evidence: Evidence): AnswerCheck[] {
  const issues: AnswerCheck[] = [];
  let fence = '';
  if (text.length > 100000) return issues;
  const lines = text.split('\n');
  const estimates = text.includes('/小时') || text.includes('/h') ? new Array<string>(lines.length).fill('') : null;
  for (const [i, raw] of lines.entries()) {
    if (issues.length >= 3) break;
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence) && [...line].every(c => c === fence[0])) fence = '';
      continue;
    }
    const marker = /^(`{3,}|~{3,})/.exec(line);
    if (marker) { fence = marker[0]; continue; }
    if (!line || line.length > 4096 || line.startsWith('>') || line.includes('`') || /^(?: {4}|\t)/.test(raw)) continue;
    if (/错误示例|反例|不正确|错在|不是|并非|不是说|错误的|更正|错误写法|incorrect|false|example/i.test(line.replace(/https?:\/\/[^\s)]+/gi, ''))) continue;
    if (estimates) estimates[i] = line.replaceAll('**', '');
    const issue = calculation(line, i + 1) ?? unitRange(line, i + 1);
    if (issue) issues.push(issue);
    if (!evidence.size || issue) continue;
    const links = [...line.matchAll(/(?<!!)\[[^\]\n]{1,160}\]\((https?:\/\/[^\s()]{1,2048})\)/g)];
    if (links.length !== 1) continue;
    const expected = evidence.get(links[0][1]);
    if (!expected) continue;
    const claim = line.replace(links[0][0], '').replaceAll('**', '').replace(/ *(年|月|日) */g, '$1');
    if (!/(?:生效日期|正式生效|effective date)/i.test(claim) || /未|可能|预计|否|不|[?？]|\b(?:not|may|proposed)\b/i.test(claim)) continue;
    const actual = oneDate(claim);
    if (actual && actual !== expected) issues.push({ kind: 'date', actual, expected, line: i + 1 });
  }
  if (estimates && issues.length < 3) {
    const cost = rateEstimate(estimates);
    if (cost) issues.push(cost);
  }
  return issues;
}
