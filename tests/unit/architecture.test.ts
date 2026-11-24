import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync,statSync} from 'node:fs';
import {dirname,join,normalize,relative} from 'node:path';

/** Each package may import only the layers below it. */
const allowed:Record<string,string[]>={
 shared:[],
 model:[],
 verification:['shared','model'],
 custody:['shared','model'],
 signing:['shared','verification','custody'],
 participant:['shared','verification','custody','signing'],
 loan:['shared','model','verification','custody','signing'],
};
const root=join(import.meta.dirname,'../..');
const spec=/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)['"]([^'"\n]+)['"]/gm;

function files(dir:string):string[]{
 return readdirSync(join(root,dir)).flatMap(name=>{const path=join(dir,name);return statSync(join(root,path)).isDirectory()?files(path):/\.(ts|tsx|mjs)$/.test(name)?[path]:[];});
}
function imports(file:string){
 return [...readFileSync(join(root,file),'utf8').matchAll(spec)].map(m=>m[1]).flatMap(s=>
  s.startsWith('@sicara/')?['packages/'+s.slice(8)]:s.startsWith('.')?[relative(root,normalize(join(root,dirname(file),s)))]:[]);
}
const area=(path:string)=>path.startsWith('packages/')?path.split('/')[1]:path.split('/')[0];

test('packages import only the layers below them',()=>{
 const found:string[]=[];
 for(const file of files('packages'))for(const target of imports(file)){
  const from=area(file),to=area(target);
  if(from!==to&&!allowed[from]?.includes(to))found.push(`${file} -> ${target}`);
 }
 assert.deepEqual(found,[]);
});

test('the product never depends on legacy code, tests or commands',()=>{
 const found:string[]=[];
 for(const file of [...files('packages'),...files('cli'),...files('src')])for(const target of imports(file)){
  const to=target.split('/')[0];
  if(['legacy','tests'].includes(to)||to==='cli'&&!file.startsWith('cli/'))found.push(`${file} -> ${target}`);
 }
 assert.deepEqual(found,[]);
});

test('the web app reaches the protocol only through the shared model',()=>{
 const found=files('src').flatMap(file=>imports(file).filter(t=>t.startsWith('packages/')&&!t.startsWith('packages/model/')).map(t=>`${file} -> ${t}`));
 assert.deepEqual(found,[]);
});

test('repository paths the native binary checks for still exist',()=>{
 const sources=readdirSync(join(root,'crates/sicara-native/src')).filter(n=>n.endsWith('.rs')).map(n=>readFileSync(join(root,'crates/sicara-native/src',n),'utf8'));
 const paths=[...new Set(sources.flatMap(s=>[...s.matchAll(/Path::new\("([^"]+)"\)/g)].map(m=>m[1])))].filter(p=>!p.startsWith('.local'));
 assert.ok(paths.length>0);
 assert.deepEqual(paths.filter(p=>!statSync(join(root,p),{throwIfNoEntry:false})),[]);
});
