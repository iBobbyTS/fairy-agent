// Windows + WSL development process, not a production profile.
import assert from "node:assert/strict";
import {spawn, execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdir, readFile, writeFile, symlink, mkdtemp, realpath, rm} from "node:fs/promises";
import {join, resolve} from "node:path";
import {broker} from "./broker.mjs";

const [mode, build, vendor, mounts, image] = process.argv.slice(2);
assert(["smoke","start","debug"].includes(mode));
const host = "127.0.0.1";
const port = mode === "smoke" ? 18783 : 18781;
const origin = `http://${host}:${port}`;
const service = resolve(import.meta.dirname, "../..");
const packages = resolve(service,"../../node_modules");
const work = await realpath(process.env.TMPDIR);
const home = await mkdtemp(join(work,"local-"));
const profile = join(home,"profiles/agent-chat");
const fixture = join(import.meta.dirname,"model.mjs");
const model = "deepseek-flash", provider="deepseek-official", id=`${provider}:${model}`;
const childEnv = {PATH:process.env.PATH,LANG:"C.UTF-8",HOME:home,TMPDIR:home,DSH_HOME:home,
  DSH_PERMISSION_MODE:"read-only", CHAT_BIND:host, CHAT_HTTP_PORT:String(port),
  CHAT_HISTORY_EMBEDDING_ENABLED:"0",CHAT_FILE_EMBEDDING_ENABLED:"0",CHAT_MODEL_PROVIDER:provider,
  CHAT_MODEL_PROJECTION:join(home,"models.json"),FAIRY_DEV_SMOKE:mode==="smoke"?"1":"0",
  NODE_OPTIONS:`--import=${fixture} --import=${join(import.meta.dirname,"ready.mjs")}`};

function certificates() {
  const ssl = (...args) => execFileSync("openssl",args,{cwd:home,stdio:"pipe",timeout:10000});
  const key = ["-newkey","ec","-pkeyopt","ec_paramgen_curve:P-256","-nodes"];
  ssl("req","-new","-x509",...key,"-days","1","-subj","/CN=Fairy local test","-addext",
    "basicConstraints=critical,CA:TRUE","-keyout","ca.key","-out","ca.pem");
  for (const name of ["server","chat"]) {
    ssl("req","-new",...key,"-subj",`/CN=${name}`,"-addext","subjectAltName=IP:127.0.0.1",
      "-addext",`extendedKeyUsage=${name==="server"?"serverAuth":"clientAuth"}`,"-keyout",`${name}.key`,"-out",`${name}.csr`);
    ssl("x509","-req","-in",`${name}.csr`,"-CA","ca.pem","-CAkey","ca.key","-CAcreateserial",
      "-copy_extensions","copy","-days","1","-out",`${name}.pem`);
  }
}

let app, exited, engine, share, closing=false;
const stop = () => { closing=true; app?.kill("SIGTERM"); };
process.on("SIGTERM",stop);process.on("SIGINT",stop);
try {
  await mkdir(join(profile,"node_modules/@fairy"),{recursive:true});
  await symlink(join(build,"runtime/model-defaults"),join(profile,"node_modules/@fairy/chat-model-defaults"));
  await symlink(join(vendor,"dsh-codex"),join(profile,"node_modules/dsh-codex"));
  await symlink(join(packages,"@deepseek-ai"),join(profile,"node_modules/@deepseek-ai"));
  await writeFile(join(profile,"package.json"),await readFile(join(build,"runtime/chat-profile.json")));
  const patch = (await readFile(join(build,"runtime/chat.patch.yml"),"utf8"))
    .replaceAll("/app/dist/",`${build}/dist/`).replace("/run/fairy-models/codex-auth.json",join(home,"unused.json"));
  await writeFile(join(home,"chat.yml"),patch);
  await writeFile(childEnv.CHAT_MODEL_PROJECTION,JSON.stringify({revision:"local",catalog:{defaultModel:id,
    models:[{id,model,provider,name:"Fairy local fixture",efforts:[{id:"high",name:"High"}],defaultEffort:"high"}]},
    providers:{[provider]:{credentialRef:"DEEPSEEK_API_KEY",apiKey:"local-fixture-no-credential"}}}));
  if (mode==="smoke") {
    certificates();
    const directory = await realpath(mounts);
    assert(directory.startsWith("/mnt/") && directory.endsWith("/.agent-work/tmp"));
    share=await mkdtemp(join(directory,"fairy-executor-"));
    engine=await broker(share,home,image,18784);
    Object.assign(childEnv,{CHAT_EXEC_ENABLED:"1",CHAT_EXEC_BACKEND:"vmm",CHAT_EXEC_VMM_URL:"https://127.0.0.1:18784",
      CHAT_EXEC_VMM_CA_FILE:join(home,"ca.pem"),CHAT_EXEC_VMM_CERT_FILE:join(home,"chat.pem"),CHAT_EXEC_VMM_KEY_FILE:join(home,"chat.key")});
  }
  const inspect = mode==="debug"?["--inspect=127.0.0.1:9229"]:[];
  app=spawn(process.execPath,[...inspect,join(packages,"@deepseek-ai/dsh/lib/bin.js"),
    "--profile","agent-chat","--patch",join(home,"chat.yml")],{cwd:home,env:childEnv,stdio:["ignore","inherit","inherit","ipc"]});
  exited=once(app,"exit");
  const ready=once(app,"message",{signal:AbortSignal.timeout(45000)});
  const [event]=await Promise.race([ready,exited]);
  if(event!=="fairy-listening")throw Error("Chat did not start on the requested loopback port: "+event);
  const page=await fetch(origin);assert.equal(page.status,200);assert.match(await page.text(),/standalone[.]js/);
  console.log(`Fairy local fixture ready: ${origin} (Ctrl+C to stop; temporary data)`);
  if(mode==="smoke"){
    for(const script of ["browser.mjs","smoke.mjs"]) {
      const test=spawn(process.execPath,[join(import.meta.dirname,script)],{cwd:home,env:{
        PATH:process.env.PATH,HOME:home,TMPDIR:home,CHAT_EXEC_SMOKE_ORIGIN:origin,
        PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH},stdio:"inherit",timeout:120000});
      const [code]=await once(test,"exit");assert.equal(code,0,script);
    }
    assert.deepEqual(engine.runs,Array(2).fill({status:"exited",exit:0,clean:true}));
  }else{
    const [code]=await exited; if(!closing)assert.equal(code,0);
  }
}finally{
  if(app && app.exitCode===null && !app.signalCode){
    stop();const timer=setTimeout(()=>app.kill("SIGKILL"),8000);await exited;clearTimeout(timer);
  }
  await engine?.close();
  for(const dir of [share,home]) if(dir){
    assert.equal(await realpath(dir),dir);
    await rm(dir,{recursive:true});
  }
}
