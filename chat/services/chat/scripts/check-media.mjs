// Mount read-only inside the documents image. Exercise the real offline parser, not a mocked tool response.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { createDocumentServer } from '/app/documents.mjs';

const socketPath = '/tmp/test-documents.sock';
const server = createDocumentServer();
server.listen(socketPath);
await once(server, 'listening');

async function sample(data, options) {
  const settings = Buffer.from(JSON.stringify({ action: 'media', ...options })).toString('base64url');
  const req = request({ socketPath, method: 'POST', path: '/document',
    headers: { 'content-length': data.length, 'x-document-options': settings } });
  req.end(data);
  const [res] = await once(req, 'response');
  assert.equal(res.statusCode, 200);
  const chunks = [];
  for await (const part of res) chunks.push(part);
  const value = JSON.parse(Buffer.concat(chunks).toString());
  assert.equal(value.error, undefined);
  return value;
}

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', ...args]);
try {
  const audio = ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '31', '-f', 'flac', 'pipe:1');
  const first = await sample(audio, { kind: 'audio' });
  assert.equal(first.nextSeconds, 30);
  const last = await sample(audio, { kind: 'audio', atSeconds: first.nextSeconds });
  assert.equal(last.nextSeconds, null);
  assert.equal(last.sampleSeconds, 1);
  assert.equal(last.transcript, '');
  ffmpeg('-f', 'lavfi', '-i', 'color=c=white:s=640x180:r=5:d=2', '-vf',
    'drawtext=fontfile=/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc:text=Sample 8254:fontsize=48:x=32:y=40',
    '-c:v', 'libx264', '/tmp/sample.mp4');
  const clip = readFileSync('/tmp/sample.mp4');
  const video = await sample(clip, { kind: 'video', atSeconds: 1, visual: true });
  const frame = Buffer.from(video.image, 'base64');
  assert.equal(frame.toString('hex', 0, 8), '89504e470d0a1a0a');
  const image = await sample(frame, { kind: 'image', visual: false });
  assert.match(image.frameText, /8254/);
  assert.equal(image.image, undefined);
  // Optionally mount a known speech recording and supply a phrase it contains.
  if (process.argv[2]) {
    const speech = await sample(readFileSync('/samples/speech.wav'), { kind: 'audio' });
    assert.ok(speech.transcript.toLowerCase().includes(process.argv[2].toLowerCase()));
  }
  console.log('Media samples passed.');
} finally {
  server.close();
}
