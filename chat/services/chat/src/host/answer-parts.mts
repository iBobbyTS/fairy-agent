type AnswerPart = { kind: 'markdown' | 'openui'; text: string; streaming?: boolean };

export function answerParts(text: string, streaming: boolean): AnswerPart[] {
  const parts: AnswerPart[] = [];
  let prose = 0;
  let program = -1;
  let fence: string | undefined;
  let offset = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const prefix = line.trimStart();
    if (streaming && !fence && !line.endsWith('\n') && prefix.startsWith('`') &&
        '```openui-v1'.startsWith(prefix)) {
      if (offset > prose) parts.push({ kind: 'markdown', text: text.slice(prose, offset) });
      return parts;
    }
    const match = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)/.exec(line);
    if (match) {
      const [, marker, info] = match;
      if (!fence) {
        if (marker[0] === '`' && info.includes('`')) {
          offset += line.length;
          continue;
        }
        if (info.trim() === 'openui-v1') {
          if (offset > prose) parts.push({ kind: 'markdown', text: text.slice(prose, offset) });
          program = offset + line.length;
        }
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !info.trim() &&
                 (!streaming || line.endsWith('\n'))) {
        if (program !== -1) {
          parts.push({ kind: 'openui', text: text.slice(program, offset) });
          prose = offset + line.length;
          program = -1;
        }
        fence = undefined;
      }
    }
    offset += line.length;
  }
  if (program !== -1) {
    parts.push({ kind: 'openui', text: text.slice(program), streaming });
  } else if (text.length > prose) {
    if (!streaming && parts.length === 0) {
      const lines = text.trim().split(/\r?\n/).filter(line => line.trim());
      // Some replies omit the fence. Recover a whole assignment-only program.
      if (lines.length > 1 && /^root\s*=\s*[A-Z]\w*\(/.test(lines[0]) &&
          lines.every(line => /^[ \t]*\$?[a-z_]\w*[ \t]*=[ \t]*\S/i.test(line))) {
        return [{ kind: 'openui', text }];
      }
    }
    parts.push({ kind: 'markdown', text: text.slice(prose) });
  }
  return parts;
}
