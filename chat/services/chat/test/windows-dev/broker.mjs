// Local smoke only: the real scheduler and Docker backend, without access to a Docker socket.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { mkdir, realpath, readFile, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { createDockerBackend } from "../../executor/docker-backend.mjs";
import { createScheduler } from "../../executor/scheduler.mjs";
import { startExecutorServer } from "../../executor/broker.mjs";

import { upload, reuse } from "./commands.mjs";
const commands = new Set([upload, reuse]);
const docker = ["--context", "desktop-linux"];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

// Keep production flags, including read-only input and seccomp. Translate only our three paths.
function invoke(args, { stdin, timeoutMs, maxStreamBytes, maxOutputBytes, signal }) {
  if (stdin !== undefined) assert(commands.has(stdin));
  const cmd = args.map(arg => arg.replace(/^type=bind,src=([^,]+),/, (_, path) =>
    `type=bind,src=${execFileSync("wslpath", ["-w", path], { encoding:"utf8" }).trim()},`));
  return new Promise(resolve => {
    const proc = execFile("docker.exe", [...docker,...cmd],
      { timeout:timeoutMs, maxBuffer:maxStreamBytes, signal, killSignal:"SIGKILL", encoding:"utf8" },
      (error, stdout, stderr) => {
        if (error) console.error("Docker", args[0], args[1], error.code, stderr.slice(0,350));
        resolve({ code:error ? error.code : 0, interrupted:signal?.aborted ? "cancelled" : error?.killed ? "timed_out" : null,
          stdout:stdout.slice(0,maxOutputBytes), stderr:stderr.slice(0,maxOutputBytes),
          stdoutTruncated:stdout.length>maxOutputBytes, stderrTruncated:stderr.length>maxOutputBytes });
      });
    proc.stdin.on("error", () => {});
    proc.stdin.end(stdin);
  });
}

export async function broker(root, home, imageId, port) {
  assert.equal(await realpath(root),root);
  const inputRoot = join(root,"inputs");
  const slot = { id:"smoke", uid:20001, root:join(root,"slot") };
  const slots = [slot];
  const paths = (generation, operation) => ({input:join(inputRoot,generation,"input"),
    work:join(slot.root,"work"), output:join(slot.root,"ops",operation,"out")});
  const runs = [];
  const instanceId = "dev-" + randomUUID();
  const backend = createDockerBackend({ inputRoot, slots, imageId, instanceId, cpuSet:"0",
    async verifyMounts({mounts,generationId,operationId}) {
      assert.deepEqual(mounts,paths(generationId,operationId));
      for(const path of Object.values(mounts)) {
        assert.equal(await realpath(path),path);
        assert((await lstat(path)).isDirectory());
      }
      return true;
    },
  }, invoke);
  await backend.assertReady();
  const storage = {
    async provision(generation) {
      const { input, work } = paths(generation,"pending");
      await mkdir(input,{recursive:true});
      await mkdir(slot.root);
      await mkdir(work);
    },
    async teardown() { /* One generation only; launch cleanup owns the temporary tree. */ },
    async input(generation, _, alias, bytes, stream, signal) {
      assert.equal(alias,"sample.bin");assert(bytes<=1024*1024);
      const data = [];
      for await (const part of stream) { signal.throwIfAborted(); data.push(part); }
      const body=Buffer.concat(data);assert.equal(body.length,bytes);
      await writeFile(join(paths(generation,"pending").input,alias),body,{flag:"wx"});
      return {bytes,sha256:hash(body)};
    },
    async prepareRun(generation, _, operation) {
      const mounts=paths(generation,operation);
      await mkdir(mounts.output,{recursive:true});
      return mounts;
    },
    async recordOutputs(generation, _, operation, names) {
      assert.equal(names.length,1);
      const [name]=names;assert.match(name,/^executor-(smoke|reuse)[.]txt$/);
      const path=join(paths(generation,operation).output,name);
      assert((await lstat(path)).isFile());
      const data=await readFile(path);assert.match(data.toString(),/^[a-f0-9]{64}\n$/);
      return [{name,bytes:data.length,sha256:hash(data)}];
    },
    async openOutput(generation, _, operation, name, bytes) {
      return {bytes,stream:createReadStream(join(paths(generation,operation).output,name))};
    },
  };
  const scheduler=await createScheduler({dbPath:join(home,"scheduler.sqlite"),slots,storage,
    backend:{async run(request){
      assert(commands.has(request.command));
      const event=await backend.run(request);
      runs.push({status:event.status,exit:event.exitCode,clean:event.cleanupConfirmed});
      console.log("Task",runs.at(-1));
      return event;
    }},
  });
  // Same mutually authenticated wire as the guest, not a VMM or a quota-disk test.
  const listen={host:"127.0.0.1",port,caFile:join(home,"ca.pem"),certFile:join(home,"server.pem"),
    keyFile:join(home,"server.key"),clientFingerprint256:new X509Certificate(readFileSync(join(home,"chat.pem"))).fingerprint256};
  const server=await startExecutorServer({backend:"vmm", listen, scheduler, checkReady:()=>backend.assertReady()});
  return {runs,async close(){
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    await scheduler.close();
    const ids=execFileSync("docker.exe",[...docker,"ps","-aq","--filter",`label=app.chat.executor.instance=${instanceId}`],{encoding:"utf8"});
    assert.equal(ids.trim(),"", "Task cleanup not confirmed: "+instanceId);
  }};
}
