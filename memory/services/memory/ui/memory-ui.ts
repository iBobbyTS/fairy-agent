import { mount as mountComponent, unmount } from 'svelte';
import MemoryManager from './MemoryManager.svelte';
import './memory-ui.css';

export function mount(root: HTMLElement, { apiBase = '/admin' }: { apiBase?: string } = {}) {
  const base = new URL(apiBase, window.location.href);
  if (base.origin !== window.location.origin || base.search || base.hash) {
    throw new Error('Memory management requires a same-origin API base');
  }

  const memories = base.origin + base.pathname.replace(/\/$/, '') + '/memories';
  root.replaceChildren();
  const app = mountComponent(MemoryManager, {
    target: root,
    props: { memories },
  });
  return () => { void unmount(app); };
}
