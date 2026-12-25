import {writable} from 'svelte/store';
import {connection, readConnectionMode, type ConnectionMode, type PrivateOrigins, type Route} from './connection.ts';

export const nasStatus = writable<Route | 'connecting' | 'direct_error' | undefined>();
let change: ((mode: ConnectionMode) => void) | undefined;
export function setNasMode(mode: ConnectionMode) { change?.(mode); }

// One route and one renewal per tab. A failure invalidates only future requests.
export function nasConnection(origins: PrivateOrigins, mode: ConnectionMode) {
  const controller = new AbortController();
  const target = connection('nas', origins, mode, controller.signal);
  let selected: Awaited<ReturnType<typeof target.select>> | undefined;
  let pending: Promise<string> | undefined;
  let until = 0;
  async function choose() {
    if (!selected) nasStatus.set('connecting');
    try {
      if (!selected || Date.now() >= until) {
        selected = await target.select();
        until = Date.now() + (selected.route === 'lan' ? 600_000 : 60_000);
      } else await selected.session?.connect();
      controller.signal.throwIfAborted();
      nasStatus.set(selected.route);
      return selected.origin || 'cloud';
    } catch (error) {
      if (!controller.signal.aborted) nasStatus.set('direct_error');
      throw error;
    }
  }
  return {
    route: () => pending ??= choose().finally(() => { pending = undefined; }),
    reset(origin: string) {
      if (selected?.origin !== origin) return;
      selected = undefined;
      nasStatus.set('direct_error');
      controller.abort();
    },
    cancelled: () => controller.signal.aborted,
    cancel: () => controller.abort(),
  };
}

// Verify that the active worker actually has this directory before mounting any page.
function ready(workers: ServiceWorkerContainer, origins: PrivateOrigins) {
  return new Promise<void>((resolve, reject) => {
    if (!workers) return reject(Error('Service Worker unavailable'));
    let port: MessagePort | undefined;
    const timer = setTimeout(() => finish(false), 6000);
    function finish(ok: boolean) {
      port?.close();
      clearTimeout(timer);
      workers.removeEventListener('controllerchange', check);
      if (ok) resolve(); else reject(Error('NAS worker unavailable'));
    }
    function check() {
      const worker = workers.controller;
      if (!worker) return;
      port?.close();
      const {port1,port2} = new MessageChannel();
      port = port1;
      port1.onmessage = event => {
        port1.close();
        if (worker === workers.controller && JSON.stringify(event.data) === JSON.stringify(Object.values(origins))) finish(true);
      };
      worker.postMessage('fairy:nas-ready', [port2]);
    }
    workers.addEventListener('controllerchange', check);
    void workers.register('/sw.js', {scope:'/', updateViaCache:'none'}).catch(() => finish(false));
    check();
  });
}

export async function installNas(origins?: PrivateOrigins) {
  const workers = navigator.serviceWorker;
  let mode = readConnectionMode();
  let client: ReturnType<typeof nasConnection> | undefined;
  workers?.addEventListener('message', event => {
    if (event.source !== workers.controller) return;
    if (event.data === 'fairy:nas-route') {
      const reply = (value: string | null) => event.ports[0].postMessage(value);
      if (!origins) return reply('cloud');
      if (!client || client.cancelled()) client = nasConnection(origins, mode);
      void client.route().then(reply, () => reply(null));
    } else if (event.data?.type === 'fairy:nas-reset') client?.reset(event.data.destination);
  });
  if (!origins) return;
  change = value => {
    client?.cancel();
    mode = value;
    nasStatus.set(undefined);
  };
  try {
    await ready(workers, origins);
  } catch (error) {
    if (mode !== 'auto' && mode !== 'cloud') throw error;
    mode = 'cloud';
    nasStatus.set('cloud');
    change = () => location.reload();
  }
}
