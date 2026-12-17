// Exercises the Ambient composer through the real Portal UI in Chrome. The shell is compiled in memory with the
// workspace Vite/Svelte setup, a local server serves it on AMBIENT_UPLOAD_PORT (default 43123), and the test stands in for
// the Ambient and Chat HTTP services. Run with PLAYWRIGHT_CHANNEL=chrome (or the installed Playwright Chromium).
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, mkdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'vite';
import {svelte} from '@sveltejs/vite-plugin-svelte';

const repo = fileURLToPath(new URL('../', import.meta.url));
const webRoot = join(repo, 'apps/web');
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const out = process.env.AMBIENT_UPLOAD_OUT;
if (out) await mkdir(out, {recursive: true});
const port = Number(process.env.AMBIENT_UPLOAD_PORT || 43123);
const DOCUMENT_ID = '3f2a9c41-7d5e-4b8a-9c21-2d4e6f8a0b13';

async function compilePortal() {
  const result = await build({
    root: webRoot,
    configFile: false,
    logLevel: 'error',
    plugins: [svelte()],
    build: {
      write: false, target: 'es2022',
      lib: {entry: 'src/main.ts', formats: ['es'], fileName: 'portal'},
      modulePreload: false,
      rollupOptions: {output: {chunkFileNames: 'chunk-[hash].js'}},
    },
  });
  const outputs = [result].flat().flatMap(entry => 'output' in entry ? entry.output : []);
  const script = outputs.find(entry => entry.type === 'chunk' && entry.isEntry);
  const modules = outputs.filter(entry => entry.type === 'chunk' && !entry.isEntry);
  const styles = outputs.filter(entry => entry.type === 'asset' && entry.fileName.endsWith('.css'));
  if (!script || outputs.length !== 1 + modules.length + styles.length) {
    throw Error('The Portal shell did not compile as browser modules with optional CSS.');
  }
  const address = new Map([[script.fileName, '/__portal/shell.js'],
    ...modules.map(entry => [entry.fileName, '/__portal/chunks/' + entry.fileName])]);
  const placed = code => code.replace(/(["'])\.\/([^"']+)\1/g, (whole, quote, path) =>
    address.has(path) ? quote + address.get(path) + quote : whole);
  const css = [...styles.map(entry => entry.source),
    await readFile(new URL(import.meta.resolve('@agent/ui/colors.css')), 'utf8'),
    await readFile(join(webRoot, 'src/portal.css'), 'utf8')].join('\n');
  return {
    script: placed(script.code),
    modules: Object.fromEntries(modules.map(entry => [entry.fileName, placed(entry.code)])),
    css,
  };
}

function gate() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return {promise, resolve};
}

async function until(check, message, timeout = 8000) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw Error('Timed out waiting for ' + message);
    await delay(20);
  }
}

async function shot(page, name) {
  if (out) await page.screenshot({path: join(out, name + '.png'), fullPage: true});
}

function makeState() {
  return {
    sends: [], uploads: [], uploaded: [], messages: {a1: [], a2: []}, titles: new Map(), uploadSeq: 0,
    failUpload: new Map(), failSend: 0, holdUploadName: null, uploadGate: null,
    holdSendAssistant: null, sendGate: null, unexpected: [], allowLostResponses: false, lostResponses: 0,
  };
}

