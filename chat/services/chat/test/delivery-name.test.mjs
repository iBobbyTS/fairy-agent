import { buffer } from 'node:stream/consumers';
import { createResourceCatalog } from '../dist/host/resource-catalog.mjs';
import assert from 'node:assert/strict';
import { LocalAttachmentStore } from '../../../packages/runtime/attachments.mjs';
import { createFiles } from '../dist/host/files.mjs';
import { checkOutputs, executionPublisher } from '../dist/host/execution-files.mjs';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';

test('execution display names survive reloading without changing immutable file paths',async t=>{
  const home=await mkdtemp(join(tmpdir(),'delivery-'));
  const store=new LocalAttachmentStore({home});
  const catalog = createResourceCatalog(':memory:');
  t.after(() => catalog.close());
  const open=()=>createFiles(join(home,'files'),store,catalog);
  const files=open();
  const publisher=executionPublisher(files,{revisions:()=>({files:[{}]}),replaceable() {}});
  const sample=Buffer.from('delivery sample');
  const server=createServer((req,res)=>open().serve(req,res,req.url.slice(1),false).catch(e=>{res.writeHead(e.status??500);res.end()}));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{server.close();await rm(home,{recursive:true,force:true})});
  for(const [title, data] of [['result.xlsx', sample], ['报告.xlsx', sample], ['错误清单.txt', Buffer.alloc(0)]]){
    const declaration = data.length ? {name:'result.xlsx',title} : {name:'errors.log',title,allow_empty:true};
    const signal = new AbortController().signal;
    if (!data.length) await checkOutputs([{declaration, title, bytes: data.length}], signal);
    const ref=await files.stageOutput(declaration.name,[data],signal);
    const saved=publisher.publish(ref,declaration,'chat','run_container');
    assert.equal(open().info(saved.id).name,title);
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/'+saved.id);
    assert.equal(res.status,200,title);
    assert.ok(res.headers.get('content-disposition').includes(encodeURIComponent(title)));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),data);
    assert.deepEqual(await buffer(open().stream(saved.id)),data);
  }
});
