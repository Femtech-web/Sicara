import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encodeFunctionData,type Hex,type PublicClient} from 'viem';
import {generatePrivateKey,privateKeyToAccount} from 'viem/accounts';
import {freshJourney,type ClaimOperations} from '../../../packages/loan/fresh-journey';
import {freshServer} from '../../../packages/loan/fresh-http';
import {listen,close} from '../../../packages/shared/http';
import {localTestOptions} from '../../../packages/loan/local-test-launcher';
import {verifyWalletBinding,verifyWalletTx,WalletTxFailed,type WalletExpectation} from '../../../packages/loan/wallet-borrower';
import {awaitNoteCheck,findAnchorEvidence,inspectBlock,verifyAnchorEvidence,verifyLenderInput,verifyNoteWithSecondOperator,AnchorConflict,type BlockEvidence} from '../../../packages/verification/anchor-evidence';
import {VerificationUnavailable} from '../../../packages/verification/chain-verification';
import {CommonCeilingSettlementVerifier} from '../../../packages/verification/lock-settlement';
import {LocalApprovalRequired} from '../../../packages/signing/enrolled-approval';
import {archiveEnrolledPreparation} from '../../../packages/loan/unpledged-preparation';
import {parseFreshJourney} from '../../../packages/model/fresh-journey';
import {walletBindingMessage,walletPoolAbi,walletTokenAbi,type WalletEligibility} from '../../../packages/model/wallet-loan';

const h=(n:number)=>`0x${n.toString(16).padStart(64,'0')}` as Hex,a=(n:number)=>`0x${n.toString(16).padStart(40,'0')}` as Hex;
const session='ab'.repeat(16),pool=a(1),token=a(2),loanId=h(3),offerId=h(4),proof='0x01' as Hex;
const account=privateKeyToAccount(generatePrivateKey()),borrower=account.address,stranger=a(9);
const eligibility:WalletEligibility={loanId,borrower,claim:h(5),custodyKey:h(6),root:h(7),snapshotBlock:h(8),snapshotHeight:1000,proofHash:h(9),validUntil:2_000_000_000};
const signature=`0x${'11'.repeat(65)}` as Hex;
const inputs={
 register:encodeFunctionData({abi:walletPoolAbi,functionName:'registerAndMatch',args:[{...eligibility,snapshotHeight:1000n,validUntil:2_000_000_000n},signature,offerId]}),
 borrow:encodeFunctionData({abi:walletPoolAbi,functionName:'borrow',args:[loanId,h(10),proof]}),
 'repay-permission':encodeFunctionData({abi:walletTokenAbi,functionName:'setOperator',args:[pool,2_000_000_000]}),
 repay:encodeFunctionData({abi:walletPoolAbi,functionName:'repay',args:[loanId,h(11),proof]}),
 'request-settlement':encodeFunctionData({abi:walletPoolAbi,functionName:'requestSettlement',args:[loanId]}),
 settle:encodeFunctionData({abi:walletPoolAbi,functionName:'finalizeSettlement',args:[loanId,true,proof]}),
};
type Tx={from:Hex;to:Hex;input:Hex;status?:'success'|'reverted';blockHash?:Hex;canonical?:Hex};
function chain(txs:Record<string,Tx>,settled=true){
 const find=(hash:string)=>{const t=txs[hash];if(!t)throw new Error('Pending');return t;};
 return {
  waitForTransactionReceipt:async({hash}:{hash:Hex})=>{const t=find(hash);return {status:t.status??'success',blockNumber:100n,blockHash:t.blockHash??h(200)};},
  getTransaction:async({hash}:{hash:Hex})=>find(hash),
  getBlock:async()=>({hash:Object.values(txs).at(-1)?.canonical??Object.values(txs).at(-1)?.blockHash??h(200)}),
  readContract:async({functionName}:{functionName:string})=>functionName==='policyHash'?h(300):[borrower,h(1),h(2),h(3),h(4),h(5),settled],
 } as unknown as PublicClient;
}
const expect=(stage:WalletExpectation['stage']):WalletExpectation=>({stage,borrower,pool,token,loanId,offerId,eligibility});

test('binding proves wallet ownership of this exact session',async()=>{
 const good=await account.signMessage({message:walletBindingMessage(session,borrower)});
 assert.equal(await verifyWalletBinding(session,borrower,good),borrower);
 await assert.rejects(verifyWalletBinding('cd'.repeat(16),borrower,good));
 await assert.rejects(verifyWalletBinding(session,stranger,good));
 await assert.rejects(verifyWalletBinding(session,borrower,'0x12'));
});

test('a reported hash must be the bound wallet calling exactly the requested loan step',async()=>{
 for(const [stage,input] of Object.entries(inputs) as [WalletExpectation['stage'],Hex][]){
  const to=stage==='repay-permission'?token:pool,hash=h(50);
  assert.equal((await verifyWalletTx(chain({[hash]:{from:borrower,to,input}}),hash,expect(stage))).hash,hash,stage);
  for(const bad of [{from:stranger,to,input},{from:borrower,to:a(77),input},{from:borrower,to,input,status:'reverted'},{from:borrower,to,input:'0xdeadbeef'}] as Tx[])await assert.rejects(verifyWalletTx(chain({[hash]:bad}),hash,expect(stage)),WalletTxFailed,stage);
 }
 const hash=h(51);
 await assert.rejects(verifyWalletTx(chain({[hash]:{from:borrower,to:pool,input:inputs.repay}}),hash,expect('borrow')),WalletTxFailed);
 await assert.rejects(verifyWalletTx(chain({[hash]:{from:borrower,to:pool,input:encodeFunctionData({abi:walletPoolAbi,functionName:'borrow',args:[h(99),h(10),proof]})}}),hash,expect('borrow')),WalletTxFailed);
 await assert.rejects(verifyWalletTx(chain({[hash]:{from:borrower,to:pool,input:encodeFunctionData({abi:walletPoolAbi,functionName:'finalizeSettlement',args:[loanId,false,proof]})}}),hash,expect('settle')),WalletTxFailed);
 await assert.rejects(verifyWalletTx(chain({[hash]:{from:borrower,to:pool,input:inputs.register}}),hash,{...expect('register'),eligibility:{...eligibility,claim:h(66)}}),WalletTxFailed);
 await assert.rejects(verifyWalletTx(chain({[hash]:{from:borrower,to:token,input:encodeFunctionData({abi:walletTokenAbi,functionName:'setOperator',args:[stranger,2_000_000_000]})}}),hash,expect('repay-permission')),WalletTxFailed);
 await assert.rejects(verifyWalletTx(chain({[hash]:{from:borrower,to:pool,input:inputs.borrow,blockHash:h(200),canonical:h(201)}}),hash,expect('borrow')),/reorganized/);
});