async function installMock(page) {
  const state = makeState();
  state.titles.set(DOCUMENT_ID, 'Roadmap');
  const reply = async (route, options) => {
    try { await route.fulfill(options); }
    catch (error) {
      if (!state.allowLostResponses) throw error;
      state.lostResponses++;
    }
  };
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    if (path === '/api/devices' && method === 'GET') return reply(route, {json: []});
    if (path === '/api/notifications/key' && method === 'GET') return reply(route, {status: 404, json: {}});
    if (path === '/api/ambient/assistants' && method === 'GET') {
      return reply(route, {json: {assistants: [{id: 'a1', name: 'Ava'}, {id: 'a2', name: 'Ben'}]}});
    }
    const messages = /^\/api\/ambient\/assistants\/([^/]+)\/messages$/.exec(path);
    if (messages) {
      const id = messages[1];
      if (method === 'GET') return reply(route, {json: {messages: state.messages[id] ?? []}});
      if (method === 'POST') {
        const payload = request.postDataJSON();
        state.sends.push({assistant: id, payload});
        if (state.holdSendAssistant === id && state.sendGate) await state.sendGate.promise;
        if (state.failSend > 0) {
          state.failSend--;
          return reply(route, {status: 500, json: {error: 'Temporary send failure.'}});
        }
        const message = {
          id: 'sent-' + state.sends.length, role: 'user', text: payload.text, createdAt: '2026-12-15T12:00:00Z',
          artifacts: (payload.artifacts ?? []).map(artifact => ({...artifact,
            ...(state.titles.has(artifact.id) ? {title: state.titles.get(artifact.id)} : {})})),
        };
        state.messages[id] = [...(state.messages[id] ?? []), message];
        return reply(route, {status: 202, json: {message}});
      }
    }
    if (path === '/api/chat/artifacts/' + DOCUMENT_ID && method === 'GET') {
      return reply(route, {json: {id: DOCUMENT_ID, kind: 'document', title: 'Roadmap', revisionId: 'rev-roadmap',
        markdown: '# Roadmap\n'}});
    }
    if (path === '/api/chat/files' && method === 'POST') {
      const name = url.searchParams.get('name');
      const confirmed = url.searchParams.get('confirmLarge') === '1';
      const bytes = request.postDataBuffer()?.length ?? Number(request.headers()['content-length'] ?? 0);
      state.uploads.push({name, confirmed, bytes});
      if (state.holdUploadName === name && state.uploadGate) await state.uploadGate.promise;
      const failures = state.failUpload.get(name) ?? 0;
      if (failures > 0) {
        state.failUpload.set(name, failures - 1);
        return reply(route, {status: 500, json: {error: 'Temporary upload failure.'}});
      }
      if (name === 'large.bin' && !confirmed) {
        return reply(route, {status: 428, json: {error: 'Confirm uploads over 100 MiB.'}});
      }
      const seq = ++state.uploadSeq;
      const revisionId = '00000000-0000-4000-8000-' + String(seq).padStart(12, '0');
      const mediaType = name.endsWith('.png') ? 'image/png' : name.endsWith('.md') ? 'text/markdown' :
        name.endsWith('.pdf') ? 'application/pdf' : 'text/plain';
      const record = {id: 'catalog-' + seq, name, bytes, mediaType, resourceId: 'resource-' + seq, revisionId};
      state.uploaded.push(record);
      state.titles.set(revisionId, name);
      return reply(route, {status: 201, json: record});
    }
    state.unexpected.push(method + ' ' + path);
    return reply(route, {status: 404, json: {error: 'Unexpected test API request: ' + method + ' ' + path}});
  });
  return state;
}

async function pasteText(input, value) {
  return await input.evaluate((field, text) => {
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', text);
    const event = new ClipboardEvent('paste', {clipboardData, bubbles: true, cancelable: true});
    field.dispatchEvent(event);
    return event.defaultPrevented;
  }, value);
}

const documentLink = origin => origin + '/#artifacts/document/' + DOCUMENT_ID;
let origin = '';

async function openPage(browser) {
  const page = await browser.newPage({viewport: {width: 1100, height: 820}, locale: 'en-US'});
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const state = await installMock(page);
  await page.goto(origin + '/#ambient/a1');
  await page.locator('.assistant-composer textarea').waitFor();
  return {page, state, errors};
}

