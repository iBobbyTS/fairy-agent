import { createElement, useId, useLayoutEffect } from 'react';
import { flushSync } from 'react-dom';
import { parseExpression, split, tokenize, walkAST, type OpenUIError } from '@openuidev/lang-core';
import { useStateField, type ActionEvent, type ComponentRenderProps, type ParseResult } from '@openuidev/react-lang';
import { library } from './library';
import { normalizeTwoArgMinMax } from './min-max';

type State = Record<string, unknown>;
export interface PreviewHooks {
  library: typeof library;
  errors(errors: OpenUIError[]): void;
  state(snapshot: State): void;
  action(event: ActionEvent): void;
  parse(result: ParseResult | null): void;
}

type Mount = (target: HTMLElement, hooks: PreviewHooks) => { destroy(): void };
type Sample = { input: string; text: string };
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const MAX_STEPS = 24;

// The upstream slider silently substitutes min+100 or step=1 and clamps only its display.
// Inspect the same resolved binding as the control, before those fallbacks hide bad inputs.
function checkedLibrary(problems: Map<string, string>) {
  const slider = library.components.Slider;
  function CheckedSlider(input: ComponentRenderProps) {
    const { min, max, step, value, label } = input.props;
    const id = useId();
    const name = input.statementId || String(label || id);
    const field = useStateField(name, value);
    let problem: string | undefined;
    if (typeof min !== 'number' || typeof max !== 'number' || !Number.isFinite(max - min) || min >= max ||
        (step != null && (typeof step !== 'number' || !Number.isFinite(step) || step <= 0 || step > max - min))) {
      problem = `Invalid Slider range or step: ${name}`;
    } else if (!Number.isFinite(field.value) || Number(field.value) < min || Number(field.value) > max) {
      problem = `Slider value outside range: ${name}`;
    }
    // Bindings are initialized in a parent effect. Check only the settled commit,
    // not the transient undefined value during the initial render.
    useLayoutEffect(() => {
      if (!problem) return;
      problems.set(id, problem);
      return () => { problems.delete(id); };
    }, [id, problem]);
    return createElement(slider.component, input);
  }
  return library.extend({ components: { override: [{ ...slider, component: CheckedSlider }] } });
}

function checkLayout(target: HTMLElement, issue: (message: string) => void) {
  const width = target.clientWidth;
  if (target.scrollWidth > width + 1) issue(`Horizontal overflow at ${width}px (${target.scrollWidth}px content)`);
  for (const marks of target.querySelectorAll('.openui-intelligent-slider-marks')) {
    const labels = Array.from(marks.children, mark => mark.getBoundingClientRect()).sort((a, b) => a.left - b.left);
    if (labels.some((box, i) => i > 0 && box.left < labels[i - 1].right - 1)) {
      issue(`Overlapping slider marks at ${width}px`);
    }
  }
}

// Use the native setter, not React’s instance setter, so it observes an actual edit.
function fill(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

// Built-in aggregates silently ignore excess arguments and return 0 on scalars. Use
// the language parser so examples inside strings/comments never become diagnostics.
function inspectExpressions(program: string, issue: (message: string) => void) {
  const thresholds = new Set<number>();
  for (const statement of split(tokenize(normalizeTwoArgMinMax(program)))) {
    walkAST(parseExpression(statement.tokens), node => {
      if (node.k === 'Comp' && ['Sum', 'Avg', 'Min', 'Max'].includes(node.name)) {
        if (node.args.length !== 1 || ['Num', 'Str', 'Bool', 'Null', 'Obj'].includes(node.args[0].k)) {
          issue(`${statement.id}: @${node.name} expects one numeric array`);
        }
      }
      if (node.k === 'BinOp' && ['<', '<=', '>', '>=', '==', '!='].includes(node.op)) {
        if (node.right.k === 'Num') thresholds.add(node.right.v);
        if (node.left.k === 'Num') thresholds.add(node.left.v);
      }
    });
  }
  return [...thresholds].filter(Number.isFinite).slice(0, 2);
}

function candidates(input: HTMLInputElement, extra: number[], thresholds: number[]) {
  const around = (step: number) => thresholds.flatMap(n => [n, n - step, n + step]);
  if (input.type !== 'range') return [...new Set([...extra, '', 0, -1, 1, ...around(1)].map(String))];
  const min = Number(input.min);
  const max = Number(input.max);
  const step = Number(input.step);
  const values = [min, max, ...extra, 0, min + (max - min) / 2, ...around(step), min + step, max - step];
  // The browser snaps to the nearest valid step; report the actual value, not the request.
  const probe = input.cloneNode() as HTMLInputElement;
  return [...new Set(values.filter(value => value >= min && value <= max).map(value => {
    probe.value = String(value);
    return probe.value;
  }))];
}

function buttonLabel(button: HTMLButtonElement) {
  return (button.getAttribute('aria-label') || button.innerText).trim();
}

// Only exercise OpenUI action controls. Never trigger arbitrary links, file inputs, code-copy
// buttons, media controls or a native submit/download. All action events terminate in memory.
function buttons(target: HTMLElement) {
  return [...target.querySelectorAll<HTMLButtonElement>(
    'button.openui-intelligent-button:not(.openui-intelligent-code-copy), button.openui-intelligent-icon-button',
  )].filter(button => !button.disabled && button.type === 'button' && button.offsetWidth > 0);
}

function rowIds(state: State) {
  const ids = new Set<string>();
  for (const [key, rows] of Object.entries(state)) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (typeof row?.id === 'number' || typeof row?.id === 'string') ids.add(JSON.stringify([key, row.id]));
    }
  }
  return ids;
}