test('launcher only accepts the wallet flag on an action run; journeys without it stay unchanged',()=>{
 assert.deepEqual(localTestOptions(['--new','my-test','--my-wallet']),{name:'my-test',fresh:true,actions:true,myWallet:true});
 assert.deepEqual(localTestOptions(['--resume','my-test','--my-wallet']),{name:'my-test',fresh:false,actions:true,myWallet:true});
 assert.deepEqual(localTestOptions(['--new','my-test']),{name:'my-test',fresh:true,actions:true});
 assert.deepEqual(localTestOptions(["--new","my-test","--my-wallets"]),{name:"my-test",fresh:true,actions:true,myWallet:true,myLender:true});
 for(const args of [['--my-wallet'],['my-test','--my-wallet'],['--new','--my-wallet'],['--new','my-test','--my-wallet','--send']])assert.throws(()=>localTestOptions(args));
});

const zcashRoot='cc'.repeat(32),anchorHash='dd'.repeat(32);
const confirmed={height:1000,root:zcashRoot,evidenceHeight:1003,evidenceBlock:'ee'.repeat(32)};
type FixtureOptions={settlementCutoff?:number};
async function fixture({settlementCutoff=4_000_000_000}:FixtureOptions={}){
 const root=await mkdtemp(join(tmpdir(),'sicara-wallet-journey-')),name='my-loan',dir=join(root,'.local/loan-journeys',name),live=join(root,'.local/isolated-live',session);
 await mkdir(dir,{recursive:true});for(const role of ['public','client'])await mkdir(join(live,role),{recursive:true});
 const write=(role:string,file:string,value:unknown)=>writeFile(join(live,role,file),JSON.stringify(value));
 await writeFile(join(dir,'config.json'),JSON.stringify({name,session,mode:'isolated-enrolled-client-test',minimumZats:21_000_000}));
 await writeFile(join(dir,'state.json'),JSON.stringify({session,name,phase:'ready',step:'Ready',depositTxid:null,returnTxid:null,pool:null,maturity:null,expiry:null,verifiedAt:null,actionsEnabled:true,roleLocalSigning:true,independentOperators:false}));
 await write('public','default-market.json',{pool,token,repaymentCutoff:settlementCutoff-600,settlementCutoff});
 const evmSteps:string[]=[],nativeSteps:string[]=[],txs:Record<string,Tx>={},zcash={tip:400,maturity:500,defaultHeight:null as number|null};
 const enrolled={session,fundingAddress:`utest1${'q'.repeat(60)}`,health:async()=>({cosigner:'online',lender:'online'}),roleSign:async()=>({txid:'aa'.repeat(32)}),checkNoteAtPeers:(async()=>{}) as (q:unknown)=>Promise<void>,
  async native(action:string){nativeSteps.push(action);
   if(action==='scan')await write('client','default-scan.json',{root:zcashRoot,anchorHeight:1000,blockHash:anchorHash,notes:[{cmx:'c1',height:990,nullifier:'n1',spent:false,value:'21100000'}]});
   if(action==='prepare-lock')await write('client','default-default-draft.json',{anchor:zcashRoot});
   if(action==='unpaid-status')return {tip:zcash.tip,maturityHeight:zcash.maturity,defaultHeight:zcash.defaultHeight};
   return {maturityHeight:500,releaseExpiryHeight:400};},
  async evm(step:string,operation:()=>Promise<void>){evmSteps.push(step);
   if(step==='supply')await write('public','default-sepolia.json',{pool,loanId,offerId,borrower,custodyKey:h(6),runtimeCodeHash:h(301),transactions:{},supplyVerified:true});
   else if(step==='attest')await write('public','default-wallet-eligibility.json',{eligibility,signature});
   else if(step.startsWith('wallet-')||step==='unpaid-admission')await operation();
  }};
 process.env.SICARA_SEPOLIA_RPC_URL='http://127.0.0.1:9';
 return {root,name,live,enrolled,txs,evmSteps,nativeSteps,zcash,done:()=>rm(root,{recursive:true,force:true})};
}

const open=(f:Awaited<ReturnType<typeof fixture>>,anchorEvidence:()=>Promise<typeof confirmed|null>=async()=>confirmed,claim?:ClaimOperations)=>freshJourney(f.root,f.name,true,f.enrolled as never,{myWallet:true,claim,noteEvidence:async()=>{},chain:chain(f.txs),anchorEvidence,admitTransition:async()=>'ab'.repeat(16),retryDelay:1});
const bind=async(r:Awaited<ReturnType<typeof open>>)=>r.bindWallet(borrower,await account.signMessage({message:walletBindingMessage(session,borrower)}));

test('a Zcash root counts only when a linked mined transaction used it',async()=>{
 const signal=new AbortController().signal,binary='unused',root=zcashRoot,blockHash=anchorHash;
 const blocks:Record<number,BlockEvidence>={1001:{hash:'b1',previous:blockHash,merkleVerified:true,ironwoodSpendAnchors:[]},1002:{hash:'b2',previous:'b1',merkleVerified:true,ironwoodSpendAnchors:[root]}};
 const deps=(over:{tip?:number;hash?:string;blocks?:Record<number,BlockEvidence>;relayTip?:number;proven?:Record<number,string>}={})=>({
  rpc:async(method:string,params:unknown[])=>method==='getblockhash'?over.hash??blockHash:method==='getblockchaininfo'?{blocks:over.tip??1010}:String(params[0]),
  inspect:async(_:string,raw:string)=>(over.blocks??blocks)[Number(raw)]??{hash:`x${raw}`,previous:raw==='1003'?'b2':`x${Number(raw)-1}`,merkleVerified:true,ironwoodSpendAnchors:[]},
  relay:{tip:async()=>over.relayTip??1010,hashAt:async(h:number)=>({1000:blockHash,1001:'b1',1002:'b2',...over.proven})[h]??null},
 });
 assert.deepEqual(await findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps()),{height:1000,root,evidenceHeight:1002,evidenceBlock:'b2'});
 await assert.rejects(findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps({hash:'ff'.repeat(32)})),AnchorConflict);
 await assert.rejects(findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps({blocks:{1001:{...blocks[1001],previous:'other'}}})),AnchorConflict);
 await assert.rejects(findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps({blocks:{1001:{...blocks[1001],merkleVerified:false}}})),AnchorConflict);
 assert.equal(await findAnchorEvidence({binary,height:1000,blockHash,root:'ab'.repeat(32),maxBlocks:2},signal,deps()),null,'an unused root is never confirmed');
 assert.equal(await findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps({tip:1003})),null,'a too-shallow hit waits');
 assert.equal(await findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps({relayTip:1003})),null,'a relay that is behind only means wait');
 await assert.rejects(findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps({proven:{1002:'forged'}})),/proof of work/,'Both data operators agreeing is not enough without the proven chain');
 await assert.rejects(findAnchorEvidence({binary,height:1000,blockHash,root},signal,deps({proven:{1000:'other'}})),/proof of work/,'The anchor block must be on the proven chain too');
});