async function closePage(page, errors, state) {
  try {
    assert.deepEqual(errors, [], 'the page had no uncaught errors');
    assert.deepEqual(state.unexpected, [], 'no unexpected API requests were made');
  } finally {
    await page.close();
  }
}

async function scenarioSelectAndSend(browser) {
  const {page, state, errors} = await openPage(browser);
  try {
    const composer = page.locator('.assistant-composer');
    const input = composer.getByRole('textbox', {name: 'Message'});
    const send = composer.getByRole('button', {name: 'Send'});
    const attach = composer.getByRole('button', {name: 'Attach files'});
    assert.equal(await send.isDisabled(), true);

    // The composer chooses files through its attach button; the picker accepts more than one file.
    const chooserPromise = page.waitForEvent('filechooser');
    await attach.click();
    const chooser = await chooserPromise;
    assert.equal(chooser.isMultiple(), true);
    await chooser.setFiles([
      {name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes')},
      {name: 'plot.png', mimeType: 'image/png', buffer: Buffer.from('image')},
    ]);
    await until(() => state.uploads.length === 2, 'two selected files to upload');
    await until(async () => await composer.locator('.ambient-upload').count() === 0
      && await composer.locator('.ambient-attachment-open').count() === 2, 'two uploaded attachment chips');
    assert.deepEqual((await composer.locator('.ambient-attachment-open').allTextContents()).map(text => text.trim()).sort(),
      ['notes.txt', 'plot.png']);
    assert.ok(state.uploads.every(item => item.confirmed === false), 'normal files need no confirmation');
    assert.equal(state.uploaded.length, 2);
    assert.notEqual(state.uploaded[0].id, state.uploaded[0].revisionId, 'the mock separates catalog and revision IDs');

    // An internal link and uploaded files sit together as attachments.
    await input.fill('See ');
    await pasteText(input, origin + '/#artifacts/document/' + DOCUMENT_ID + ' and tell me.');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 3,
      'the pasted document alongside the uploads');
    await composer.locator('.ambient-attachment-open').filter({hasText: 'Roadmap'}).waitFor();
    assert.equal(await input.inputValue(), 'See  and tell me.');
    await input.fill('Check this plan');
    await shot(page, 'ambient-upload-selected-and-link');

    await send.click();
    await until(() => state.sends.length === 1, 'the mixed message to be sent');
    const sent = state.sends[0];
    assert.equal(sent.assistant, 'a1');
    assert.equal(sent.payload.text, 'Check this plan');
    assert.equal(sent.payload.artifacts.length, 3);
    assert.deepEqual(sent.payload.artifacts.find(item => item.kind === 'document'),
      {kind: 'document', id: DOCUMENT_ID});
    for (const upload of state.uploaded) {
      assert.deepEqual(sent.payload.artifacts.find(item => item.kind === 'file' && item.id === upload.revisionId),
        {kind: 'file', id: upload.revisionId});
    }
    assert.ok(sent.payload.artifacts.every(item => !item.id.startsWith('catalog-')),
      'the message names the uploaded revisions, not the catalog records');
    await until(async () => await composer.locator('.ambient-attachments').count() === 0,
      'the sent attachments to leave the composer');
    assert.equal(await input.inputValue(), '');
    await until(async () => await page.locator('.assistant-message.user-message .ambient-artifact').count() === 3,
      'the sent message to show its three artifact cards');

    // A file can be the message itself.
    assert.equal(await send.isDisabled(), true);
    await composer.locator('input[type=file]').setInputFiles({name: 'only.txt', mimeType: 'text/plain', buffer: Buffer.from('only')});
    await until(() => state.uploads.length === 3, 'the attachment-only file to upload');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 1,
      'the attachment-only chip');
    assert.equal(await input.inputValue(), '');
    assert.equal(await send.isDisabled(), false, 'an attachment alone can be sent');
    await send.click();
    await until(() => state.sends.length === 2, 'the attachment-only message to be sent');
    assert.deepEqual(state.sends[1].payload, {text: '', artifacts: [{kind: 'file', id: state.uploaded[2].revisionId}]});
    await until(async () => await composer.locator('.ambient-attachments').count() === 0,
      'the attachment-only chip to clear');
    console.log('PASS select, mixed link + files, attachment-only send');
  } finally {
    await closePage(page, errors, state);
  }
}

