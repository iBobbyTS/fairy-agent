import type {Device, DeviceSummary} from './types.ts';
import {RouteFailure, connection, json, type ConnectionMode, type Route} from './connection.ts';
export {readConnectionMode, saveConnectionMode, type ConnectionMode} from './connection.ts';

export function createCodeClient(initial: DeviceSummary[], mode: ConnectionMode) {
  const controller = new AbortController();
  const {signal} = controller;
  const targets = new Map(initial.map(device => [device.id, connection('code:' + device.id, device, mode, signal, !!device.ui)]));

  function cloud(path: string, options: RequestInit) {
    signal.throwIfAborted();
    if (mode !== 'auto' && mode !== 'cloud') throw Error('Cloud disabled');
    return fetch(path, {...options, credentials: 'same-origin', signal: AbortSignal.any([signal, options.signal ?? AbortSignal.timeout(10000)])});
  }

  async function status(id: string, pinned?: Route): Promise<Device> {
    const device = initial.find(item => item.id === id)!;
    const target = targets.get(id)!;
    let route = pinned ?? target.first;
    try {
      const selected = await target.select(pinned);
      route = selected.route;
      const ui = selected.origin ? selected.origin + '/devices/' + id + '/' : device.ui;
      if (!ui) return {...device, state: 'not_configured', route, ui: null};
      const path = '/api/devices/' + id + '/status';
      const value: DeviceSummary = await json(await (selected.session?.request(path) ?? cloud(path, {})));
      if (value.id !== id || value.ui !== ui || typeof value.state !== 'string') throw Error('Invalid device status');
      return {...device, route, ui, state: value.state, restartStatus: value.restartStatus ?? null};
    } catch (error) {
      if (error instanceof RouteFailure) return {...device, route: error.route, state: error.state, ui: null};
      const state = route === 'cloud' ? 'connector_offline' : 'direct_error';
      return {...device, route, state, ui: null};
    }
  }

  async function request(device: Device, path: string, options: RequestInit) {
    const target = targets.get(device.id);
    if (!target || !device.route) throw Error('No connection');
    const {session} = await target.select(device.route);
    return session ? session.request(path, options) : cloud(path, options);
  }

  return {status, request, cancel: () => controller.abort()};
}