test('a second operator must show the scanned note exists and is unspent',async()=>{
 const signal=new AbortController().signal,binary='unused',cmx='c1',nullifier='n'+'1'.repeat(10);
 const blocks:Record<number,BlockEvidence>={100:{hash:'b100',previous:'b99',merkleVerified:true,ironwoodSpendAnchors:[],ironwoodCommitments:[cmx],ironwoodNullifiers:[]},101:{hash:'b101',previous:'b100',merkleVerified:true,ironwoodSpendAnchors:[],ironwoodCommitments:[],ironwoodNullifiers:[]}};
 let fetched=0;
 const deps=(over:Record<number,Partial<BlockEvidence>>={})=>({rpc:async(_:string,p:unknown[])=>{fetched++;return String(p[0]);},inspect:async(_:string,raw:string)=>({...blocks[Number(raw)],...over[Number(raw)]})});
 const q={binary,fromHeight:100,toHeight:101,toHash:'b101',nullifier,cmx,noteHeight:100};
 await assert.rejects(verifyNoteWithSecondOperator({...q,nullifier:'spent'},signal,deps({101:{ironwoodNullifiers:['spent']}})),/as spent/,'A hidden spend is found');
 await assert.rejects(verifyNoteWithSecondOperator({...q,nullifier:'x'},signal,deps({100:{ironwoodCommitments:[]}})),/does not show this note/,'An invented note is found');
 await assert.rejects(verifyNoteWithSecondOperator({...q,nullifier:'y',toHash:'other'},signal,deps()),/disagree/);
 await assert.rejects(verifyNoteWithSecondOperator({...q,nullifier:'z'},signal,deps({101:{previous:'fork'}})),/link/);
 await assert.rejects(verifyNoteWithSecondOperator({...q,nullifier:'w'},signal,deps({100:{merkleVerified:false}})),/link/);
 await assert.rejects(verifyNoteWithSecondOperator({...q,fromHeight:200},signal,deps()),/Invalid/);
 await assert.rejects(verifyNoteWithSecondOperator({...q,nullifier:'o',fromHeight:100},signal,{rpc:async()=>{throw new VerificationUnavailable();},inspect:deps().inspect}),VerificationUnavailable,'An outage is not a conflict');
 await verifyNoteWithSecondOperator(q,signal,deps());
 fetched=0;await verifyNoteWithSecondOperator({binary,fromHeight:100,toHeight:101,toHash:'b101',nullifier},signal,deps());assert.equal(fetched,0,'A checked range is not fetched again');
 fetched=0;await verifyNoteWithSecondOperator(q,signal,deps());assert.equal(fetched,0,'Reconfirming the same note fetches nothing');
 await assert.rejects(verifyNoteWithSecondOperator({...q,cmx:'other'},signal,deps()),/does not show this note/,'A checked range never vouches for a different note');
});

test('a block check killed on a busy machine reads as try again, not a conflict',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inspect-')),slow=join(dir,'slow.sh'),bad=join(dir,'bad.sh'),signal=new AbortController().signal;
 try{
  await writeFile(slow,'#!/bin/sh\nkill -9 $$\n',{mode:0o700});await writeFile(bad,'#!/bin/sh\nexit 3\n',{mode:0o700});
  await assert.rejects(inspectBlock(slow,'00',signal),VerificationUnavailable);
  await assert.rejects(inspectBlock(bad,'00',signal),/could not be verified/,'A real failure to read the block still stops');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('a long note check keeps going across requests instead of stalling signing',async()=>{
 const signal=new AbortController().signal,binary='unused';void signal;
 let release:()=>void=()=>{},fetched=0;
 const gate=new Promise<void>(done=>{release=done;});
 const deps={rpc:async(_:string,p:unknown[])=>{fetched++;if(fetched===2)await gate;return String(p[0]);},inspect:async(_:string,raw:string)=>({hash:`b${raw}`,previous:`b${Number(raw)-1}`,merkleVerified:true,ironwoodSpendAnchors:[],ironwoodCommitments:[],ironwoodNullifiers:[]})};
 const q={binary,fromHeight:10,toHeight:12,toHash:'b12',nullifier:'bg-note'};
 await assert.rejects(awaitNoteCheck(q,5,deps),VerificationUnavailable,'A slow check reads as try again');
 await assert.rejects(awaitNoteCheck(q,5,deps),VerificationUnavailable);
 assert.equal(fetched,2,'The second request joined the running check rather than starting over');
 release();await awaitNoteCheck(q,1000,deps);
 fetched=0;await awaitNoteCheck(q,1000,deps);assert.equal(fetched,0,'Done once, not repeated');
 await assert.rejects(awaitNoteCheck({...q,nullifier:'bad',toHash:'other'},1000,deps),/disagree/,'A conflict is still a conflict');
});

test('each signing service re-verifies the evidence block itself, and the lender input must be unspent',async()=>{
 const signal=new AbortController().signal,binary='unused',root=zcashRoot,blockHash=anchorHash;
 const good:BlockEvidence={hash:'b2',previous:'b1',merkleVerified:true,ironwoodSpendAnchors:[root]};
 const deps=(over:{hash?:string;tip?:number;block?:BlockEvidence;evidenceHash?:string;relayTip?:number;proven?:Record<number,string|null>}={})=>({
  rpc:async(method:string,params:unknown[])=>method==='getblockhash'?(params[0]===1000?over.hash??blockHash:over.evidenceHash??'b2'):method==='getblockchaininfo'?{blocks:over.tip??1010}:'raw',
  inspect:async()=>over.block??good,
  relay:{tip:async()=>over.relayTip??1010,hashAt:async(h:number)=>({1000:blockHash,1002:'b2',...over.proven} as Record<number,string|null>)[h]??null},
 });
 const q={binary,height:1000,blockHash,root,evidenceHeight:1002};
 await verifyAnchorEvidence(q,signal,deps());
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({hash:'ff'})),AnchorConflict,'wrong anchor block');
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({block:{...good,ironwoodSpendAnchors:['aa']}})),AnchorConflict,'a false hint fails');
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({block:{...good,merkleVerified:false}})),AnchorConflict,'tampered block');
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({evidenceHash:'other'})),AnchorConflict,'wrong chain');
 await assert.rejects(verifyAnchorEvidence({...q,evidenceHeight:1000},signal,deps()),AnchorConflict,'evidence must come after the anchor');
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({tip:1004})),Error,'too shallow');
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({proven:{1002:'forged'}})),AnchorConflict,'a block off the proven chain stops signing');
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({relayTip:1004})),VerificationUnavailable,'a relay that is behind means wait');
 await assert.rejects(verifyAnchorEvidence(q,signal,deps({proven:{1002:null}})),VerificationUnavailable,'an unknown height means wait');
 const u={txid:'aa'.repeat(32),index:0,script:'76a914'};
 await verifyLenderInput(u,signal,{rpc:async()=>({scriptPubKey:{hex:'76a914'}})});
 await assert.rejects(verifyLenderInput(u,signal,{rpc:async()=>({scriptPubKey:{hex:'other'}})}),AnchorConflict);
 await assert.rejects(verifyLenderInput(u,signal,{rpc:async()=>null}),AnchorConflict,'spent or unknown');
 await assert.rejects(verifyLenderInput(u,signal,{rpc:async()=>{throw new VerificationUnavailable();}}),VerificationUnavailable,'an outage is not a conflict');
});

