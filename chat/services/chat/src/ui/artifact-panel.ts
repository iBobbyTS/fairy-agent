import { writable } from 'svelte/store';

const visible = writable(false);

export const artifactPanelOpen = { subscribe: visible.subscribe };

export function setArtifactPanel(open: boolean) {
  visible.set(open);
}
