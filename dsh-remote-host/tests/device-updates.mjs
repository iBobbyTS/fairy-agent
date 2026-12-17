import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {cp, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import pluginPackage from '../integrations/dsh/plugin/package.json' with {type: 'json'};

const temp = await mkdtemp(join(tmpdir(), 'dsh-updates-'));
const checkout = join(temp, 'main');
const monorepo = process.argv.includes('--monorepo');
const repo = monorepo ? join(checkout, 'dsh-remote-host') : checkout;
const state = join(temp, 'state');
const git = (...args) => execFileSync('git', ['-C', repo, ...args], {encoding:'utf8',stdio:'pipe'}).trim();
const key = {'x-dsh-bridge-key':'isolated-test'};
const dshSource = new URL('../integrations/dsh/', import.meta.url);
const dshRelease = join(repo, 'integrations', 'dsh');
const realBridge = await readFile(new URL('mac/bridge.mjs', dshSource), 'utf8');
const echoHandler = [
  "    if (req.url === '/test-stream') {",
  "      socket.write('HTTP/1.1 101 Switching Protocols\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n');",
  "      socket.pipe(socket);",
  "      return;",
  "    }",
  "    if(await forward.upgrade(req,socket,head))return;"
].join('\n');
function childBridge(label) {
  return realBridge.replace('return sendJson(res,200,{ok:true});', 'return sendJson(res,200,{ok:true,release:'+JSON.stringify(label)+'});')
    .replace("    if(url.pathname==='/bridge/health'", "    if(url.pathname==='/test-exit' && authenticControl(req)){res.end();setTimeout(()=>process.exit(1),50);return;}\n    if(url.pathname==='/bridge/health'")
    .replace('    if(await forward.upgrade(req,socket,head))return;', echoHandler);
}
async function waitFor(check, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check().catch(() => false);
    if (value) return value;
    await delay(50);
  }
  throw Error('Condition timed out');
}
async function version(label, moved = false) {
  const implementation = moved ? dshRelease : repo;
  await writeFile(join(implementation, 'mac', 'bridge.mjs'), childBridge(label));
  if (moved) {
    await cp(new URL('../mac/bridge.mjs', import.meta.url), join(repo, 'mac', 'bridge.mjs'));
  }
  git('add', '.');
  git('commit', '-m', label);
  return git('rev-parse', 'HEAD');
}
function install(...args) {
  return execFileSync(process.execPath, [join(repo,'device','install.mjs'),state,...args], {stdio:'pipe'});
}
function spawnSupervisor() {
  return spawn(process.execPath,[join(state,'bridge-updates','supervisor.mjs'),state],{
    env:{...process.env,DSH_UPDATE_INTERVAL_MS:'150',DSH_TEST_MODE:'1'},stdio:'ignore'
  });
}
async function restartSupervisor() {
  child.kill();
  await once(child,'exit');
  child = spawnSupervisor();
}
async function pluginHost() {
  const registry = join(state, 'host.json');
  const callbacks = new Map();
  const cleanup = [];
  const session = {id:'example-session',header:{cwd:'/sample'}};
  process.env.DSH_BRIDGE_REGISTRY = registry;
  const {apply} = await import('../integrations/dsh/plugin/index.js');
  apply({
    effect(effect) { cleanup.push(effect()); },
    on(event, callback) { callbacks.set(event,callback); },
    connection:{},
    emit(subject,event,origin,entries) {
      assert.equal(subject,this.webServer);
      assert.equal(event,'webserver/entry-url');
      entries.push({label:'other',open:true,url:origin+'/other'},
        {label:'dsh web',open:true,url:origin+'/?token=fixture'});
    },
    webServer:{port:49201,register:() => () => {}},
    sessions:{get:() => session},
    agents:{get:() => undefined},
  });
  callbacks.get('session/event')(session,{type:'turn/end',seq:1,data:{reason:{kind:'completed'}}});
  return {
    status: async () => JSON.parse(await readFile(registry,'utf8')),
    stop: async () => { for (const dispose of cleanup.reverse()) await dispose?.(); },
  };
}