test('nothing is deployed or locked until a second operator confirms the root',async()=>{
 const f=await fixture(),signal=new AbortController().signal;
 try{
  const r=await open(f,async()=>null);await bind(r);
  await r.run('borrow',signal);
  assert.equal(r.snapshot().phase,'verification-pending');
  assert.deepEqual(f.evmSteps,[],'No market or lender step before confirmation');
  assert.ok(!f.nativeSteps.includes('prepare-lock'),'No lock before confirmation');
  assert.equal(f.nativeSteps.filter(a=>a==='scan').length,4,'Each retry uses a newer root');
  const later=await open(f);await later.run('retry-verification',signal);
  assert.equal(later.snapshot().phase,'wallet-action');assert.deepEqual(later.snapshot().anchorEvidence?.operators,['zec.rocks','tatum']);
  parseFreshJourney(later.snapshot());
 }finally{await f.done();}
 const conflict=await fixture();
 try{const r=await open(conflict,async()=>{throw new AnchorConflict('Operators disagree');});await bind(r);await assert.rejects(r.run('borrow',signal));assert.equal(r.snapshot().phase,'blocked');assert.deepEqual(conflict.evmSteps,[]);}finally{await conflict.done();}
 const swapped=await fixture();
 try{const r=await open(swapped,async()=>({...confirmed,root:'ab'.repeat(32)}));await bind(r);
  await assert.rejects(r.run('borrow',signal));assert.equal(r.snapshot().phase,'blocked','A lock on an unconfirmed root stops');
 }finally{await swapped.done();}
});

test('a separate wallet funds and withdraws the loan; the operator key never touches its funds',async()=>{
 const signal=new AbortController().signal,f=await fixture(),lenderAccount=privateKeyToAccount(generatePrivateKey()),lender=lenderAccount.address;
 f.enrolled.evm=async(step:string,operation:()=>Promise<void>)=>{f.evmSteps.push(step);
  if(step==='prepare-offer')await writeFile(join(f.live,'public/default-sepolia.json'),JSON.stringify({pool,loanId,offerId,borrower,custodyKey:h(6),runtimeCodeHash:h(301),transactions:{mintLenderTestTokens:{hash:h(70)}}}));
  else if(step==='attest')await writeFile(join(f.live,'public/default-wallet-eligibility.json'),JSON.stringify({eligibility,signature}));
  else if(step.startsWith('wallet-'))await operation();
 };
 const base=chain(f.txs),withLender={...base,readContract:async(q:{functionName:string})=>q.functionName==='positionState'?[lender,h(0),h(1),h(2)]:base.readContract(q as never)} as unknown as PublicClient;
 const load=()=>freshJourney(f.root,f.name,true,f.enrolled as never,{myWallet:true,myLender:true,noteEvidence:async()=>{},chain:withLender,anchorEvidence:async()=>confirmed,retryDelay:1});
 const sign=(acct:typeof account,address:Hex,role:'borrower'|'lender')=>acct.signMessage({message:walletBindingMessage(session,address,role)});
 const ops={'lender-permission':encodeFunctionData({abi:walletTokenAbi,functionName:'setOperator',args:[pool,2_000_000_000]}),'lender-supply':encodeFunctionData({abi:walletPoolAbi,functionName:'supply',args:[offerId,h(12),proof]}),'lender-withdraw':encodeFunctionData({abi:walletPoolAbi,functionName:'withdrawAll',args:[offerId]})};
 try{
  const r=await load();await r.bindWallet(borrower,await sign(account,borrower,'borrower'),'borrower');
  assert.equal(r.snapshot().wallet?.lender,null);
  await assert.rejects(r.run('borrow',signal),/Bind your lender wallet/);assert.equal(f.evmSteps.length,0,'Nothing runs without a lender');
  await assert.rejects(r.bindWallet(borrower,await sign(account,borrower,'lender'),'lender'),/different wallets/);
  await assert.rejects(r.bindWallet(lender,await sign(account,lender,'lender'),'lender'),/does not match/);
  await assert.rejects(r.bindWallet(lender,await sign(lenderAccount,lender,'borrower'),'lender'),/does not match/,'A borrower signature cannot bind a lender');
  await r.bindWallet(lender,await sign(lenderAccount,lender,'lender'),'lender');
  assert.equal(r.snapshot().wallet?.lender,lender);parseFreshJourney(r.snapshot());
  await r.run('borrow',signal);
  assert.ok(f.evmSteps.includes('prepare-offer'));assert.ok(!f.evmSteps.includes('supply'),'The test key must not supply');
  assert.equal(r.snapshot().wallet?.action?.stage,'lender-permission');assert.equal(r.snapshot().wallet?.lender,lender,'Kept across steps');
  f.txs[h(71)]={from:borrower,to:token,input:ops['lender-permission']};
  await assert.rejects(r.reportWalletTx('lender-permission',h(71)),WalletTxFailed,'The borrower cannot act as lender');
  f.txs[h(72)]={from:lender,to:token,input:ops['lender-permission']};await r.reportWalletTx('lender-permission',h(72));
  assert.equal(r.snapshot().wallet?.action?.stage,'lender-supply');
  f.txs[h(73)]={from:lender,to:pool,input:ops['lender-supply']};await r.reportWalletTx('lender-supply',h(73));
  assert.equal(r.snapshot().phase,'ready');assert.equal(r.snapshot().wallet?.action,null);
  const report=JSON.parse(await readFile(join(f.live,'public/default-sepolia.json'),'utf8'));assert.equal(report.supplyVerified,true);assert.equal(report.lender,lender);
  const reopened=await load();assert.equal(reopened.snapshot().wallet?.lender,lender,'Binding survives restart');
  await reopened.run('borrow',signal);assert.equal(reopened.snapshot().wallet?.action?.stage,'register','Continues to the borrower');
  await reopened.attest(signal);f.txs[h(74)]={from:borrower,to:pool,input:inputs.register};await reopened.reportWalletTx('register',h(74));
  assert.equal(reopened.snapshot().wallet?.loan?.offerId,offerId);assert.equal(reopened.snapshot().wallet?.lender,lender);
  const state=JSON.parse(await readFile(join(f.root,'.local/loan-journeys',f.name,'state.json'),'utf8'));
  await writeFile(join(f.root,'.local/loan-journeys',f.name,'state.json'),JSON.stringify({...state,phase:'returned',returnTxid:'aa'.repeat(32)}));
  await writeFile(join(f.live,'public/default-loan-binding.json'),JSON.stringify({pool,settlementTx:h(75)}));
  const ending=await load();
  const verifier=CommonCeilingSettlementVerifier.prototype.verify;CommonCeilingSettlementVerifier.prototype.verify=async()=>({}) as never;
  const native=f.enrolled.native;f.enrolled.native=async(action:string)=>action==='confirm-settled-release'?{state:'normal-threshold-return-confirmed',recipientReceiptVerified:true,frozenCollateralSpent:true} as never:native(action);
  try{await ending.run('withdraw',signal);}finally{CommonCeilingSettlementVerifier.prototype.verify=verifier;}
  assert.ok(!f.evmSteps.includes('withdraw'),'The test key must not withdraw');assert.equal(ending.snapshot().wallet?.action?.stage,'lender-withdraw');
  await writeFile(join(f.live,'public/default-sepolia.json'),JSON.stringify({...JSON.parse(await readFile(join(f.live,'public/default-sepolia.json'),'utf8')),settlementVerified:true}));
  f.txs[h(76)]={from:lender,to:pool,input:ops['lender-withdraw']};await ending.reportWalletTx('lender-withdraw',h(76));
  assert.equal(ending.snapshot().phase,'complete');parseFreshJourney(ending.snapshot());
 }finally{await f.done();}
});

