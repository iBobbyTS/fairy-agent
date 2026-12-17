import {existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=process.env.DSH_REMOTE_HOST_ROOT || fileURLToPath(new URL('./fixtures/dsh-remote-host/',import.meta.url));

export function dshFixture(path) {
  const fixture=resolve(root,path);
  if (!existsSync(fixture)) throw Error(`Missing DSH fixture ${fixture}. Point DSH_REMOTE_HOST_ROOT to a dsh-remote-host checkout.`);
  return fixture;
}
