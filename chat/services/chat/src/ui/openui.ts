export { answerParts } from '../host/answer-parts.mts';

type OpenUiModule = typeof import('../openui/renderer');
const runtimes = new Map<string, Promise<OpenUiModule>>();

export function loadOpenUi(apiBase: string): Promise<OpenUiModule> {
  const pending = runtimes.get(apiBase);
  if (pending) return pending;
  const style = document.createElement('link');
  style.rel = 'stylesheet';
  style.href = apiBase + '/openui/renderer.css';
  const stylesheet = new Promise<void>((resolve, reject) => {
    style.onload = () => resolve();
    style.onerror = () => reject(new Error('Could not load interactive styles.'));
  });
  document.head.append(style);
  const runtime = import(/* @vite-ignore */ apiBase + '/openui/renderer.js') as Promise<OpenUiModule>;
  const loading = Promise.all([runtime, stylesheet]).then(([module]) => module).catch(error => {
    style.remove();
    runtimes.delete(apiBase);
    throw error;
  });
  runtimes.set(apiBase, loading);
  return loading;
}