test('an expired market with a real lender is retired after the lender withdraws, and the collateral stays unpledged',async()=>{
 const signal=new AbortController().signal,f=await fixture(),lenderAccount=privateKeyToAccount(generatePrivateKey()),lender=lenderAccount.address;
 f.enrolled.evm=async(step:string,operation:()=>Promise<void>)=>{f.evmSteps.push(step);if(step==='prepare-offer')await writeFile(join(f.live,'public/default-sepolia.json'),JSON.stringify({pool,loanId,offerId,borrower,custodyKey:h(6),runtimeCodeHash:h(301),transactions:{mintLenderTestTokens:{hash:h(70)}},supplyVerified:true}));else if(step.startsWith('wallet-')||step==='archive-preparation')await operation();};
 const r=await freshJourney(f.root,f.name,true,f.enrolled as never,{myWallet:true,myLender:true,noteEvidence:async()=>{},chain:chain(f.txs),anchorEvidence:async()=>confirmed});
 const journeyFile=join(f.root,'.local/loan-journeys',f.name,'state.json'),withdraw=encodeFunctionData({abi:walletPoolAbi,functionName:'withdrawAll',args:[offerId]});
 try{
  await r.bindWallet(borrower,await account.signMessage({message:walletBindingMessage(session,borrower,'borrower')}),'borrower');
  await r.bindWallet(lender,await lenderAccount.signMessage({message:walletBindingMessage(session,lender,'lender')}),'lender');
  await writeFile(join(f.live,'public/default-sepolia.json'),JSON.stringify({pool,loanId,offerId,borrower,custodyKey:h(6),runtimeCodeHash:h(301),transactions:{},supplyVerified:true}));
  await mkdir(join(f.live,'client/default-evm-packets'),{recursive:true});await writeFile(join(f.live,'client/default-default-draft.json'),'{}');
  await writeFile(journeyFile,JSON.stringify({...JSON.parse(await readFile(journeyFile,'utf8')),phase:'blocked'}));
  const b=await freshJourney(f.root,f.name,true,f.enrolled as never,{myWallet:true,myLender:true,noteEvidence:async()=>{},chain:chain(f.txs),anchorEvidence:async()=>confirmed});
  await b.run('reconcile-preparation',signal);assert.equal(b.snapshot().wallet?.action?.stage,'lender-withdraw','The lender gets their funds back first');
  f.txs[h(77)]={from:lender,to:pool,input:withdraw};await b.reportWalletTx('lender-withdraw',h(77));
  assert.equal(b.snapshot().phase,'ready');assert.equal(b.snapshot().pool,null);assert.equal(b.snapshot().wallet?.lender,lender);parseFreshJourney(b.snapshot());
  await assert.rejects(readFile(join(f.live,'public/default-market.json')),/ENOENT/,'The old market is retired');
  await assert.rejects(readFile(join(f.live,'client/default-default-draft.json')),/ENOENT/,'The old unsigned draft is retired');
  await writeFile(join(f.live,'public/default-frozen-default.json'),'{}');
  await assert.rejects(archiveEnrolledPreparation(f.live,join(f.root,'none'),join(f.root,'arch')),/already committed/,'A committed loan is never retired');
  await rm(join(f.live,'public/default-frozen-default.json'));
  const signing=join(f.root,'.local/isolated-live','signing'),round=join(signing,'rounds','j','cosigner');await mkdir(round,{recursive:true});await mkdir(join(signing,'loan-decisions'),{recursive:true});
  await writeFile(join(round,'nonce.json'),'{}');await writeFile(join(signing,'loan-decisions','k.default'),'{}');await writeFile(join(round,'share.json'),'{}');
  await assert.rejects(archiveEnrolledPreparation(f.live,join(f.root,'none'),join(f.root,'arch')),/Signing activity/,'A signer that made a share stays with that job');
  await rm(join(round,'share.json'));await archiveEnrolledPreparation(f.live,join(f.root,'none'),join(f.root,'arch'));
  await assert.rejects(readFile(join(signing,'loan-decisions','k.default')),/ENOENT/,'A decision with no share can be replaced');
  assert.equal(await readFile(join(f.root,'arch','signing-rounds','j','cosigner','nonce.json'),'utf8'),'{}','The unused nonce is kept, never reused');
 }finally{await f.done();}
});

test('the lender claims only a confirmed default, through the signing services, and the borrower surplus is checked',async()=>{
 const signal=new AbortController().signal,f=await fixture({settlementCutoff:1_000_000}),calls:string[]=[],txid='ee'.repeat(32),claimed='ab'.repeat(32);
 let confirmations=3,evidence=0;
 const bundle={job:{id:'cd'.repeat(16)},policy:{}} as never;
 const claim:ClaimOperations={
  scan:async t=>{calls.push('scan');assert.equal(t,txid);return {anchorHeight:600,blockHash:anchorHash,root:zcashRoot};},
  build:async input=>{calls.push('build');assert.equal(input.evidenceHeight,confirmed.evidenceHeight);return bundle;},
  importPeer:async()=>{calls.push('import');},
  sign:async job=>{calls.push('sign');assert.equal(job,'cd'.repeat(16));},
  send:async()=>{calls.push('send');return {txid:claimed};},
  confirm:async()=>({txid:claimed,confirmations,lenderReceiptVerified:confirmations>=10}),
 };
 try{
  const r=await open(f,async()=>evidence++?confirmed:null,claim);
  await writeFile(join(f.live,'public/default-frozen-default.json'),JSON.stringify({defaultTxid:txid}));
  await writeFile(join(f.live,'public/default-loan-binding.json'),JSON.stringify({pool}));
  await assert.rejects(r.run('claim-escrow',signal),/No default to claim/,'Not before a default');
  const state=JSON.parse(await readFile(join(f.root,'.local/loan-journeys',f.name,'state.json'),'utf8'));
  await writeFile(join(f.root,'.local/loan-journeys',f.name,'state.json'),JSON.stringify({...state,phase:'defaulted'}));
  const d=await open(f,async()=>evidence++?confirmed:null,claim);
  f.zcash.tip=600;f.zcash.defaultHeight=595;await d.run('claim-escrow',signal);
  assert.equal(d.snapshot().phase,'defaulted','Needs ten confirmations');assert.deepEqual(calls,[]);
  f.zcash.tip=610;await d.run('claim-escrow',signal);
  assert.deepEqual(calls,['scan','scan','build','import','sign','send'],'A root with no proof is rescanned, never signed');
  assert.equal(d.snapshot().phase,'claim-sent');assert.equal(d.snapshot().claimTxid,claimed);parseFreshJourney(d.snapshot());
  await d.run('refresh',signal);assert.equal(d.snapshot().phase,'claim-sent');assert.match(d.snapshot().step,/3 of 10/);
  confirmations=10;
  await writeFile(join(f.live,'client/funding-scan.json'),JSON.stringify({notes:[{txid,value:'1'}]}));
  await assert.rejects(d.run('refresh',signal),/surplus missing/);
  await writeFile(join(f.live,'client/funding-scan.json'),JSON.stringify({notes:[{txid,value:'85000'}]}));
  await d.run('refresh',signal);assert.equal(d.snapshot().phase,'claimed');parseFreshJourney(d.snapshot());
 }finally{await f.done();}
});

