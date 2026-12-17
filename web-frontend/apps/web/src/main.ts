import {mount} from 'svelte';
import Portal from './Portal.svelte';
import {initializeLanguage} from './i18n/index.ts';
import type {PortalProps} from './types.ts';

const target = document.querySelector<HTMLElement>('#portal');
const data = document.querySelector('#portal-data');
if (target && data?.textContent) {
  initializeLanguage();
  const props: PortalProps = JSON.parse(data.textContent);
  mount(Portal, {target, props});
}
