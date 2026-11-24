/** Checks every recorded loan against public chains, as the /verify page does. Needs no keys or accounts.
 * `prove` records where each Zcash transaction sits, from Tatum (keyless works, slowly). Run it once per results folder. */
import {readdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {loanChecks,merkleBranch,merkleRoot,parseInclusions,parseLoanRecord,relayCheck,runCheck,zcashTransactions,type Check,type Inclusion,type LoanRecord} from '../packages/model/public-evidence';
import {publicChains} from '../packages/model/public-chains';
import {tatumRpc} from '../packages/verification/anchor-evidence';
const results=resolve(import.meta.dirname,'../docs/results');

async function folders(){
 const out:{dir:string;records:LoanRecord[];proofs:Inclusion[]}[]=[];
 for(const name of (await readdir(results,{withFileTypes:true})).filter(d=>d.isDirectory()).map(d=>d.name).sort()){
  const dir=join(results,name),files=(await readdir(dir)).filter(f=>/^acceptance-[a-z0-9-]+\.json$/.test(f)).sort();
  if(!files.length)continue;
  const records=await Promise.all(files.map(async f=>parseLoanRecord(JSON.parse(await readFile(join(dir,f),'utf8')))));
  const proofs=await readFile(join(dir,'zcash-proofs.json'),'utf8').then(t=>parseInclusions(JSON.parse(t)),()=>[]);
  out.push({dir,records,proofs});
 }
 return out;
}

async function prove(){
 for(const {dir,records,proofs} of await folders()){
  const signal=AbortSignal.timeout(30*60_000),found=[...proofs];
  for(const {txid} of records.flatMap(zcashTransactions)){
   if(found.some(p=>p.txid===txid))continue;
   const tx=await tatumRpc('getrawtransaction',[txid,1],signal) as {blockhash:string;height:number};
   const block=await tatumRpc('getblock',[tx.blockhash,1],signal) as {tx:string[];merkleroot:string;height:number};
   const index=block.tx.indexOf(txid),p={txid,block:tx.blockhash,height:block.height,index,branch:merkleBranch(block.tx,index)};
   if(index<0||merkleRoot(p)!==block.merkleroot)throw new Error(`Inclusion of ${txid} doesn’t reproduce its block’s root`);
   found.push(p);console.log(`${txid.slice(0,12)}… block ${block.height}`);
  }
  await writeFile(join(dir,'zcash-proofs.json'),JSON.stringify(parseInclusions(found),null,1)+'\n');
 }
}

async function check(){
 const reader=publicChains(),mark={pass:'✓',fail:'✗',unavailable:'?'} as const,tally={pass:0,fail:0,unavailable:0};
 const show=async(c:Check)=>{const r=await runCheck(c,reader);tally[r.state]++;console.log(`  ${mark[r.state]} ${c.title}. ${r.detail}`);};
 console.log('Zcash relay');await show(relayCheck);
 for(const {records,proofs} of await folders())for(const r of records){
  console.log(`\n${r.scenario} (loan ${r.loan.slice(0,8)})`);
  // In order and one loan at a time, which keeps public endpoints from rate-limiting the run.
  for(const c of loanChecks(r,proofs))await show(c);
 }
 console.log(`\n${tally.pass} passed, ${tally.fail} failed, ${tally.unavailable} couldn’t be checked.`);
 process.exitCode=tally.fail?1:tally.unavailable?2:0;
}

const command=process.argv[2]??'check';
void (command==='prove'?prove():command==='check'?check():Promise.reject(new Error('Use: verify [check|prove]'))).catch(e=>{console.error(e instanceof Error?e.message:'Verification stopped');process.exitCode=2;});