test('a repaid borrower can use the backup after maturity, after reviewing the exact refund',async()=>{
 const signal=new AbortController().signal,f=await fixture(),calls:string[]=[],txid='ee'.repeat(32),refunded='ab'.repeat(32);
 let confirmations=2;
 const exit:ClaimOperations={
  scan:async()=>{calls.push('scan');return {anchorHeight:600,blockHash:anchorHash,root:zcashRoot};},
  build:async()=>{calls.push('build');return {job:{id:'cd'.repeat(16)},policy:{}} as never;},
  importPeer:async()=>{calls.push('import');},
  sign:async()=>{calls.push('sign');},
  send:async()=>{calls.push('send');return {txid:refunded};},
  confirm:async()=>({txid:refunded,confirmations,lenderReceiptVerified:confirmations>=10}),
 };
 const verifier=CommonCeilingSettlementVerifier.prototype.verify;CommonCeilingSettlementVerifier.prototype.verify=async()=>({}) as never;
 let approved=false;
 (f.enrolled as unknown as {refundApproval:()=>Promise<void>}).refundApproval=async()=>{if(!approved)throw new LocalApprovalRequired('refund','cd'.repeat(16));};
 const journeyFile=join(f.root,'.local/loan-journeys',f.name,'state.json');
 try{
  await writeFile(join(f.live,'public/default-frozen-default.json'),JSON.stringify({defaultTxid:txid}));
  await writeFile(join(f.live,'public/default-loan-binding.json'),JSON.stringify({pool,settlementTx:h(90)}));
  const load=()=>freshJourney(f.root,f.name,true,f.enrolled as never,{myWallet:true,noteEvidence:async()=>{},chain:chain(f.txs),anchorEvidence:async()=>confirmed,refund:exit,admitBackupTransition:async()=>'ab'.repeat(16)});
  await assert.rejects((await load()).run('recover-paid',signal),/no backup return/,'Not before settlement');
  await writeFile(journeyFile,JSON.stringify({...JSON.parse(await readFile(journeyFile,'utf8')),phase:'settled'}));
  const r=await load();
  await r.run('recover-paid',signal);
  assert.equal(r.snapshot().phase,'settled');assert.match(r.snapshot().step,/still open/);assert.ok(!f.nativeSteps.includes('backup-transition'),'The direct return comes first');
  f.zcash.tip=501;await r.run('recover-paid',signal);
  assert.equal(r.snapshot().phase,'recovery-sent');assert.ok(f.nativeSteps.indexOf('backup-audit')<f.nativeSteps.indexOf('backup-transition'));parseFreshJourney(r.snapshot());
  await r.run('recover-paid',signal);assert.equal(f.nativeSteps.filter(s=>s==='backup-transition').length,2,'native keeps the send idempotent');
  f.zcash.defaultHeight=505;f.zcash.tip=506;await r.run('recover-paid',signal);assert.equal(r.snapshot().phase,'recovery-sent');assert.equal(calls.length,0,'Needs ten confirmations');
  f.zcash.tip=520;await r.run('recover-paid',signal);
  assert.equal(r.snapshot().phase,'awaiting-approval');assert.equal(r.snapshot().approval?.purpose,'refund');assert.ok(!calls.includes('sign'),'Nothing signs before local review');parseFreshJourney(r.snapshot());
  approved=true;await r.run('resume-approved',signal);
  assert.deepEqual(calls,['scan','build','import','scan','build','import','sign','send']);
  assert.equal(r.snapshot().phase,'refund-sent');assert.equal(r.snapshot().refundTxid,refunded);parseFreshJourney(r.snapshot());
  await r.run('refresh',signal);assert.match(r.snapshot().step,/2 of 10/);
  confirmations=10;await writeFile(join(f.live,'client/funding-scan.json'),JSON.stringify({notes:[{txid,value:'85000'}]}));
  await r.run('refresh',signal);assert.equal(r.snapshot().phase,'returned');assert.match(r.snapshot().step,/through the backup/);parseFreshJourney(r.snapshot());
 }finally{CommonCeilingSettlementVerifier.prototype.verify=verifier;await f.done();}
});

test('the default runs only after the deadline, after maturity, and never on a repaid loan',async()=>{
 const signal=new AbortController().signal,early=await fixture();
 try{
  const r=await open(early);await bind(r);await r.run('borrow',signal);
  await r.attest(signal);early.txs[h(61)]={from:borrower,to:pool,input:inputs.register};await r.reportWalletTx('register',h(61));
  early.txs[h(62)]={from:borrower,to:pool,input:inputs.borrow};await r.reportWalletTx('borrow',h(62));
  assert.equal(r.snapshot().wallet?.deadlines?.settleBy,4_000_000_000);
  await r.run('run-default',signal);
  assert.equal(r.snapshot().phase,'borrowed');assert.match(r.snapshot().step,/You can still repay/);assert.ok(!early.evmSteps.includes('resolve'));
 }finally{await early.done();}
 const f=await fixture({settlementCutoff:1_000_000});
 try{
  const r=await open(f);
  await assert.rejects(r.run('run-default',signal),/cannot default/,'Not before a loan exists');
  await bind(r);await r.run('borrow',signal);
  await assert.rejects(r.run('run-default',signal),/cannot default/,'Not during loan approval');
  await r.attest(signal);f.txs[h(61)]={from:borrower,to:pool,input:inputs.register};await r.reportWalletTx('register',h(61));
  f.txs[h(62)]={from:borrower,to:pool,input:inputs.borrow};await r.reportWalletTx('borrow',h(62));
  await r.run('run-default',signal);
  assert.equal(r.snapshot().phase,'default-waiting');assert.ok(f.evmSteps.includes('resolve'));assert.ok(!f.nativeSteps.includes('unpaid-transition'),'Zcash maturity comes first');
  parseFreshJourney(r.snapshot());
  f.zcash.tip=501;await r.run('run-default',signal);
  assert.equal(r.snapshot().phase,'default-sent');assert.ok(f.nativeSteps.indexOf('unpaid-audit')<f.nativeSteps.indexOf('unpaid-transition'));
  await r.run('refresh',signal);assert.equal(r.snapshot().phase,'default-sent','Unconfirmed stays pending');
  f.zcash.defaultHeight=505;f.zcash.tip=510;await r.run('refresh',signal);assert.equal(r.snapshot().phase,'default-sent','Seen on chain is not yet confirmed');
  f.zcash.tip=514;await r.run('refresh',signal);assert.equal(r.snapshot().phase,'defaulted');assert.match(r.snapshot().step,/in recovery escrow/);
  parseFreshJourney(r.snapshot());
  await assert.rejects(r.run('run-default',signal),/cannot default/,'Only once');
 }finally{await f.done();}
 const paid=await fixture({settlementCutoff:1_000_000});
 try{
  const r=await open(paid);await bind(r);await r.run('borrow',signal);await r.attest(signal);
  paid.txs[h(61)]={from:borrower,to:pool,input:inputs.register};await r.reportWalletTx('register',h(61));
  paid.txs[h(62)]={from:borrower,to:pool,input:inputs.borrow};await r.reportWalletTx('borrow',h(62));
  await r.run('repay',signal);paid.txs[h(63)]={from:borrower,to:token,input:inputs['repay-permission']};await r.reportWalletTx('repay-permission',h(63));
  paid.txs[h(64)]={from:borrower,to:pool,input:inputs.repay};await r.reportWalletTx('repay',h(64));
  await assert.rejects(r.run('run-default',signal),/cannot default/,'A repaid loan is not a default candidate');
  assert.ok(!paid.nativeSteps.includes('unpaid-transition'));
 }finally{await paid.done();}
});

