/** Operator-pinned verification policy. Availability never downgrades trust. */
import {BaseError,BlockNotFoundError,HttpRequestError,RpcError,TimeoutError,TransactionReceiptNotFoundError} from 'viem';
import {nativeCall} from '../shared/native-process';
export type ChainTrust='trusted-single-server-test-only'|'cross-checked-trusted-rpc'|'mined-anchor-second-operator';
export const chainSources=[
 ['https://testnet.zec.rocks:443','zec.rocks'],['https://zaino.testnet.unsafe.zec.rocks:443','zec.rocks'],
 ['https://lightwalletd.testnet.electriccoin.co:9067','ecc'],['https://lwd.testnet.zec.pro:443','zec.pro'],
 ['https://zcash-testnet.chainsafe.dev:443','zec.rocks'],['https://lightwalletd.testnet.cipherscan.app:443','cipherscan'],
] as const;
export class VerificationUnavailable extends Error{constructor(){super('Zcash verification is temporarily unavailable. Preserve the same loan and retry later.');}}
/** A failing or lagging Sepolia RPC says nothing about a loan, so it means wait. It cannot
 * sign anything either way: signing still needs every check to pass. */
export const rpcOutage=(e:unknown)=>e instanceof BaseError&&e.walk(c=>c instanceof HttpRequestError||c instanceof TimeoutError||c instanceof RpcError||c instanceof TransactionReceiptNotFoundError||c instanceof BlockNotFoundError)!==null;
export function chainTrust(value:unknown):ChainTrust{if(value!=='trusted-single-server-test-only'&&value!=='cross-checked-trusted-rpc'&&value!=='mined-anchor-second-operator')throw new Error('Unknown chain-verification policy');return value;}
export type AnchorRequest={height:number;blockHash:string;root:string;expiry:number;utxo?:unknown;escrow?:unknown};
export function assertChainObservation(value:Record<string,unknown>,request:AnchorRequest,trust:ChainTrust,now=Date.now()){
 const policy=chainTrust(trust);
 // Only an explicitly matching policy can report temporary unavailability.
 if(value.kind!==policy||value.network!=='zcash-testnet'||value.broadcastEnabled!==false)throw new Error('Chain observation policy changed');
 if(value.state==='verification-unavailable')throw new VerificationUnavailable();
 if(value.state!=='verified'||value.height!==request.height||value.blockHash!==request.blockHash||value.root!==request.root||!Number.isSafeInteger(value.tipHeight)||Number(value.tipHeight)<request.height+9||request.expiry!==0&&Number(value.tipHeight)+20>=request.expiry||!Number.isSafeInteger(value.observedAt)||Number(value.observedAt)>now||now-Number(value.observedAt)>30000||value.canonicalConsensusProven!==false||request.utxo!==undefined&&value.utxoVerified!==true||request.escrow!==undefined&&value.escrowVerified!==true)throw new Error('Chain observation not admitted');
 if(!Array.isArray(value.sources)||!Number.isSafeInteger(value.independentSources))throw new Error('Missing source evidence');
 const endpoints=new Set<string>(),operators=new Set<string>();for(const source of value.sources){if(!source||typeof source!=='object'||Object.keys(source).sort().join(',')!=='operator,source')throw new Error('Invalid source evidence');const pin=chainSources.find(([url,operator])=>source.source===url&&source.operator===operator);if(!pin||endpoints.has(pin[0]))throw new Error('Unpinned or duplicate source');endpoints.add(pin[0]);operators.add(pin[1]);}
 if(value.independentSources!==operators.size||operators.size<(trust==='cross-checked-trusted-rpc'?2:1)||trust!=='cross-checked-trusted-rpc'&&(endpoints.size!==1||!endpoints.has(chainSources[0][0])))throw new Error('Insufficient independent source agreement');
 return value;
}
export async function observeRoleAnchor(binary:string,request:AnchorRequest,trust:ChainTrust){const policy=chainTrust(trust),result=await nativeCall(binary,['--role-anchor',...(policy==='trusted-single-server-test-only'?['--trusted-test-source']:policy==='mined-anchor-second-operator'?['--mined-anchor-route']:[])],request);return assertChainObservation(result,request,policy);}
export function enrollmentChainTrust(pin:{chainTrust?:unknown}):ChainTrust{return chainTrust(pin.chainTrust??'trusted-single-server-test-only');}
