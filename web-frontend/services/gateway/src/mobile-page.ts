import {css} from '../../../apps/web/.portal-shell/portal.mjs';
import type {PortalProps} from '../../../apps/web/src/types.ts';

export default function render(props: PortalProps) {
  const data = JSON.stringify(props).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en" class="agent-theme"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,interactive-widget=resizes-content"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="light dark"><meta name="theme-color" media="(prefers-color-scheme: light)" content="#fcfcfc"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0e0e0e"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="default"><meta name="apple-mobile-web-app-title" content="Fairy"><link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" sizes="180x180" href="/icons/white-whale-180.png"><link rel="icon" type="image/png" sizes="192x192" href="/icons/white-whale-192.png"><title>Fairy</title><style>${css}</style></head><body><div id="portal"></div><script id="portal-data" type="application/json">${data}</script><script type="module" src="/__portal/shell.js"></script></body></html>`;
}