test('the journey pauses for each wallet step, advances only on verified hashes and survives restart',async()=>{
 const f=await fixture(),signal=new AbortController().signal;
 try{
  const r=await open(f);
  // Nothing locks collateral for a wallet that never proved ownership.
  await assert.rejects(r.run('borrow',signal),/Bind your wallet/);assert.equal(r.snapshot().phase,'ready');assert.equal(f.evmSteps.length,0);
  await assert.rejects(r.bindWallet(borrower,await account.signMessage({message:walletBindingMessage('cd'.repeat(16),borrower)})));
  await r.bindWallet(borrower,await account.signMessage({message:walletBindingMessage(session,borrower)}));
  assert.equal(r.snapshot().wallet?.address,borrower);
  await assert.rejects(r.bindWallet(stranger,'0x12'));
  await r.run('borrow',signal);
  assert.equal(r.snapshot().phase,'wallet-action');assert.equal(r.snapshot().wallet?.action?.stage,'register');
  assert.ok(!f.evmSteps.includes('register')&&!f.evmSteps.includes('borrow'),'The test key must not borrow');
  parseFreshJourney(r.snapshot());
  await r.attest(signal);assert.equal(r.snapshot().wallet?.action?.attested?.eligibility.claim,eligibility.claim);
  // A stranger's transaction does not advance the loan, and the step can be retried.
  f.txs[h(60)]={from:stranger,to:pool,input:inputs.register};
  await assert.rejects(r.reportWalletTx('register',h(60)),WalletTxFailed);
  assert.equal(r.snapshot().wallet?.action?.stage,'register');assert.equal(r.snapshot().wallet?.action?.pendingHash,undefined);
  await assert.rejects(r.reportWalletTx('borrow',h(60)),/Wrong wallet step/);
  await r.attest(signal);
  f.txs[h(61)]={from:borrower,to:pool,input:inputs.register};await r.reportWalletTx('register',h(61));
  assert.equal(r.snapshot().wallet?.action?.stage,'borrow');
  const binding=JSON.parse(await readFile(join(f.live,'public/default-loan-binding.json'),'utf8'));
  assert.equal(binding.borrower,borrower);assert.equal(binding.claim,eligibility.claim);assert.equal(binding.registrationTx,h(61));assert.equal(binding.policy,h(300));
  f.txs[h(62)]={from:borrower,to:pool,input:inputs.borrow};await r.reportWalletTx('borrow',h(62));assert.equal(r.snapshot().phase,'borrowed');
  await r.run('repay',signal);assert.ok(f.evmSteps.includes('mint-interest'));assert.equal(r.snapshot().wallet?.action?.stage,'repay-permission');
  f.txs[h(63)]={from:borrower,to:token,input:inputs['repay-permission']};await r.reportWalletTx('repay-permission',h(63));
  f.txs[h(64)]={from:borrower,to:pool,input:inputs.repay};await r.reportWalletTx('repay',h(64));assert.equal(r.snapshot().phase,'repaid');
  await r.run('settle',signal);assert.equal(r.snapshot().wallet?.action?.stage,'request-settlement');
  f.txs[h(65)]={from:borrower,to:pool,input:inputs['request-settlement']};await r.reportWalletTx('request-settlement',h(65));
  // A pending confirmation stays on the same hash; a replacement is refused.
  await assert.rejects(r.reportWalletTx('settle',h(67)),/Pending/);assert.equal(r.snapshot().wallet?.action?.pendingHash,h(67));
  await assert.rejects(r.reportWalletTx('settle',h(68)),/Wrong wallet step/);
  f.txs[h(67)]={from:borrower,to:pool,input:inputs.settle};await r.run('refresh',signal);
  assert.equal(r.snapshot().phase,'settlement-pending');
  const report=JSON.parse(await readFile(join(f.live,'public/default-sepolia.json'),'utf8'));
  assert.deepEqual({registered:report.registered,borrow:report.borrowVerified,repay:report.repayVerified,settled:report.settlementVerified,borrower:report.borrower},{registered:true,borrow:true,repay:true,settled:true,borrower});
  assert.deepEqual(Object.keys(report.transactions).sort(),['borrow','borrowerPermission','finalizeSettlement','register','repay','requestSettlement']);
  assert.equal(JSON.parse(await readFile(join(f.live,'public/default-loan-binding.json'),'utf8')).settlementTx,h(67));
  // Restart: the binding and progress come back without the flag, and cannot be changed.
  const again=await freshJourney(f.root,f.name,false,{session,fundingAddress:`utest1${'q'.repeat(60)}`} as never,{chain:chain(f.txs)});
  assert.equal(again.walletMode,true);assert.equal(again.snapshot().wallet?.address,borrower);assert.equal(again.snapshot().phase,'settlement-pending');
  await assert.rejects(again.bindWallet(borrower,await account.signMessage({message:walletBindingMessage(session,borrower)})));
 }finally{await f.done();}
});

test('wallet routes are off for ordinary journeys, pinned to the session and reject private fields',async()=>{
 const origin='http://127.0.0.1:3000',snapshot={session,name:'t',phase:'wallet-action',step:'x',depositTxid:null,returnTxid:null,pool:null,maturity:null,expiry:null,verifiedAt:null,actionsEnabled:true,roleLocalSigning:true,independentOperators:false} as never;
 const seen:string[]=[];
 const http=freshServer(origin,{snapshot:()=>snapshot,run:async()=>{},walletMode:true,bindWallet:async()=>{seen.push('bind');},attest:async()=>{seen.push('attest');},reportWalletTx:async stage=>{seen.push(stage);}}),off=freshServer(origin,{snapshot:()=>snapshot,run:async()=>{}});
 const url=await listen(http.server),offUrl=await listen(off.server);
 const send=(base:string,path:string,body:unknown,from=origin)=>fetch(`${base}/journey/wallet/${path}`,{method:'POST',headers:{Origin:from,'Content-Type':'application/json'},body:JSON.stringify(body)});
 const tick=()=>new Promise(done=>setTimeout(done,5));
 try{
  assert.equal((await send(offUrl,'attest',{session})).status,403);
  assert.equal((await send(url,'attest',{session},'https://evil.example')).status,403);
  for(const [path,body] of [['attest',{session:'cd'.repeat(16)}],['attest',{session,fvk:'secret'}],['report',{session,stage:'send',hash:h(1)}],['report',{session,stage:'borrow',hash:'0x12'}],['bind',{session,address:borrower}],['other',{session}]] as const)assert.equal((await send(url,path,body)).status,400,path);
  assert.deepEqual(seen,[]);
  assert.equal((await send(url,'bind',{session,address:borrower,signature:'0x',role:'operator'})).status,400);
  assert.equal((await send(url,'bind',{session,address:borrower,signature:'0x',role:'borrower'})).status,200);
  assert.equal((await send(url,'attest',{session})).status,202);await tick();
  assert.equal((await send(url,'report',{session,stage:'borrow',hash:h(1)})).status,202);await tick();
  assert.deepEqual(seen,['bind','attest','borrow']);
 }finally{await close(http.server);await http.drain();await close(off.server);await off.drain();}
});

