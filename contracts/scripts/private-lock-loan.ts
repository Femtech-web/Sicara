/** Isolated valueless cUSDC loan backed by the native frozen-default evidence.
 * No Zcash viewing material or note amount is read by this Sepolia runner.
 */
import {ethers,fhevm,network,deployments} from 'hardhat';
import {FhevmType} from '@fhevm/hardhat-plugin';
import {execFileSync} from 'node:child_process';
import {open,readFile,rename,mkdir} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import type {TransactionRequest,Wallet} from 'ethers';
import type {Hex} from 'viem';
type Evidence={version:number;session:string;scenario:string|undefined;pool:string;token:string;runtimeCodeHash:string;borrower:string;loanId:string;offerId:string;custodyKey:string;transactions:Record<string,{hash:string;block:number;blockHash:string}>;completed:boolean;supplyVerified?:boolean;registered?:boolean;borrowVerified?:boolean;repayVerified?:boolean;settlementVerified?:boolean;interestDeliveryVerified?:boolean;unmatchedOfferWithdrawn?:boolean;unsuppliedPreparationReconciled?:boolean;eligibility?:{loanId:string;borrower:string;claim:string;custodyKey:string;root:string;snapshotBlock:string;snapshotHeight:number;proofHash:string;validUntil:number}};

