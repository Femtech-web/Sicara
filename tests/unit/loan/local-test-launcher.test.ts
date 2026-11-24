import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {localTestOptions,managedLocalProcess} from '../../../packages/loan/local-test-launcher';
test('local launch defaults to read-only and never treats malformed names or extra flags as deposit authority',()=>{
 assert.deepEqual(localTestOptions([]),{name:'enrolled-browser-20261103',fresh:false,actions:false});
 assert.deepEqual(localTestOptions(['--new','my-test']),{name:'my-test',fresh:true,actions:true});
 assert.deepEqual(localTestOptions(['--resume','my-test']),{name:'my-test',fresh:false,actions:true});
 for(const args of [['--new'],['--public'],['../wallet'],['--new','my-test','--send'],['--resume','-bad']])assert.throws(()=>localTestOptions(args));
});

test('managed services also stop when their launcher is killed before cleanup can run',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-launcher-owner-')),pidFile=join(dir,'child-pid'),guardFile=join(dir,'guard-pid'),script=join(dir,'parent.mjs');let parent:ReturnType<typeof spawn>|undefined;
 const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch{return false;}};
 try{
  await writeFile(script,`import {managedLocalProcess} from ${JSON.stringify(resolve('packages/loan/local-test-launcher.ts'))};import {writeFileSync} from 'node:fs';const p=managedLocalProcess(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)",${JSON.stringify(pidFile)}],{cwd:process.cwd(),env:{PATH:process.env.PATH,NODE_ENV:'test'},stdio:'ignore'});writeFileSync(${JSON.stringify(guardFile)},String(p.child.pid));setInterval(()=>{},1000);`);
  parent=spawn(process.execPath,['--import','tsx',script],{cwd:process.cwd(),stdio:'ignore'});
  let childPid=0;for(let i=0;i<100;i++){try{childPid=Number(await readFile(pidFile,'utf8'));break;}catch{await new Promise(done=>setTimeout(done,50));}}
  assert.ok(childPid);assert.ok(alive(childPid));parent.kill('SIGKILL');
  for(let i=0;i<100&&alive(childPid);i++)await new Promise(done=>setTimeout(done,50));assert.equal(alive(childPid),false);
 }finally{parent?.kill('SIGKILL');for(const file of [pidFile,guardFile])try{const pid=Number(await readFile(file,'utf8'));if(pid>0&&alive(pid))process.kill(pid,'SIGKILL');}catch{/* Already closed. */}await rm(dir,{recursive:true,force:true});}
});
test('local launcher owns its child shutdown and repeated stop is idempotent',async()=>{
 const p=managedLocalProcess(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:process.cwd(),env:{PATH:process.env.PATH,NODE_ENV:'test'},stdio:'ignore'});
 await new Promise<void>((done,no)=>{p.child.once('spawn',done);p.child.once('error',no);});assert.ok(p.child.pid);
 await p.stop();await p.stop();assert.ok(p.child.exitCode!==null||p.child.signalCode!==null);
 assert.throws(()=>process.kill(p.child.pid!,0),{code:'ESRCH'});
});
