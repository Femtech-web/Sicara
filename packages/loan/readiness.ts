/** The only way new-user deposits can open. Every gate rechecks the chains or a signature;
 * nothing here accepts a saved "passed" flag. Testnet only: not an audit or mainnet readiness. */
import {createPublicKey,verify} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {enrollmentContext,type Enrollment} from '../custody/enrollment';
import {seamRelay,tatumRpc} from '../verification/anchor-evidence';
const minedAnchorTrust='zec-rocks-with-second-operator-mined-anchor';
export const requiredDrills=['source-outage','signer-outage','conflicting-chain','lost-send-response','duplicate-request','restored-journal','reorg'] as const;
export type Drill={id:string;method:'live'|'simulated';passed:boolean;checks:{name:string;passed:boolean}[];ranAt:number};
export type Manifest={version:1;normal:string;default:string;backup:string;roster:{loan:string;enrollment:Enrollment;attestations:Attestation[]}};
export type Attestation={role:'client'|'cosigner'|'lender';administrator:string;host:string;signature:string};
export type Gate={id:string;passed:boolean;detail:string};
export type ReadinessDeps={zcashConfirmations:(txid:string)=>Promise<number>;sepoliaReceipt:(hash:string)=>Promise<{from:string;status:string}|null>;sourcesAgree:()=>Promise<boolean>};
export const attestationMessage=(loan:string,a:Omit<Attestation,'signature'>)=>JSON.stringify({scope:'sicara-operator-attestation-v1',loan,role:a.role,administrator:a.administrator,host:a.host});
type Journey={state:Record<string,unknown>;trust:unknown;report:Record<string,unknown>|null;borrower:string|null;lender:string|null;earlyRejection:Record<string,unknown>|null};
async function loadJourney(root:string,name:string):Promise<Journey|null>{
 const json=async(path:string)=>{try{return JSON.parse(await readFile(path,'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}};
 if(!/^[a-z0-9-]{1,48}$/.test(name))return null;
 const dir=join(root,'.local/loan-journeys',name),state=await json(join(dir,'state.json'));if(!state)return null;
 const live=join(root,'.local/isolated-live',String(state.session)),session=await json(join(live,'session.json'));
 return {state,trust:session?.trust,report:await json(join(live,'public/default-sepolia.json')),borrower:(await json(join(dir,'wallet-borrower.json')))?.address??null,lender:(await json(join(dir,'wallet-lender.json')))?.address??null,earlyRejection:await json(join(live,'public/default-early-rejection.json'))};
}
const fromUser=(j:Journey)=>j.state.setup==='user-enrollment'&&j.trust===minedAnchorTrust&&!!j.borrower&&!!j.lender&&j.borrower.toLowerCase()!==j.lender.toLowerCase();
async function sepoliaFrom(d:ReadinessDeps,j:Journey,key:string,from:string|null){const tx=(j.report?.transactions as Record<string,{hash?:string}>|undefined)?.[key];if(!tx?.hash||!from)return false;const r=await d.sepoliaReceipt(tx.hash);return r?.status==='success'&&r.from.toLowerCase()===from.toLowerCase();}
const zcashDeep=async(d:ReadinessDeps,txid:unknown)=>typeof txid==='string'&&/^[a-f0-9]{64}$/.test(txid)&&await d.zcashConfirmations(txid)>=10;
export async function readinessReport(root:string,d:ReadinessDeps):Promise<{ready:boolean;gates:Gate[]}>{
 let m:Manifest|null=null;try{m=JSON.parse(await readFile(join(root,'.local/readiness/manifest.json'),'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 const gates:Gate[]=[];const add=(id:string,passed:boolean,detail:string)=>gates.push({id,passed,detail});
 const operators=m?.roster?await checkOperators(root,m):'No separate operators recorded.';
 add('independent-operators',operators===null,operators??'Three different administrators on three different hosts signed with their enrolled identity. This records their statement; it cannot prove it.');
 const journeyGate=async(id:string,name:string|undefined,check:(j:Journey)=>Promise<string|null>)=>{
  const j=name?await loadJourney(root,name):null;if(!j){add(id,false,'No funded run recorded.');return;}
  if(!fromUser(j)){add(id,false,'That run was not a real participant setup with two user wallets and the enforced second source.');return;}
  let problem:string|null;try{problem=await check(j);}catch{problem='A Sepolia receipt for this run could not be read from any endpoint right now.';}
  add(id,problem===null,problem??`Verified on chain from ${name}.`);
 };
 await journeyGate('normal-loan',m?.normal,async j=>{
  if(j.state.phase!=='complete')return 'The loan has not completed.';
  if(!await zcashDeep(d,j.state.returnTxid))return 'The shielded return is not ten blocks deep.';
  if(!await sepoliaFrom(d,j,'supply',j.lender))return 'The supply did not come from the lender wallet.';
  if(!await sepoliaFrom(d,j,'repay',j.borrower))return 'The repayment did not come from the borrower wallet.';
  if(!await sepoliaFrom(d,j,'withdrawPrincipalAndInterest',j.lender))return 'The lender withdrawal is not on chain.';
  return null;
 });
 await journeyGate('unpaid-default',m?.default,async j=>{
  if(j.state.phase!=='claimed')return 'The lender claim has not completed.';
  if(!j.earlyRejection)return 'No record that Zcash refused the default before its maturity.';
  if(!await zcashDeep(d,j.state.claimTxid))return 'The lender claim is not ten blocks deep.';
  return null;
 });
 await journeyGate('backup-return',m?.backup,async j=>{
  if(!['returned','complete'].includes(String(j.state.phase)))return 'The backup return has not completed.';
  if(!await zcashDeep(d,j.state.refundTxid))return 'The backup refund is not ten blocks deep.';
  return null;
 });
 const drills=await Promise.all(requiredDrills.map(async id=>{try{return JSON.parse(await readFile(join(root,'.local/evidence/drills',`${id}.json`),'utf8')) as Drill;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}}));
 const failed=requiredDrills.filter((id,i)=>{const d=drills[i];return !d||d.id!==id||d.passed!==true||!Array.isArray(d.checks)||d.checks.length===0||d.checks.some(c=>c.passed!==true);}),simulated=requiredDrills.filter((_,i)=>drills[i]?.method==='simulated');
 add('failure-drills',failed.length===0,failed.length?`Not yet passed: ${failed.join(', ')}.`:`All drills passed. Their records come from this machine, so they are a statement rather than a chain fact.${simulated.length?` Simulated, not live: ${simulated.join(', ')}.`:''}`);
 const live=await d.sourcesAgree().catch(()=>false);add('live-sources',live,live?'zec.rocks, Tatum and the proof-of-work relay agree on a recent block.':'zec.rocks, Tatum and the proof-of-work relay could not be shown to agree right now.');
 return {ready:gates.every(g=>g.passed),gates};
}
export function checkStatements({loan,enrollment,attestations}:Manifest['roster']){
 if(!Array.isArray(attestations)||attestations.length!==3||enrollment?.loan!==loan)return 'Three operator statements are required.';
 for(const a of attestations){
  const who=enrollment.participants.find(p=>p.role===a.role);if(!who)return 'A statement names an unknown role.';
  const ok=verify(null,Buffer.from(attestationMessage(loan,a)),createPublicKey({key:Buffer.from(who.identity,'hex'),format:'der',type:'spki'}),Buffer.from(a.signature,'hex'));
  if(!ok)return `The ${a.role} statement is not signed by its enrolled identity.`;
 }
 const norm=(v:string)=>v.trim().toLowerCase();
 if(new Set(attestations.map(a=>a.role)).size!==3||new Set(attestations.map(a=>norm(a.administrator))).size!==3||new Set(attestations.map(a=>norm(a.host))).size!==3)return 'Signers must have different administrators and different hosts.';
 return null;
}
async function checkOperators(root:string,m:Manifest){
 const problem=checkStatements(m.roster);if(problem)return problem;
 // The statements must describe the people who ran a funded loan, not some other roster.
 const j=await loadJourney(root,m.normal);let recorded:{context?:unknown}|null=null;
 try{recorded=JSON.parse(await readFile(join(root,'.local/isolated-live',m.roster.loan,'public/enrollment.json'),'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 if(j?.state.session!==m.roster.loan||recorded?.context!==enrollmentContext(m.roster.enrollment))return 'The normal loan did not run with these operators.';
 return null;
}
/** Sits in front of new-user deposits. Both locks must be open: gates and an explicit setting. */
export async function assertIntakeOpen(root:string,d:ReadinessDeps,enabled=process.env.SICARA_ENABLE_PUBLIC_INTAKE==='true'){
 const report=await readinessReport(root,d);
 if(!report.ready||!enabled)throw new Error('New-user deposits are closed until every readiness check passes.');
}
export function liveReadinessDeps(rpc:string,zecRocksBlockHash:(height:number)=>Promise<string>):ReadinessDeps{
 const signal=()=>AbortSignal.timeout(60_000);
 return {
  zcashConfirmations:async txid=>{const v=await tatumRpc('getrawtransaction',[txid,1],signal()) as {confirmations?:number};return v.confirmations??0;},
  // Some public nodes drop receipts after a few weeks, so an older run is read wherever it is still kept.
  sepoliaReceipt:async hash=>{
   for(const source of [rpc,process.env.SICARA_SEPOLIA_ARCHIVE_RPC,'https://sepolia.gateway.tenderly.co','https://1rpc.io/sepolia']){
    if(!source)continue;
    try{const r=await fetch(source,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'eth_getTransactionReceipt',params:[hash]}),signal:signal()});const v=await r.json() as {result?:{from:string;status:string}|null};if(v.result)return {from:v.result.from,status:v.result.status==='0x1'?'success':'reverted'};}catch{/* Try the next endpoint. */}
   }
   throw new Error('Receipt unavailable');
  },
  sourcesAgree:async()=>{const {blocks}=await tatumRpc('getblockchaininfo',[],signal()) as {blocks:number},height=blocks-20,tatum=await tatumRpc('getblockhash',[height],signal());return tatum===await zecRocksBlockHash(height)&&tatum===await seamRelay().hashAt(height,signal());},
 };
}
