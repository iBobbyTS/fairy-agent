import {mount} from 'svelte';
import Portal from './Portal.svelte';
import {initializeLanguage} from './i18n/index.ts';
import type {PortalProps} from './types.ts';
import {installNas} from './nas-connection.ts';
import {portalText} from './i18n/portal.ts';
import {InvalidConnectionMode, readConnectionMode, saveConnectionMode, type ConnectionMode} from './connection.ts';

const target = document.querySelector<HTMLElement>('#portal');
const data = document.querySelector('#portal-data');
if (target && data?.textContent) {
  initializeLanguage();
  const props: PortalProps = JSON.parse(data.textContent);
  const locale = document.documentElement.lang === 'zh-CN' ? 'zh-CN' : 'en';
  const choose = (mode: ConnectionMode, label: string) => {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = () => {
      if (saveConnectionMode(mode)) location.reload();
      else target.textContent = portalText.storageUnavailable[locale];
    };
    target.append(button);
  };
  let savedMode: ConnectionMode | undefined;
  try {
    savedMode = readConnectionMode();
  } catch (error) {
    if (error instanceof InvalidConnectionMode) {
      target.textContent = portalText.chooseConnection[locale];
      for (const mode of ['lan', 'vpn', 'cloud', 'auto'] as const) choose(mode, portalText[mode][locale]);
    } else target.textContent = portalText.storageUnavailable[locale];
  }
  if (savedMode) {
    const initialMode = savedMode;
    installNas(props.nas, initialMode).then(() => mount(Portal, {target, props: {...props, initialMode}}), () => {
      target.textContent = locale === 'zh-CN' ? '无法启用 LAN / VPN，请允许 Service Worker 后刷新。' : 'Enable Service Workers and reload to use LAN / VPN.';
      choose('cloud', locale === 'zh-CN' ? '改用云端' : 'Use cloud instead');
    });
  }
}
