/** Trusted local-test setup only. Runtime coordinators never load peer shares. */
import {readFile,mkdir,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,createECDH,randomBytes} from 'node:crypto';
import type {RolePolicy} from './role-admission';
const digest=(v:Uint8Array|string)=>createHash('sha256').update(v).digest('hex');
async function save(path:string,value:unknown){const bytes=JSON.stringify(value);try{const f=await open(path,'wx',0o600);try{await f.writeFile(bytes);await f.sync();}finally{await f.close();}}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||await readFile(path,'utf8')!==bytes)throw e;}}
export async function provisionLoan(root:string,session:string,scenario:string,name:string,purpose:'default'|'return'){
 if(!/^[a-f0-9]{32}$/.test(session)||!['default','recovery','release'].includes(scenario)||!/^[a-z0-9-]{1,48}$/.test(name))throw new Error('Invalid private loan setup');
 const source=join(root,'.local/isolated-live',session),home=join(root,'.local/private-loans',name);
 const read=async(role:string,file:string)=>JSON.parse(await readFile(join(source,role,file),'utf8'));
 const group=await read('public',`${scenario}.json`),draft=await read('client',`${scenario}-${purpose==='default'?'default':'release'}-draft.json`),scan=await read('client',`${scenario}-scan.json`),split=await read('client','funding-split.json');
 if(group.network!=='zcash-testnet'||draft.custodyKey!==group.custodyKey||purpose==='default'&&scan.root!==draft.anchor||split.session!==session||scan.scenario!==scenario)throw new Error('Loan setup binding changed');
 // Client-created viewing material is never placed in an ordinary app backend.
 const client=await read('client',`${scenario}.json`),receiver=await read('client','funding.json');
 const lender=await read('lender','transparent.json'),ecdh=createECDH('secp256k1');ecdh.setPrivateKey(Buffer.from(lender.secretKey,'hex'));const publicKey=ecdh.getPublicKey('hex','compressed');
 const publicLender=await read('public','lender.json');
 if(publicLender.publicKey!==publicKey||typeof publicLender.address!=='string'||!/^tm[1-9A-HJ-NP-Za-km-z]{33}$/.test(publicLender.address))throw new Error('Invalid public lender identity');
 const address=publicLender.address;
 const script=`76a914${createHash('ripemd160').update(createHash('sha256').update(Buffer.from(publicKey,'hex')).digest()).digest('hex')}88ac`;
 const outpoint=Buffer.alloc(36);Buffer.from(split.txid,'hex').reverse().copy(outpoint);outpoint.writeUInt32LE(split.lenderOutputIndex??0,32);
 const frozen=purpose==='default'?{version:1,custody_key:draft.custodyKey,nullifier:draft.nullifier,digest:draft.digest,lender_outpoint:digest(outpoint),maturity:draft.maturity,release_cutoff:draft.releaseCutoff}:(await read('client',`${scenario}-signed-default.json`)).frozen;
 if(frozen.custody_key!==draft.custodyKey||frozen.nullifier!==draft.nullifier||frozen.release_cutoff!==draft.releaseCutoff)throw new Error('Frozen release changed');
 const job=digest(`sicara:${session}:${purpose}:${draft.digest}`).slice(0,32);
 const anchor=purpose==='default'?{height:scan.anchorHeight,hash:scan.blockHash}:await (async()=>{const d=await read('client',`${scenario}-signed-default.json`);return {height:d.anchorHeight,hash:d.anchorHash};})();
 const marketState=await read('public',`${scenario}-sepolia.json`),marketConfig=await read('public',`${scenario}-market.json`);
 const market={pool:marketState.pool,loanId:marketState.loanId,borrower:marketState.borrower,runtimeCodeHash:marketState.runtimeCodeHash,repaymentCutoff:marketConfig.repaymentCutoff,settlementCutoff:marketConfig.settlementCutoff};
 const binding=purpose==='return'?await read('public',`${scenario}-loan-binding.json`):undefined;
 if(purpose==='return'&&!binding?.settlementTx)throw new Error('Canonical repayment binding required');
 const policy:RolePolicy={scope:purpose==='default'?'locked-default':'paid-shielded-return',job,market,trust:'trusted-single-server-test-only',digest:draft.digest,anchor:draft.anchor,expiry:purpose==='default'?0:draft.releaseCutoff,anchorHeight:anchor.height,anchorHash:anchor.hash,nullifier:draft.nullifier,custodyKey:draft.custodyKey,...(binding?{binding}:{}),...(purpose==='default'?{releaseCutoff:draft.releaseCutoff,utxo:{address,txid:split.txid,index:split.lenderOutputIndex??0,script,birthday:group.birthday}}:{})};
 await mkdir(home,{recursive:true,mode:0o700});
 for(const role of ['client','cosigner','lender'] as const){
  const target=join(home,role);await mkdir(join(target,'jobs'),{recursive:true,mode:0o700});await mkdir(join(target,'policies'),{recursive:true,mode:0o700});
  // One source share at a time; no runtime signer receives another role's share.
  const own=await read(role,`${scenario}.json`);
  await save(join(target,'role.json'),{version:1,role,mode:'testnet-loan',keyPackage:own.keyPackage,group:group.group});
  await save(join(target,'jobs',`${job}.json`),{version:1,id:job,mode:purpose==='default'?'testnet-default':'testnet-paid-return',pczt:draft.redactedPczt,digest:draft.digest,nullifier:draft.nullifier,alpha:draft.alpha,custodyKey:draft.custodyKey,expiry:policy.expiry,anchor:draft.anchor,frozen,escrowViewing:purpose==='default'?client.escrowFvk:null,escrowGroup:purpose==='default'?group.escrowGroup:null,lenderPublicKey:purpose==='default'?publicKey:null});
  await save(join(target,'policies',`${job}.json`),policy);
  if(role==='client'){await save(join(target,`draft-${job}.json`),draft);await save(join(target,'receiver.json'),{fvk:receiver.fvk});}
  if(role==='lender')await save(join(target,'transparent.json'),lender);
 }
 const identity={version:1,session,scenario,name,custodyKey:draft.custodyKey,mode:'testnet-loan',trustedSetup:'same-host-isolated-test-only',publicDepositsEnabled:false};
 await save(join(home,'identity.json'),identity);await save(join(home,`${purpose}-job.json`),{job});
 if(purpose==='default'){
  for(const role of ['cosigner','lender']){const file=join(home,role,'http-token');try{await readFile(file);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;await save(file,randomBytes(32).toString('hex'));}}
 }
 return {home,job,...identity};
}