async function scenarioDragAndPaste(browser) {
  const {page, state, errors} = await openPage(browser);
  try {
    const composer = page.locator('.assistant-composer');
    const input = composer.getByRole('textbox', {name: 'Message'});
    const send = composer.getByRole('button', {name: 'Send'});
    const dragged = await page.evaluate(() => {
      const data = new DataTransfer();
      data.items.add(new File(['dropped'], 'dropped.md', {type: 'text/markdown'}));
      const zone = document.querySelector('.assistant-composer');
      const over = new DragEvent('dragover', {dataTransfer: data, bubbles: true, cancelable: true});
      zone.dispatchEvent(over);
      const drop = new DragEvent('drop', {dataTransfer: data, bubbles: true, cancelable: true});
      zone.dispatchEvent(drop);
      return {over: over.defaultPrevented, drop: drop.defaultPrevented};
    });
    assert.deepEqual(dragged, {over: true, drop: true});
    await until(() => state.uploads.length === 1 && state.uploads[0].name === 'dropped.md',
      'the dropped file to upload');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 1,
      'the dropped file chip');
    assert.ok((await composer.locator('.ambient-attachment-open').innerText()).includes('dropped.md'));

    const imagePrevented = await input.evaluate(field => {
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'clip.png', {type: 'image/png'}));
      const event = new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true});
      field.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(imagePrevented, true, 'a pasted image is taken from the clipboard instead of inserting text');
    await until(() => state.uploads.length === 2 && state.uploads[1].name === 'clip.png',
      'the pasted image to upload');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 2,
      'the pasted image chip');

    const textAndFilePrevented = await input.evaluate(field => {
      const data = new DataTransfer();
      data.setData('text/plain', 'from clipboard ');
      data.items.add(new File(['pdf bytes'], 'brief.pdf', {type: 'application/pdf'}));
      const event = new ClipboardEvent('paste', {clipboardData: data, bubbles: true, cancelable: true});
      field.dispatchEvent(event);
      return event.defaultPrevented;
    });
    assert.equal(textAndFilePrevented, false, 'ordinary pasted text stays with the browser');
    await until(() => state.uploads.length === 3 && state.uploads[2].name === 'brief.pdf',
      'the pasted file to upload');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 3,
      'the pasted file chip');
    assert.deepEqual((await composer.locator('.ambient-attachment-open').allTextContents()).map(text => text.trim()).sort(),
      ['brief.pdf', 'clip.png', 'dropped.md']);
    assert.equal(await input.inputValue(), '');
    await shot(page, 'ambient-upload-drag-paste');

    // Removing an uploaded attachment frees it without calling the service again.
    await composer.getByRole('button', {name: 'Remove dropped.md'}).click();
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 2,
      'the removed dragged file to leave the composer');
    const expected = state.uploaded.filter(file => file.name !== 'dropped.md').map(file => file.revisionId).sort();
    await send.click();
    await until(() => state.sends.length === 1, 'the drag-and-paste attachments to be sent');
    assert.equal(state.sends[0].payload.text, '');
    assert.deepEqual(state.sends[0].payload.artifacts.map(item => item.id).sort(), expected);
    assert.deepEqual(state.sends[0].payload.artifacts.map(item => item.kind), ['file', 'file']);
    console.log('PASS drag and drop, pasted image and file, removing one attachment');
  } finally {
    await closePage(page, errors, state);
  }
}

