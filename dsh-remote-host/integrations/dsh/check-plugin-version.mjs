import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

const previous=process.env.PREVIOUS_COMMIT;
const component=new URL('../../',import.meta.url);
const plugin='./integrations/dsh/plugin';
const version=JSON.parse(readFileSync(new URL('./plugin/package.json', import.meta.url),'utf8')).version;
const stableVersion=/^\d+\.\d+\.\d+$/;
if(!stableVersion.test(version))throw Error('The Desktop plugin must use a stable numeric version.');
if(!previous||/^0+$/.test(previous))process.exit(0);

const git=(...args)=>execFileSync('git',args,{cwd:component,encoding:'utf8'}).trim();
if(git('rev-parse',previous+':'+plugin)===git('rev-parse','HEAD:'+plugin))process.exit(0);

const oldVersion=JSON.parse(git('show',previous+':'+plugin+'/package.json')).version;
const old=oldVersion.split('.').map(Number);
const next=version.split('.').map(Number);
const changed=next.findIndex((part,index)=>part!==old[index]);
if(changed<0||next[changed]<old[changed])throw Error('Increase '+plugin+'/package.json version when publishing Desktop plugin changes.');
