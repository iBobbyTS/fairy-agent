import {mount} from 'svelte';
import Portal from './Portal.svelte';
import {initializeLanguage} from './i18n/index.ts';
import type {PortalProps} from './types.ts';
import {installNas} from './nas-connection.ts';
import {saveConnectionMode} from './connection.ts';

const target = document.querySelector<HTMLElement>('#portal');
const data = document.querySelector('#portal-data');
if (target && data?.textContent) {
  initializeLanguage();
  const props: PortalProps = JSON.parse(data.textContent);
  installNas(props.nas).then(() => mount(Portal, {target, props}), () => {
    const zh = navigator.language.startsWith('zh');
    target.textContent = zh ? '无法启用 LAN / VPN，请允许 Service Worker 后刷新。' : 'Enable Service Workers and reload to use LAN / VPN.';
    const button = document.createElement('button');
    button.textContent = zh ? '改用云端' : 'Use cloud instead';
    button.onclick = () => { saveConnectionMode('cloud'); location.reload(); };
    target.append(button);
  });
}