let child, upgrade, host;
try {
  await mkdir(repo, {recursive:true});
  await mkdir(state);
  await mkdir(join(repo, 'mac'));
  await cp(new URL('../device', import.meta.url), join(repo,'device'), {recursive:true});
  await cp(new URL('device/', dshSource), join(dshRelease, 'device'), {recursive:true});
  await cp(new URL('mac/port-forward.mjs', dshSource), join(repo,'mac','port-forward.mjs'));
  execFileSync('git', ['init', '-b', 'main', checkout], {stdio:'pipe'});
  git('config', 'user.name', 'DSH Test');
  git('config', 'user.email', 'fixture@example.test');
  git('remote', 'add', 'origin', checkout);
  if (monorepo) {
    await writeFile(join(checkout, 'unrelated.txt'), 'unrelated');
    git('add', '../unrelated.txt');
  }
  const initialCommit = await version('initial');
  const reservation = net.createServer().listen(0, '127.0.0.1');
  await once(reservation,'listening');
  const {port} = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  await writeFile(join(state,'bridge.config.json'), JSON.stringify({sharedKey:'isolated-test',dashboardHost:'example.test',bridgePort:port}));
  const previousCommit = 'a'.repeat(40);
  const legacyUpdates = join(state, 'updates');
  const legacyManifest = join(state, 'managed-release.json');
  const legacySelection = JSON.stringify({commit:previousCommit,version:'99.0.0',startupRevision:1});
  const legacyPlugin = join(legacyUpdates,'releases',previousCommit,'plugin');
  await mkdir(legacyPlugin,{recursive:true});
  await writeFile(join(legacyUpdates,'supervisor.mjs'),'// Legacy rollback fixture');
  await writeFile(legacyManifest,legacySelection);
  await writeFile(join(legacyPlugin,'notifications.js'),'throw Error("Do not load the legacy release.");');
  install();
  if (monorepo) {
    git('remote', 'set-url', 'origin', temp);
    assert.throws(() => install(), /different Git origin/);
    git('remote', 'set-url', 'origin', checkout);
  }
  assert.equal(await readFile(join(legacyUpdates,'supervisor.mjs'),'utf8'),'// Legacy rollback fixture');
  child = spawnSupervisor();
  const status = async () => {
    const response = await fetch('http://127.0.0.1:'+port+'/bridge/health',{headers:{...key,connection:'close'},signal:AbortSignal.timeout(1500)});
    return response.json();
  };
  const statusDocument = async () => {
    const response = await fetch('http://127.0.0.1:'+port+'/bridge/status',{headers:{...key,connection:'close'},signal:AbortSignal.timeout(1500)});
    return response.json();
  };
  await waitFor(async () => (await status()).release === 'initial');
  host = await pluginHost();
  await waitFor(async () => (await host.status()).pluginVersion === pluginPackage.version);
  assert.equal((await host.status()).url,'http://127.0.0.1:49201/?token=fixture');
  await waitFor(async () => JSON.parse(await readFile(join(state,'notifications.json'),'utf8'))[0]?.kind === 'completed');
  upgrade = net.connect(port,'127.0.0.1');
  await once(upgrade,'connect');
  const handshake = once(upgrade,'data');
  upgrade.write('GET /test-stream HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  assert.match(String((await handshake)[0]),/^HTTP\/1\.1 101/);
  const load = new AbortController();
  const responses = [];
  let hotCommit;
  let restartCommit;
  const traffic = (async () => {
    while (!load.signal.aborted) {
      responses.push(await status());
      await delay(15);
    }
  })();
  try {
    await mkdir(join(dshRelease, 'mac'));
    await cp(new URL('mac/port-forward.mjs', dshSource), join(dshRelease, 'mac', 'port-forward.mjs'));
    hotCommit = await version('hot', true);
    await waitFor(async () => (await status()).release === 'hot');
    if (monorepo) {
      const releases = join(state, 'bridge-updates', 'releases');
      await assert.rejects(readFile(join(releases, hotCommit, 'unrelated.txt')), {code:'ENOENT'});
      // Wait for the updater to see a root-only change. The persisted standby
      // below must still be hotCommit, not this unrelated commit.
      await writeFile(join(checkout, 'unrelated.txt'), 'changed');
      git('add', '../unrelated.txt');
      git('commit', '-m', 'unrelated change');
      const unrelated = git('rev-parse', 'HEAD');
      const cache = join(state, 'bridge-updates', 'repository');
      await waitFor(async () => execFileSync('git', ['-C', cache, 'rev-parse', 'refs/remotes/origin/main'],
        {encoding:'utf8',stdio:'pipe'}).trim() === unrelated);
    }
    restartCommit = await version('restart', true);
    await waitFor(async () => (await status()).release === 'restart');
    assert.equal((await host.status()).pluginVersion,pluginPackage.version);
    assert.equal(await readFile(legacyManifest,'utf8'),legacySelection);
    await writeFile(join(repo,'mac','bridge.mjs'), "throw Error('fixture: cannot start');");
    git('add','.'); git('commit','-m','failed readiness');
    await waitFor(async () => (await readFile(join(state,'updates.log'),'utf8')).includes('exited before readiness'));
    assert.equal((await status()).release,'restart');
    const echo = once(upgrade,'data');
    upgrade.write('socket-survives-two-releases');
    assert.equal(String((await echo)[0]),'socket-survives-two-releases');
  } finally {
    load.abort();
    await traffic;
  }
  assert.ok(responses.length > 20);
  assert.ok(responses.every(value => value.ok));
  const activeFile = join(state,'bridge-updates','active.json');
  const pinFile = join(state,'bridge-updates','pin.json');

  // A normal restart must keep the persisted standby for the next crash fallback.
  await restartSupervisor();
  await waitFor(async () => (await status()).release === 'restart');
  await waitFor(async () => {
    const value = JSON.parse(await readFile(activeFile,'utf8'));
    return value.commit === restartCommit && value.previous === hotCommit;
  });
  await fetch('http://127.0.0.1:'+port+'/test-exit',{headers:{...key,connection:'close'}});
  await waitFor(async () => (await status()).release === 'hot');

  // A managed install must be able to pin an older commit and stop main promotion.
  install('--rollback', initialCommit);
  await waitFor(async () => (await status()).release === 'initial');
  await waitFor(async () => {
    const value = JSON.parse(await readFile(activeFile,'utf8'));
    return value.commit === initialCommit && value.previous === null;
  });
  assert.equal(JSON.parse(await readFile(pinFile,'utf8')).commit,initialCommit);
  assert.equal((await statusDocument()).commit,initialCommit);
  install();
  assert.equal(JSON.parse(await readFile(pinFile,'utf8')).commit,initialCommit);
  assert.throws(() => install('--rollback','b'.repeat(40)), /not in the managed bridge repository/);
  assert.equal(JSON.parse(await readFile(pinFile,'utf8')).commit,initialCommit);

  // Main moving forward must not wake the pinned bridge, including after a supervisor restart.
  const futureCommit = await version('future', true);
  await delay(600);
  assert.equal((await status()).release,'initial');
  await restartSupervisor();
  await waitFor(async () => (await status()).release === 'initial');
  await delay(600);
  assert.equal((await status()).release,'initial');
  assert.equal((await statusDocument()).commit,initialCommit);

  // Removing the lock resumes normal managed promotion.
  install('--resume');
  await waitFor(async () => (await status()).release === 'future');
  await waitFor(async () => (await statusDocument()).commit === futureCommit);
  await waitFor(async () => {
    const value = JSON.parse(await readFile(activeFile,'utf8'));
    return value.commit === futureCommit;
  });
  await assert.rejects(readFile(pinFile));

  console.log('PASS: '+responses.length+' HTTP responses, uninterrupted bridge upgrades, failed preflight, pinned A-to-B-to-A rollback, paused updates across restart, resumed promotion, bundled-only plugin and preserved legacy enrollment');
} finally {
  await host?.stop();
  upgrade?.destroy();
  if (child && child.exitCode === null && child.signalCode === null) { child.kill(); await once(child,'exit'); }
  await rm(temp,{recursive:true,force:true,maxRetries:5,retryDelay:100});
}