async function read(path:string){return JSON.parse(await readFile(path,'utf8'));}
async function durable(path:string,value:unknown){const temp=`${path}.tmp`;const f=await open(temp,'w',0o600);try{await f.writeFile(JSON.stringify(value,null,2));await f.sync();}finally{await f.close();}await rename(temp,path);const d=await open(resolve(path,'..'),'r');try{await d.sync();}finally{await d.close();}}
let phase='identity';
async function main(){
 const session=process.env.SICARA_ISOLATED_SESSION,scenario=process.env.SICARA_ISOLATED_SCENARIO,step=process.env.SICARA_ISOLATED_STEP;
 if(network.name!=='sepolia'||(await ethers.provider.getNetwork()).chainId!==11155111n||!session||!/^[a-f0-9]{32}$/.test(session)||!['release','default','recovery'].includes(scenario??'')||!['supply','prepare-offer','attest','mint-interest','register','borrow','repay','settle','resolve','withdraw','withdraw-unused'].includes(step??''))throw new Error('Explicit isolated Sepolia session/scenario/step required');
 // With a connected borrower wallet, this key is only the market operator and attestor.
 const wallet=process.env.SICARA_ISOLATED_WALLET_BORROWER;
 if(wallet!==undefined&&(!ethers.isAddress(wallet)||!['supply','prepare-offer','attest','mint-interest','resolve','withdraw','withdraw-unused'].includes(step!)))throw new Error('Step not available to an external borrower');
 // A connected lender holds their own funds: this key only mints them valueless test tokens.
 const lenderWallet=process.env.SICARA_ISOLATED_WALLET_LENDER;
 if(lenderWallet!==undefined&&(!ethers.isAddress(lenderWallet)||wallet===undefined||['supply','withdraw','withdraw-unused'].includes(step!))||lenderWallet===undefined&&step==='prepare-offer')throw new Error('Step not available to an external lender');
 if(wallet===undefined&&['attest','mint-interest'].includes(step!))throw new Error('External borrower required');
 const base=resolve('../.local/isolated-live',session),path=join(base,'public',`${scenario}-sepolia.json`),packets=join(base,'client',`${scenario}-evm-packets`);
 await mkdir(packets,{recursive:true,mode:0o700});
 let frozen;try{frozen=await read(join(base,'public',`${scenario}-frozen-default.json`));}catch(error){
  if((error as NodeJS.ErrnoException).code!=='ENOENT'||!['supply','prepare-offer','withdraw-unused'].includes(step!))throw error;
  // Unmatched lender liquidity can be prepared before the collateral timer.
  // Registration/draws still require actual frozen, live-checked collateral.
  const group=await read(join(base,'public',`${scenario}.json`));
  if(group.network!=='zcash-testnet'||group.scenario!==scenario||!/^[a-f0-9]{64}$/.test(group.custodyKey))throw new Error('Fresh test custody group required');
  frozen={custodyKey:group.custodyKey};
 }
 if(!['supply','prepare-offer','withdraw-unused'].includes(step!)&&(frozen.session!==session||frozen.scenario!==scenario||frozen.state!=='live-default-frozen-not-borrowed'||frozen.commonMinimumVerified!==true||frozen.independentOperators!==false))throw new Error('Verified native default required before any loan');
 // A new draw needs a fresh Zcash lock-window admission. Read-only receipt
 // reconciliation must also work after that window; tx() then requires an
 // already-mined exact packet and cannot sign or broadcast a replacement.
 if((step==='register'||step==='borrow'||step==='attest')&&process.env.SICARA_ISOLATED_READ_ONLY!=='1'){
  phase='native-borrow-window-admission';
  const root=resolve('..'),binary=join(root,'.local/native-target/release/sicara-native');
  const sourcePolicy=JSON.parse(await readFile(join(base,'session.json'),'utf8')).trust==='zec-rocks-with-second-operator-mined-anchor'?'--mined-anchor-route':'--trusted-test-source';
  const raw=execFileSync(binary,['--live-session',sourcePolicy],{cwd:root,input:JSON.stringify({action:'audit-borrow-window',session,scenario}),encoding:'utf8',timeout:130_000,maxBuffer:20_000,env:{PATH:process.env.PATH,RAYON_NUM_THREADS:'2'},stdio:['pipe','pipe','pipe']});
  const admission=JSON.parse(raw);
  if(admission.state!=='isolated-borrow-window-verified'||admission.session!==session||admission.scenario!==scenario||admission.custodyKey!==frozen.custodyKey||admission.broadcastEnabled!==false||admission.publicDepositsEnabled!==false)throw new Error('Fresh native borrowing admission required');
 }
 const key=process.env.SEPOLIA_PRIVATE_KEY;if(!key)throw new Error('Dedicated Sepolia test signer required');
 const borrower=new ethers.Wallet(key,ethers.provider),borrowerAddress=wallet?ethers.getAddress(wallet):borrower.address;
 const isolatedMarket=await read(join(base,'public',`${scenario}-market.json`)).catch((error:NodeJS.ErrnoException)=>{if(error.code!=='ENOENT')throw error;return undefined;});
 if(isolatedMarket&&(isolatedMarket.version!==1||isolatedMarket.session!==session||isolatedMarket.scenario!==scenario||isolatedMarket.chainId!==11155111||isolatedMarket.publicDepositsEnabled!==false))throw new Error('Isolated market identity changed');
 const poolDeployment=isolatedMarket?{address:isolatedMarket.pool}:await deployments.get('MatchedLendingPool'),tokenDeployment=await deployments.get('ConfidentialTestUSDC');
 const pool=await ethers.getContractAt('MatchedLendingPool',poolDeployment.address,borrower),token=await ethers.getContractAt('ConfidentialTestUSDC',tokenDeployment.address,borrower);
 // A load-balanced RPC can serve a node that has not yet seen a new contract.
 const settled=async<T>(read:()=>Promise<T>,empty:(value:T)=>boolean)=>{let value=await read();for(let attempt=0;attempt<12&&empty(value);attempt++){await new Promise(done=>setTimeout(done,5000));value=await read();}return value;};
 const runtimeHash=ethers.keccak256(await settled(()=>ethers.provider.getCode(poolDeployment.address),code=>code==='0x'));
 // Such a node also answers contract reads with nothing, which fails to decode.
 const patient=async<T>(read:()=>Promise<T>)=>{for(let attempt=0;;attempt++){try{return await read();}catch(error){if(attempt>=11||(error as {code?:string}).code!=='BAD_DATA')throw error;await new Promise(done=>setTimeout(done,5000));}}};
 const ceiling=await patient(async()=>{
 if(isolatedMarket){
  const receipt=await settled(()=>ethers.provider.getTransactionReceipt(isolatedMarket.deploymentTx),found=>!found);
  if(!receipt||receipt.status!==1||receipt.contractAddress?.toLowerCase()!==poolDeployment.address.toLowerCase()||receipt.blockHash!==isolatedMarket.deploymentBlockHash||(await ethers.provider.getBlock(receipt.blockNumber))?.hash!==receipt.blockHash||runtimeHash!==isolatedMarket.runtimeCodeHash||isolatedMarket.token.toLowerCase()!==tokenDeployment.address.toLowerCase()||Number(await pool.repaymentCutoff())!==isolatedMarket.repaymentCutoff||Number(await pool.settlementCutoff())!==isolatedMarket.settlementCutoff)throw new Error('Isolated deployment changed');
 }else if(poolDeployment.address.toLowerCase()!=='0x9f64452cee00181bafb52900da691c71b4bd2e78'||runtimeHash!=='0xff9ccc08e4cf6653d1402e52ded3b93301ad5a4704ef642cf381867eff5b4304')throw new Error('Legacy market mismatch');
 if((await pool.token()).toLowerCase()!==tokenDeployment.address.toLowerCase()||(await pool.owner()).toLowerCase()!==borrower.address.toLowerCase()||await pool.interestBps()!==200n)throw new Error('Pinned isolated market mismatch');
 // Fixed demo price and 50% LTV: half a cUSDC unit per zatoshi of minimum collateral.
 const half=BigInt(await pool.minimumCollateralZats())/2n;if(await pool.commonCeiling()!==half||![50_000n,10_500_000n].includes(half))throw new Error('Pinned isolated market mismatch');
 return half;
 });
 phase='live-fhevm-initialization';await fhevm.initializeCLIApi();if(fhevm.isMock)throw new Error('Live FHEVM required');await fhevm.assertCoprocessorInitialized(pool,'Private collateral test loan');
 let report:Evidence;try{report=await read(path);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;report={version:1,session,scenario,pool:poolDeployment.address,token:tokenDeployment.address,runtimeCodeHash:runtimeHash,borrower:borrowerAddress,loanId:ethers.hexlify(ethers.randomBytes(32)),offerId:ethers.hexlify(ethers.randomBytes(32)),custodyKey:`0x${frozen.custodyKey}`,transactions:{},completed:false};await durable(path,report);}
 if(report.pool.toLowerCase()!==poolDeployment.address.toLowerCase()||report.borrower.toLowerCase()!==borrowerAddress.toLowerCase()||report.custodyKey!==`0x${frozen.custodyKey}`)throw new Error('Saved run changed');
 const lock=await open(join(packets,'running.lock'),'wx',0o600);
 try{
 let lenderKey;const lenderFile=join(base,'lender','evm-test-wallet.json');
 try{lenderKey=(await read(lenderFile)).privateKey;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;const wallet=ethers.Wallet.createRandom();lenderKey=wallet.privateKey;const file=await open(lenderFile,'wx',0o600);try{await file.writeFile(JSON.stringify({network:'sepolia',privateKey:lenderKey}));await file.sync();}finally{await file.close();}}
 const lender=new ethers.Wallet(lenderKey,ethers.provider);
 async function receipt(hash:string){for(let i=0;i<30;i++){const r=await ethers.provider.getTransactionReceipt(hash);if(r){if(r.status!==1||(await ethers.provider.getBlock(r.blockNumber))?.hash!==r.blockHash)throw new Error('Receipt failed or reorganized');return r;}await new Promise(done=>setTimeout(done,4000));}throw new Error('Unknown outcome; preserve exact packet');}
 async function tx(stage:string,signer:Wallet,to:string,data:string,value=0n){
  phase=`transaction-${stage}`;
  const file=join(packets,`${stage}.json`);let packet;
  try{packet=await read(file);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT'||process.env.SICARA_ISOLATED_READ_ONLY==='1')throw e;
   const request:TransactionRequest={to,data,value};const gas=(await signer.estimateGas(request))*12n/10n+100_000n;if(gas>25_000_000n)throw new Error('Gas exceeds isolated ceiling');
   const raw=await signer.signTransaction(await signer.populateTransaction({...request,gasLimit:gas}));packet={raw,hash:ethers.keccak256(raw)};await durable(file,packet);}
  const parsed=ethers.Transaction.from(packet.raw);
  if(parsed.chainId!==11155111n||parsed.from?.toLowerCase()!==signer.address.toLowerCase()||parsed.to?.toLowerCase()!==to.toLowerCase()||parsed.data!==data||parsed.value!==value||ethers.keccak256(packet.raw)!==packet.hash)throw new Error('Exact packet binding changed');
  let found=await ethers.provider.getTransactionReceipt(packet.hash);
  if(!found&&process.env.SICARA_ISOLATED_READ_ONLY==='1')throw new Error('Read-only reconciliation requires an existing receipt');
  if(!found){try{await ethers.provider.broadcastTransaction(packet.raw);}catch{/* reconcile the exact pre-signed hash only */}found=await receipt(packet.hash);}
  if(found.status!==1||(await ethers.provider.getBlock(found.blockNumber))?.hash!==found.blockHash)throw new Error('Noncanonical transaction');
  report.transactions[stage]={hash:packet.hash,block:found.blockNumber,blockHash:found.blockHash};await durable(path,report);console.log(`${stage} confirmed: ${packet.hash}`);return found;
 }
 async function amount(handle:string,contract:string,signer:Wallet,expected:bigint){phase='encrypted-accounting-verification';for(let i=0;i<12;i++){try{if(await fhevm.userDecryptEuint(FhevmType.euint64,handle,contract,signer)===expected)return;}catch{/* bounded live coprocessor/KMS readiness */}await new Promise(done=>setTimeout(done,5000));}throw new Error('Private accounting not verified');}
 const poolAddress=poolDeployment.address,tokenAddress=tokenDeployment.address;
 if(step==='prepare-offer'){
  if(Number(await pool.repaymentCutoff())<=(await ethers.provider.getBlock('latest'))!.timestamp+600)throw new Error('Insufficient borrowing window; do not fund an expiring preparation');
  await tx('mintLenderTestTokens',borrower,tokenAddress,token.interface.encodeFunctionData('mint',[ethers.getAddress(lenderWallet!),ceiling]));
 }else if(step==='supply'){
  if(Number(await pool.repaymentCutoff())<=(await ethers.provider.getBlock('latest'))!.timestamp+600)throw new Error('Insufficient borrowing window; do not fund an expiring preparation');
  await tx('fundLenderGas',borrower,lender.address,'0x',ethers.parseEther('0.01'));
  await tx('mintLenderTestTokens',borrower,tokenAddress,token.interface.encodeFunctionData('mint',[lender.address,ceiling]));
  const until=(await ethers.provider.getBlock('latest'))!.timestamp+1800;
  // Pin permission timestamp before constructing its signed packet.
  const permissionMeta=join(packets,'permission-until.json');let permissionUntil:number;try{permissionUntil=(await read(permissionMeta)).until;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;permissionUntil=Number(until);await durable(permissionMeta,{until:permissionUntil});}
  await tx('lenderPermission',lender,tokenAddress,token.interface.encodeFunctionData('setOperator',[poolAddress,permissionUntil]));
  let encoded;const suppliedPacket=join(packets,'supply.json');try{encoded=ethers.Transaction.from((await read(suppliedPacket)).raw).data;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;const input=await fhevm.createEncryptedInput(poolAddress,lender.address).add64(ceiling).encrypt();encoded=pool.interface.encodeFunctionData('supply',[report.offerId,input.handles[0],input.inputProof]);}
  await tx('supply',lender,poolAddress,encoded);await amount((await pool.positionState(report.offerId)).available,poolAddress,lender,ceiling);report.supplyVerified=true;
 }else if(step==='attest'){
  // Fresh collateral admission above; the wallet then has the contract's short window.
  if(report.supplyVerified!==true||report.registered===true)throw new Error('Unregistered verified lender supply required');
  const now=(await ethers.provider.getBlock('latest'))!.timestamp;
  const a={loanId:report.loanId,borrower:borrowerAddress,claim:ethers.hexlify(ethers.randomBytes(32)),custodyKey:report.custodyKey,root:`0x${frozen.root}`,snapshotBlock:`0x${frozen.anchorHash}`,snapshotHeight:frozen.anchorHeight,proofHash:ethers.sha256(ethers.toUtf8Bytes(JSON.stringify(frozen))),validUntil:now+110};
  const types={Eligibility:[['loanId','bytes32'],['borrower','address'],['claim','bytes32'],['custodyKey','bytes32'],['root','bytes32'],['snapshotBlock','bytes32'],['snapshotHeight','uint64'],['proofHash','bytes32'],['validUntil','uint64']].map(([name,type])=>({name,type}))};
  const signature=await borrower.signTypedData({name:'SicaraCommonCeiling',version:'1',chainId:11155111,verifyingContract:poolAddress},types,a);
  await durable(join(base,'public',`${scenario}-wallet-eligibility.json`),{eligibility:a,signature});
 }else if(step==='mint-interest'){
  if(report.registered!==true)throw new Error('Verified registration required');
  // Mints are public, so this is always 2% of the ceiling. Minting 2% of the borrower's
  // actual principal would publish the private loan size.
  await tx('mintInterestTestTokens',borrower,tokenAddress,token.interface.encodeFunctionData('mint',[borrowerAddress,ceiling/50n]));
 }else if(step==='register'){
  if(report.supplyVerified!==true)throw new Error('Verified lender supply required');
  let encoded;try{encoded=ethers.Transaction.from((await read(join(packets,'register.json'))).raw).data;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;
   const now=(await ethers.provider.getBlock('latest'))!.timestamp;
   const a={loanId:report.loanId,borrower:borrower.address,claim:ethers.hexlify(ethers.randomBytes(32)),custodyKey:report.custodyKey,root:`0x${frozen.root}`,snapshotBlock:`0x${frozen.anchorHash}`,snapshotHeight:frozen.anchorHeight,proofHash:ethers.sha256(ethers.toUtf8Bytes(JSON.stringify(frozen))),validUntil:now+110};
   const types={Eligibility:[['loanId','bytes32'],['borrower','address'],['claim','bytes32'],['custodyKey','bytes32'],['root','bytes32'],['snapshotBlock','bytes32'],['snapshotHeight','uint64'],['proofHash','bytes32'],['validUntil','uint64']].map(([name,type])=>({name,type}))};
   const signature=await borrower.signTypedData({name:'SicaraCommonCeiling',version:'1',chainId:11155111,verifyingContract:poolAddress},types,a);report.eligibility=a;await durable(path,report);encoded=pool.interface.encodeFunctionData('registerAndMatch',[a,signature,report.offerId]);}
  const r=await tx('register',borrower,poolAddress,encoded);
  const binding={pool:poolAddress,runtimeCodeHash:runtimeHash,loanId:report.loanId,borrower:borrower.address,claim:report.eligibility!.claim,custodyKey:report.custodyKey,policy:await pool.policyHash(),registrationTx:r.hash,registrationBlockHash:r.blockHash,repaymentCutoff:Number(await pool.repaymentCutoff()),settlementCutoff:Number(await pool.settlementCutoff())};
  await durable(join(base,'public',`${scenario}-loan-binding.json`),binding);report.registered=true;
 }else if(step==='borrow'||step==='repay'){
  if(report.registered!==true)throw new Error('Verified registration required');
  if(step==='repay'){
   await tx('mintInterestTestTokens',borrower,tokenAddress,token.interface.encodeFunctionData('mint',[borrower.address,200n]));
   const permit=join(packets,'borrower-permission-until.json');let until;try{until=(await read(permit)).until;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;until=(await ethers.provider.getBlock('latest'))!.timestamp+1800;await durable(permit,{until});}
   await tx('borrowerPermission',borrower,tokenAddress,token.interface.encodeFunctionData('setOperator',[poolAddress,until]));
  }
  let encoded;try{encoded=ethers.Transaction.from((await read(join(packets,`${step}.json`))).raw).data;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;const input=await fhevm.createEncryptedInput(poolAddress,borrower.address).add64(step==='borrow'?10_000n:10_200n).encrypt();encoded=step==='borrow'?pool.interface.encodeFunctionData('borrow',[report.loanId,input.handles[0],input.inputProof]):pool.interface.encodeFunctionData('repay',[report.loanId,input.handles[0],input.inputProof]);}
  await tx(step,borrower,poolAddress,encoded);await amount((await pool.loanState(report.loanId)).debt,poolAddress,borrower,step==='borrow'?10_200n:0n);report[`${step}Verified`]=true;
 }else if(step==='settle'){
  if(report.repayVerified!==true)throw new Error('Verified full repayment required');
  await tx('requestSettlement',borrower,poolAddress,pool.interface.encodeFunctionData('requestSettlement',[report.loanId]));
  const state=await pool.loanState(report.loanId);const proof=await fhevm.publicDecrypt([state.settlementHandle]);
  if(proof.clearValues[state.settlementHandle as Hex]!==true)throw new Error('KMS has not established zero debt');
  const r=await tx('finalizeSettlement',borrower,poolAddress,pool.interface.encodeFunctionData('finalizeSettlement',[report.loanId,true,proof.decryptionProof]));
  const binding=await read(join(base,'public',`${scenario}-loan-binding.json`));binding.settlementTx=r.hash;await durable(join(base,'public',`${scenario}-loan-binding.json`),binding);report.settlementVerified=(await pool.loanState(report.loanId)).settled;
 }else if(step==='resolve'){
  if(report.borrowVerified!==true)throw new Error('Verified borrowing required for outcome test');
  const latest=(await ethers.provider.getBlock('latest'))!;
  if(latest.timestamp<Number(await pool.repaymentCutoff()))throw new Error('Repayment window is still open');
  await tx('requestResolution',borrower,poolAddress,pool.interface.encodeFunctionData('requestResolution',[report.loanId]));
  const handle=await pool.resolutionHandle(report.loanId);
  // The permission reaches the decryption network a little after this transaction is mined.
  const decrypted=async()=>{for(let attempt=0;;attempt++){try{return await fhevm.publicDecrypt([handle]);}catch(error){if(attempt>=11)throw error;await new Promise(done=>setTimeout(done,10_000));}}};
  const proof=await decrypted();
  const debtFree=proof.clearValues[handle as Hex];
  if(typeof debtFree!=='boolean'||debtFree!==(report.repayVerified===true))throw new Error('KMS debt outcome differs from verified test accounting');
  await tx('finalizeResolution',borrower,poolAddress,pool.interface.encodeFunctionData('finalizeResolution',[report.loanId,debtFree,proof.decryptionProof]));
  if(await pool.resolution(report.loanId)!==(debtFree?1n:2n))throw new Error('Immutable debt outcome not confirmed');
 }else if(step==='withdraw-unused'){
  // An expired preparation is not a defaulted loan. Return only this lender's
  // unmatched test liquidity; never unlock a matched position using local flags.
  const position=await pool.positionState(report.offerId);
  if(position.lender===ethers.ZeroAddress){
   // No offer ever entered this pool. A partial setup may have minted tokens
   // before its deadline expired. Revoke its allowance; preserve the wallet.
   if(report.registered||report.borrowVerified||report.supplyVerified||report.transactions.supply||position.loanId!==ethers.ZeroHash||await pool.offerForLoan(report.loanId)!==ethers.ZeroHash)throw new Error('Unexpected unsupplied position');
   try{await readFile(join(packets,'supply.json'));throw new Error('Signed supply must be reconciled first');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
   for(const [stage,evidence] of Object.entries(report.transactions)){
    if(!['fundLenderGas','mintLenderTestTokens','lenderPermission','revokeUnusedPermission'].includes(stage))throw new Error('Unexpected partial preparation transaction');
    const r=await ethers.provider.getTransactionReceipt(evidence.hash);
    if(!r||r.status!==1||r.blockHash!==evidence.blockHash||(await ethers.provider.getBlock(r.blockNumber))?.hash!==r.blockHash)throw new Error('Partial preparation receipt changed');
   }
   if(!report.transactions.mintLenderTestTokens||await ethers.provider.getTransactionCount(lender.address,'pending')!==await ethers.provider.getTransactionCount(lender.address,'latest'))throw new Error('Unknown lender transaction outcome');
   await amount(await token.confidentialBalanceOf(lender.address),tokenAddress,lender,ceiling);
   await tx('revokeUnusedPermission',lender,tokenAddress,token.interface.encodeFunctionData('setOperator',[poolAddress,0]));
   if(await token.isOperator(lender.address,poolAddress))throw new Error('Unused operator permission remains active');
   report.unsuppliedPreparationReconciled=true;
   await durable(path,report);console.log(JSON.stringify({session,scenario,step,verified:true,unsuppliedPreparationReconciled:true,publicDepositsEnabled:false}));return;
  }
  if(report.registered===true||report.borrowVerified===true||position.loanId!==ethers.ZeroHash||position.lender.toLowerCase()!==lender.address.toLowerCase()||await pool.offerForLoan(report.loanId)!==ethers.ZeroHash)throw new Error('Only an unmatched test offer can be cancelled');
  if(!report.transactions.withdrawUnusedOffer){await amount(position.available,poolAddress,lender,ceiling);await amount(position.earned,poolAddress,lender,0n);}
  await tx('withdrawUnusedOffer',lender,poolAddress,pool.interface.encodeFunctionData('withdrawAll',[report.offerId]));
  await amount((await pool.positionState(report.offerId)).available,poolAddress,lender,0n);
  await amount(await token.confidentialBalanceOf(lender.address),tokenAddress,lender,ceiling);
  report.unmatchedOfferWithdrawn=true;
 }else if(step==='withdraw'){
  if(!(await pool.loanState(report.loanId)).settled)throw new Error('Verified settlement required');
  const position=await pool.positionState(report.offerId);
  // A connected borrower chooses a private principal, so the lender learns its earned
  // interest here rather than expecting one value. It may be zero for an undrawn loan.
  let earned=200n;
  if(wallet){phase='encrypted-accounting-verification';earned=-1n;for(let i=0;i<12&&earned<0n;i++){try{earned=await fhevm.userDecryptEuint(FhevmType.euint64,position.earned,poolAddress,lender);}catch{await new Promise(done=>setTimeout(done,5000));}}if(earned<0n||earned>ceiling/50n)throw new Error('Earned interest outside the ceiling');}
  else await amount(position.earned,poolAddress,lender,200n);
  if(!report.transactions.withdrawPrincipalAndInterest)await amount(position.available,poolAddress,lender,ceiling+earned);
  await tx('withdrawPrincipalAndInterest',lender,poolAddress,pool.interface.encodeFunctionData('withdrawAll',[report.offerId]));await amount((await pool.positionState(report.offerId)).available,poolAddress,lender,0n);await amount(await token.confidentialBalanceOf(lender.address),tokenAddress,lender,ceiling+earned);report.interestDeliveryVerified=true;
 }
 await durable(path,report);console.log(JSON.stringify({session,scenario,step,verified:true,privateCollateralReturnVerified:false,publicDepositsEnabled:false}));
 }finally{await lock.close();const {unlink}=await import('node:fs/promises');await unlink(join(packets,'running.lock'));}
}
void main().catch((error:unknown)=>{console.error(`Isolated private loan stopped at ${phase}. Preserve packets and reconcile exact hashes before retrying.`);
 // A failed native run carries its stderr in the message, so that phase logs only its name.
 if(error instanceof Error){const e=error as Error&{code?:string;shortMessage?:string};console.error(JSON.stringify({name:e.name,code:e.code,reason:phase==='native-borrow-window-admission'?undefined:(e.shortMessage??e.message).replace(/https?:\/\/[^ ]+/g,'[endpoint]').slice(0,160)}));}
 process.exitCode=1;});