async function scenarioLargeFileConfirmation(browser) {
  const {page, state, errors} = await openPage(browser);
  try {
    const composer = page.locator('.assistant-composer');
    const send = composer.getByRole('button', {name: 'Send'});
    const dialog = page.getByRole('dialog', {name: 'Upload large files?'});

    // A file over 100 MiB is confirmed before any XHR starts. The File is given that size without carrying the bytes.
    await page.evaluate(() => {
      const file = new File(['x'], 'prelarge.bin', {type: 'application/octet-stream'});
      Object.defineProperty(file, 'size', {value: 100 * 1024 * 1024 + 1});
      const data = new DataTransfer();
      data.items.add(file);
      const zone = document.querySelector('.assistant-composer');
      zone.dispatchEvent(new DragEvent('dragover', {dataTransfer: data, bubbles: true, cancelable: true}));
      zone.dispatchEvent(new DragEvent('drop', {dataTransfer: data, bubbles: true, cancelable: true}));
    });
    await dialog.waitFor({state: 'visible'});
    assert.match(await dialog.innerText(), /prelarge\.bin/);
    await delay(150);
    assert.equal(state.uploads.length, 0, 'no XHR starts before a large file is confirmed');
    assert.equal(await send.isDisabled(), true);
    await shot(page, 'ambient-upload-large-confirmation');
    await dialog.getByRole('button', {name: 'Cancel'}).click();
    await dialog.waitFor({state: 'hidden'});
    assert.equal(state.uploads.length, 0, 'cancelling keeps the large file off the network');
    assert.equal(await composer.locator('.ambient-attachment').count(), 0);

    // The 428 response from a service that asks for itself still shows the same confirmation and retries confirmed.
    await composer.locator('input[type=file]').setInputFiles({name: 'large.bin', mimeType: 'application/octet-stream', buffer: Buffer.from('x')});
    await until(() => state.uploads.length === 1, 'the too-large request to get its 428');
    assert.equal(state.uploads[0].confirmed, false);
    await dialog.waitFor({state: 'visible'});
    assert.match(await dialog.innerText(), /large\.bin/);
    await dialog.getByRole('button', {name: 'Upload files'}).click();
    await until(() => state.uploads.length === 2, 'the confirmed retry after 428');
    assert.equal(state.uploads[1].confirmed, true);
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 1,
      'the confirmed large file chip');
    const uploaded = state.uploaded[0];
    assert.equal(uploaded.name, 'large.bin');
    await send.click();
    await until(() => state.sends.length === 1, 'the confirmed large file message');
    assert.deepEqual(state.sends[0].payload, {text: '', artifacts: [{kind: 'file', id: uploaded.revisionId}]});
    console.log('PASS large file confirmation before XHR and 428 fallback');
  } finally {
    await closePage(page, errors, state);
  }
}

