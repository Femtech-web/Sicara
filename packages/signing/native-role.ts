import {nativeCall} from '../shared/native-process';
import {assertLocalConsent} from '../custody/local-consent';
export type RoundRequest={action:'commit'|'package'|'share'|'finish'|'transparent';job:string;package?:string;commitments?:Record<string,string>;shares?:Record<string,string>;admission?:string;authorization?:string;partner?:'cosigner'|'lender'};
/** Child receives a role directory, never another role's path or app secrets. */
export async function nativeRole(binary:string,home:string,request:RoundRequest,signal?:AbortSignal):Promise<Record<string,unknown>>{
 await assertLocalConsent(home,request.job);
 return nativeCall(binary,['--role-round',home],request,signal);
}