test('a market that never got a report can be retired, and the signers finish their checks before the next one',async()=>{
 const signal=new AbortController().signal,f=await fixture(),order:string[]=[],lenderAccount=privateKeyToAccount(generatePrivateKey()),lender=lenderAccount.address;
 f.enrolled.evm=async(step:string,operation:()=>Promise<void>)=>{order.push(step);if(step==='deploy')await writeFile(join(f.live,'public/default-market.json'),JSON.stringify({pool,token,repaymentCutoff:2_000_000_000,settlementCutoff:2_000_000_600}));else if(step==='prepare-offer')await writeFile(join(f.live,'public/default-sepolia.json'),JSON.stringify({pool,loanId,offerId,borrower,custodyKey:h(6),runtimeCodeHash:h(301),transactions:{mintLenderTestTokens:{hash:h(70)}}}));else if(step==='anchor-evidence'||step==='archive-preparation')await operation();};
 let waiting=true,scans=0;const native=f.enrolled.native.bind(f.enrolled);f.enrolled.native=async(action:string)=>{if(action==='scan')scans++;return native(action);};
 f.enrolled.checkNoteAtPeers=async(q:unknown)=>{order.push('signers');assert.deepEqual(q,{nullifier:'n1',birthday:990,toHeight:1000,toHash:anchorHash});if(waiting)throw new VerificationUnavailable();};
 const options={myWallet:true,myLender:true,noteEvidence:async()=>{},chain:chain(f.txs),anchorEvidence:async()=>confirmed},journeyFile=join(f.root,'.local/loan-journeys',f.name,'state.json');
 const r=await freshJourney(f.root,f.name,true,f.enrolled as never,options);
 try{
  await r.bindWallet(borrower,await account.signMessage({message:walletBindingMessage(session,borrower,'borrower')}),'borrower');
  await r.bindWallet(lender,await lenderAccount.signMessage({message:walletBindingMessage(session,lender,'lender')}),'lender');
  await writeFile(journeyFile,JSON.stringify({...JSON.parse(await readFile(journeyFile,'utf8')),phase:'blocked'}));
  const b=await freshJourney(f.root,f.name,true,f.enrolled as never,options);
  await b.run('reconcile-preparation',signal);
  assert.equal(b.snapshot().phase,'ready');await assert.rejects(readFile(join(f.live,'public/default-market.json')),/ENOENT/,'The old market is retired');
  await b.run('borrow',signal);
  assert.equal(b.snapshot().phase,'verification-pending','Slow signers wait instead of stopping');assert.ok(!order.includes('deploy'),'No market clock starts while they check');
  await b.run('retry-verification',signal);assert.equal(scans,1,'A retry keeps the root the signers are checking');assert.ok(!order.includes('deploy'));
  waiting=false;await b.run('retry-verification',signal);
  assert.ok(order.lastIndexOf('signers')<order.indexOf('deploy'),'The market comes after the checks');assert.equal(scans,1);
  assert.equal(b.snapshot().wallet?.action?.stage,'lender-permission');
 }finally{await f.done();}
});

test('a later step that stops stays on that step, and a Sepolia outage only waits',async()=>{
 const signal=new AbortController().signal,f=await fixture(),journeyFile=join(f.root,'.local/loan-journeys',f.name,'state.json');
 const options={myWallet:true,noteEvidence:async()=>{},chain:chain(f.txs),anchorEvidence:async()=>confirmed};
 const r0=await freshJourney(f.root,f.name,true,f.enrolled as never,options);
 try{
  await r0.bindWallet(borrower,await account.signMessage({message:walletBindingMessage(session,borrower,'borrower')}),'borrower');
  await writeFile(journeyFile,JSON.stringify({...JSON.parse(await readFile(journeyFile,'utf8')),phase:'returned'}));
  const r=await freshJourney(f.root,f.name,true,f.enrolled as never,options);
  await assert.rejects(r.run('withdraw',signal),/stopped/);
  assert.equal(r.snapshot().phase,'returned','A failed withdraw can be retried rather than sent back to borrowing');
  await writeFile(journeyFile,JSON.stringify({...JSON.parse(await readFile(journeyFile,'utf8')),phase:'settled'}));
  const s=await freshJourney(f.root,f.name,true,f.enrolled as never,options);
  await writeFile(join(f.live,'public/default-loan-binding.json'),'{}');
  await assert.rejects(s.run('return',signal),/stopped/);
  assert.equal(s.snapshot().phase,'settled');
 }finally{await f.done();}
});

test('a resume after the lock neither signs again nor repeats the early test, and an interrupted test moves on',async()=>{
 const signal=new AbortController().signal,f=await fixture(),journeyFile=join(f.root,'.local/loan-journeys',f.name,'state.json');let signed=0;
 f.enrolled.roleSign=async()=>{signed++;return {txid:'aa'.repeat(32)};};
 const options={myWallet:true,noteEvidence:async()=>{},chain:chain(f.txs),anchorEvidence:async()=>confirmed},native=f.enrolled.native.bind(f.enrolled);
 let lost=true;f.enrolled.native=async(action:string)=>{if(action==='unpaid-early'&&lost){lost=false;await writeFile(join(f.live,'client/default-early-rejection-attempt.json'),'{}');throw new Error('network');}return native(action);};
 const r0=await freshJourney(f.root,f.name,true,f.enrolled as never,options);
 try{
  await r0.bindWallet(borrower,await account.signMessage({message:walletBindingMessage(session,borrower,'borrower')}),'borrower');
  await r0.run('borrow',signal).catch(()=>{});
  assert.equal(r0.snapshot().phase,'blocked');assert.equal(signed,1);
  await writeFile(join(f.live,'public/default-frozen-default.json'),'{}');
  const r=await freshJourney(f.root,f.name,true,f.enrolled as never,options);
  await r.run('resume-borrow',signal);
  assert.equal(signed,1,'The default is not signed twice');assert.ok(f.nativeSteps.includes('unpaid-early-reconcile'),'The next attempt runs');
  const repeats=f.nativeSteps.length;
  await writeFile(join(f.live,'public/default-early-rejection.json'),'{}');
  await writeFile(journeyFile,JSON.stringify({...JSON.parse(await readFile(journeyFile,'utf8')),phase:'blocked'}));
  const again=await freshJourney(f.root,f.name,true,f.enrolled as never,options);await again.run('resume-borrow',signal);
  assert.equal(f.nativeSteps.length,repeats,'Evidence on file ends the early test');
 }finally{await f.done();}
});