export async function runPreview(program: string, values: number[], mount: Mount) {
  const issues = new Set<string>();
  const samples: Sample[] = [];
  let interactions = 0;
  const issue = (message: string) => { if (issues.size < 12) issues.add(message.slice(0, 180)); };
  let state: State = {};
  let clipboard = '';
  const problems = new Map<string, string>();
  let diagnostics: OpenUIError[] = [];
  const hooks: PreviewHooks = {
    library: checkedLibrary(problems),
    errors(errors) { diagnostics = errors; },
    state(snapshot) { state = snapshot; },
    action(event) {
      if (event.type === 'CopyToClipboard' && typeof event.params?.text === 'string') clipboard = event.params.text;
    },
    parse(result) {
      if (result?.meta.incomplete) issue('Incomplete OpenUI program');
      if (result?.meta.unresolved.length) issue(`Unresolved: ${result.meta.unresolved.slice(0, 4).join(', ')}`);
    },
  };
  const target = document.createElement('div');
  target.className = 'ac-openui agent-theme';
  target.dataset.openuiTheme = 'light';
  target.style.cssText = 'width:720px;overflow-wrap:anywhere';
  document.body.append(target);
  let view: ReturnType<Mount> | undefined;
  function check(input: string) {
    for (const problem of problems.values()) issue(problem);
    for (const error of diagnostics) {
      if (error.severity !== 'warning') issue(`${error.code} ${error.statementId ?? error.component ?? ''}: ${error.message}`);
    }
    const text = target.innerText.trim();
    if (target.dataset.error) issue(`Render failed: ${input}`);
    if (!text && !target.querySelector('input, button, textarea, img, svg, canvas, [role=img], .iui-map')) {
      issue(`Empty render: ${input}`);
    }
    if (/\b(?:NaN|[-+]?Infinity|undefined)\b|\[object Object\]/.test(text)) issue(`Invalid output: ${input}`);
    checkLayout(target, issue);
    samples.push({ input: input.slice(0, 80), text: text.replace(/\s+/g, ' ').slice(0, 320) });
  }
  async function act(input: string, dispatch: () => void) {
    flushSync(dispatch);
    await frame();
    interactions++;
    check(input);
  }
  const click = (button: HTMLButtonElement) => act(buttonLabel(button), () => button.click());
  const find = (name: RegExp) => buttons(target).find(button => name.test(buttonLabel(button)));

  // Probe an existing editor rather than inferring a model’s state variable names.
  // Only diagnose a resurrection if a removed ID actually reappears after saving.
  async function editor() {
    const edit = /编辑|修改此行|^edit\b/i;
    const save = /保存|^save\b/i;
    const first = find(edit);
    if (!first) return;
    if (find(/csv/i)) {
      const fields = () => [...target.querySelectorAll<HTMLInputElement>('input[type=text]:not([inputmode=decimal])')];
      const before = fields().map(input => input.value);
      await click(first);
      const field = fields().find((input, i) => input.value && input.value !== before[i]);
      if (field && find(save)) {
        const marker = 'preview,field';
        await act(marker, () => fill(field, marker));
        const submit = find(save);
        if (submit) await click(submit);
        const copy = find(/csv/i);
        if (copy) {
          clipboard = '';
          await click(copy);
          if (clipboard.includes(marker) && !clipboard.includes(`"${marker}"`)) {
            issue('Unescaped comma in copied CSV; encode fields with @CsvRow');
          }
        }
      }
    }
    const row = find(edit);
    if (!row) return;
    await click(row);
    const remove = find(/删除|^delete\b|^remove\b/i);
    if (!remove || !find(save)) return;
    const before = rowIds(state);
    await click(remove);
    const after = rowIds(state);
    const removed = [...before].filter(id => !after.has(id));
    const submit = find(save);
    if (!removed.length || !submit) return;
    await click(submit);
    const saved = rowIds(state);
    if (removed.some(id => saved.has(id))) {
      issue('Saving after deletion restored a deleted row; cancel edits on deletion');
    }
  }

  try {
    if (program.length > 200_000) throw new Error('OpenUI program too large for preview');
    flushSync(() => { view = mount(target, hooks); });
    await frame();
    check('initial (720px)');
    target.style.width = '320px';
    await frame();
    check('initial (320px)');
    const thresholds = inspectExpressions(program, issue);
    await editor();
    const extra = values.filter(Number.isFinite).slice(0, 4);
    const numeric = target.querySelectorAll<HTMLInputElement>('input[type=range], input[inputmode=decimal]');
    for (const [i, input] of numeric.entries()) {
      if (interactions >= MAX_STEPS) break;
      const original = input.value;
      const label = (input.labels?.[0]?.innerText || input.placeholder || `Input ${i + 1}`).slice(0, 44);
      for (const value of candidates(input, extra, thresholds)) {
        if (input.disabled || !input.isConnected || interactions >= MAX_STEPS) break;
        if (value === input.value) continue;
        await act(`${label}=${value || '(empty)'}`, () => fill(input, value));
      }
      if (input.isConnected && input.value !== original && interactions < MAX_STEPS) {
        await act(`${label}=${original} (restore)`, () => fill(input, original));
      }
    }
    for (const button of buttons(target).slice(0, 4)) {
      if (interactions >= MAX_STEPS) break;
      if (button.isConnected && !button.disabled) await click(button);
    }
  } catch (error) {
    issue(error instanceof Error ? error.message : 'Preview failed');
  } finally {
    view?.destroy();
    target.remove();
  }
  return { issues: [...issues], interactions, samples };
}