async function scenarioFailureRecovery(browser) {
  const {page, state, errors} = await openPage(browser);
  try {
    const composer = page.locator('.assistant-composer');
    const input = composer.getByRole('textbox', {name: 'Message'});
    const send = composer.getByRole('button', {name: 'Send'});
    state.failUpload.set('flaky.txt', 1);
    await composer.locator('input[type=file]').setInputFiles({
      name: 'flaky.txt', mimeType: 'text/plain', buffer: Buffer.from('retry me'),
    });
    await until(() => state.uploads.length === 1, 'the upload that fails once');
    const failed = composer.locator('.ambient-upload');
    await until(async () => await failed.count() === 1 && await failed.locator('.ambient-upload-error').count() === 1,
      'the failed upload to show its error');
    const uploadFailure = await failed.locator('.ambient-upload-error').innerText();
    assert.match(uploadFailure, /Could not upload flaky\.txt\./);
    assert.match(uploadFailure, /Temporary upload failure\./);
    await input.fill('retry me');
    assert.equal(await send.isDisabled(), true, 'a failed upload keeps the message from being sent');
    await shot(page, 'ambient-upload-failed');
    await composer.getByRole('button', {name: 'Try again: flaky.txt'}).click();
    await until(() => state.uploads.length === 2, 'the retried upload');
    await until(async () => await composer.locator('.ambient-upload').count() === 0
      && await composer.locator('.ambient-attachment-open').count() === 1, 'the retried upload to succeed');
    assert.equal(await input.inputValue(), 'retry me');
    assert.equal(await send.isDisabled(), false);

    // A failed send keeps the uploaded file and the draft for another try.
    state.failSend = 1;
    await send.click();
    await until(() => state.sends.length === 1, 'the message whose send fails once');
    await until(async () => await composer.getByRole('alert').count() === 1, 'the send failure alert');
    assert.match(await composer.getByRole('alert').innerText(), /Temporary send failure\./);
    assert.equal(await input.inputValue(), 'retry me');
    assert.equal(await composer.locator('.ambient-attachment-open').count(), 1);
    await until(async () => await send.isDisabled() === false, 'the failed send to release the composer');
    await send.click();
    await until(() => state.sends.length === 2, 'the send retried with the same draft and file');
    assert.deepEqual(state.sends[1].payload, state.sends[0].payload);
    assert.deepEqual(state.sends[1].payload, {text: 'retry me', artifacts: [{kind: 'file', id: state.uploaded[0].revisionId}]});
    await until(async () => await input.inputValue() === ''
      && await composer.locator('.ambient-attachment').count() === 0, 'the retried send to clear the composer');

    // A failed upload can also be removed, which lets the rest of the draft be sent.
    state.failUpload.set('bad.txt', 1);
    await input.fill('never sent');
    await composer.locator('input[type=file]').setInputFiles({
      name: 'bad.txt', mimeType: 'text/plain', buffer: Buffer.from('bad'),
    });
    await until(() => state.uploads.length === 3, 'the upload to remove after its failure');
    await until(async () => await composer.locator('.ambient-upload .ambient-upload-error').count() === 1,
      'the failed upload before removal');
    assert.equal(await send.isDisabled(), true);
    await composer.getByRole('button', {name: 'Remove bad.txt'}).click();
    await until(async () => await composer.locator('.ambient-upload').count() === 0,
      'the failed upload to be removed');
    assert.equal(await composer.locator('.ambient-attachment').count(), 0);
    assert.equal(await send.isDisabled(), false);
    console.log('PASS upload retry, failed send recovery, removing a failed upload');
  } finally {
    await closePage(page, errors, state);
  }
}

async function scenarioAssistantIsolation(browser) {
  const {page, state, errors} = await openPage(browser);
  try {
    const composer = page.locator('.assistant-composer');
    const input = composer.getByRole('textbox', {name: 'Message'});
    const send = composer.getByRole('button', {name: 'Send'});
    const ben = page.locator('.assistant-link').filter({hasText: 'Ben'});
    const ava = page.locator('.assistant-link').filter({hasText: 'Ava'});

    // An upload started for one assistant is aborted and dropped when the visit leaves that assistant.
    state.holdUploadName = 'slow.txt';
    state.uploadGate = gate();
    await composer.locator('input[type=file]').setInputFiles({
      name: 'slow.txt', mimeType: 'text/plain', buffer: Buffer.from('slow'),
    });
    await until(() => state.uploads.length === 1, 'the held upload to start');
    assert.equal(await composer.locator('.ambient-upload').count(), 1);
    await ben.click();
    await page.locator('textarea[placeholder="Message Ben"]').waitFor();
    await until(async () => await composer.locator('.ambient-attachment').count() === 0,
      'the upload chip to clear when the assistant changes');
    assert.equal(await input.inputValue(), '');
    assert.equal(await send.isDisabled(), true);
    state.allowLostResponses = true;
    state.uploadGate.resolve();
    await until(() => state.uploaded.length === 1, 'the released upload to be answered after the switch');
    await delay(200);
    assert.equal(await composer.locator('.ambient-attachment').count(), 0,
      'the response of the previous assistant does not attach to the new one');
    assert.equal(await composer.getByRole('alert').count(), 0);
    await ava.click();
    await page.locator('textarea[placeholder="Message Ava"]').waitFor();
    await delay(100);
    assert.equal(await composer.locator('.ambient-attachment').count(), 0,
      'returning to the first assistant does not restore the aborted upload');
    state.holdUploadName = null;
    state.uploadGate = null;
    state.allowLostResponses = false;

    // A send that finishes after the user left and came back must not clear a newer draft of the same assistant.
    state.holdSendAssistant = 'a1';
    state.sendGate = gate();
    await input.fill('first draft');
    await send.click();
    await until(() => state.sends.length === 1, 'the held send to start');
    await ben.click();
    await page.locator('textarea[placeholder="Message Ben"]').waitFor();
    assert.equal(await input.inputValue(), '');
    assert.equal(await composer.getByRole('alert').count(), 0);
    await ava.click();
    await page.locator('textarea[placeholder="Message Ava"]').waitFor();
    await input.fill('fresh draft');
    state.sendGate.resolve();
    await until(async () => await send.isDisabled() === false, 'the old send to finish and release the composer');
    assert.equal(await input.inputValue(), 'fresh draft', 'the old send does not clear the newer draft');
    assert.equal(state.messages.a2.length, 0);
    assert.equal(state.messages.a1[0].text, 'first draft');
    console.log('PASS assistant switch aborts upload and stale send does not clobber a newer draft');
  } finally {
    await closePage(page, errors, state);
  }
}

async function scenarioAttachmentLimit(browser) {
  const {page, state, errors} = await openPage(browser);
  try {
    const composer = page.locator('.assistant-composer');
    const input = composer.getByRole('textbox', {name: 'Message'});
    const send = composer.getByRole('button', {name: 'Send'});
    const fileInput = composer.locator('input[type=file]');
    const files = Array.from({length: 9}, (_, index) => ({
      name: 'limit-' + (index + 1) + '.txt', mimeType: 'text/plain', buffer: Buffer.from('file ' + index),
    }));
    await fileInput.setInputFiles(files);
    await until(() => state.uploads.length === 8, 'only the first eight of nine chosen files to upload');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 8,
      'eight uploaded attachment chips');
    assert.deepEqual(state.uploads.map(item => item.name).sort(), files.slice(0, 8).map(file => file.name).sort());
    assert.equal(await composer.locator('.ambient-upload').count(), 0);
    assert.match(await composer.getByRole('alert').innerText(), /up to 8 files or links/);
    assert.equal(await send.isDisabled(), false, 'attachment-only is allowed at the limit');

    // A ninth attachment while full is refused without an upload request.
    await fileInput.setInputFiles({name: 'limit-extra.txt', mimeType: 'text/plain', buffer: Buffer.from('extra')});
    await delay(100);
    assert.equal(state.uploads.length, 8);
    assert.equal(await composer.locator('.ambient-attachment-open').count(), 8);

    // Removing one frees a slot for a new file.
    await composer.getByRole('button', {name: 'Remove limit-1.txt'}).click();
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 7,
      'seven attachments after removal');
    assert.equal(await composer.getByRole('alert').count(), 0);
    await fileInput.setInputFiles({name: 'limit-fill.txt', mimeType: 'text/plain', buffer: Buffer.from('fill')});
    await until(() => state.uploads.length === 9, 'the freed slot to accept one more file');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 8,
      'eight attachments after filling the freed slot');
    const firstBatch = state.uploaded.filter(file => file.name !== 'limit-1.txt');
    assert.equal(firstBatch.length, 8);
    await send.click();
    await until(() => state.sends.length === 1, 'the eight-file message');
    assert.equal(state.sends[0].payload.text, '');
    assert.deepEqual(state.sends[0].payload.artifacts.map(item => item.id).sort(),
      firstBatch.map(file => file.revisionId).sort());
    await until(async () => await composer.locator('.ambient-attachment').count() === 0,
      'the eight attachment chips to clear');

    // Files and links share the same limit.
    await pasteText(input, origin + '/#artifacts/document/' + DOCUMENT_ID);
    await composer.locator('.ambient-attachment-open').filter({hasText: 'Roadmap'}).waitFor();
    assert.equal(await composer.locator('.ambient-attachment-open').count(), 1);
    const mixed = Array.from({length: 8}, (_, index) => ({
      name: 'mix-' + (index + 1) + '.txt', mimeType: 'text/plain', buffer: Buffer.from('mix ' + index),
    }));
    await fileInput.setInputFiles(mixed);
    await until(() => state.uploads.length === 16, 'only seven more files beside the linked document');
    await until(async () => await composer.locator('.ambient-attachment-open').count() === 8,
      'one linked document and seven uploaded files');
    assert.ok(state.uploads.some(item => item.name === 'mix-7.txt'));
    assert.ok(!state.uploads.some(item => item.name === 'mix-8.txt'));
    assert.match(await composer.getByRole('alert').innerText(), /up to 8 files or links/);
    await shot(page, 'ambient-upload-limit-eight');
    await send.click();
    await until(() => state.sends.length === 2, 'the mixed eight-attachment message');
    const mixedPayload = state.sends[1].payload;
    assert.equal(mixedPayload.artifacts.length, 8);
    assert.deepEqual(mixedPayload.artifacts.find(item => item.kind === 'document'),
      {kind: 'document', id: DOCUMENT_ID});
    const mixedUploaded = state.uploaded.filter(file => file.name.startsWith('mix-') && file.name !== 'mix-8.txt');
    assert.equal(mixedUploaded.length, 7);
    assert.deepEqual(mixedPayload.artifacts.filter(item => item.kind === 'file').map(item => item.id).sort(),
      mixedUploaded.map(file => file.revisionId).sort());
    console.log('PASS attachment limit eight, mixed files and links, freeing a slot');
  } finally {
    await closePage(page, errors, state);
  }
}

async function main() {
  const bundle = await compilePortal();
  const data = JSON.stringify({devices: []}).replace(/</g, '\\u003c');
  const html = '<!doctype html><html lang="en" class="agent-theme"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Fairy</title>' +
    '<style>' + bundle.css + '</style></head><body><div id="portal"></div>' +
    '<script id="portal-data" type="application/json">' + data + '</script>' +
    '<script type="module" src="/__portal/shell.js"></script></body></html>';
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/') {
      response.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
      response.end(html);
      return;
    }
    if (path === '/__portal/shell.js') {
      response.writeHead(200, {'content-type': 'application/javascript; charset=utf-8'});
      response.end(bundle.script);
      return;
    }
    const prefix = '/__portal/chunks/';
    const chunk = path.startsWith(prefix) ? bundle.modules[decodeURIComponent(path.slice(prefix.length))] : undefined;
    if (chunk) {
      response.writeHead(200, {'content-type': 'application/javascript; charset=utf-8'});
      response.end(chunk);
      return;
    }
    if (path === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  origin = 'http://127.0.0.1:' + port;
  let browser;
  try {
    browser = await chromium.launch({headless: true, ...(process.env.PLAYWRIGHT_CHANNEL ? {channel: process.env.PLAYWRIGHT_CHANNEL} : {})});
    await scenarioSelectAndSend(browser);
    await scenarioDragAndPaste(browser);
    await scenarioLargeFileConfirmation(browser);
    await scenarioFailureRecovery(browser);
    await scenarioAssistantIsolation(browser);
    await scenarioAttachmentLimit(browser);
    console.log('All Ambient file upload UI checks passed on ' + origin);
  } finally {
    if (browser) await browser.close();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

await main();

