import sourceOutage from '../../../../docs/results/2026-11-05/drills/source-outage.json';
import signerOutage from '../../../../docs/results/2026-11-05/drills/signer-outage.json';
import conflictingChain from '../../../../docs/results/2026-11-05/drills/conflicting-chain.json';
import lostSendResponse from '../../../../docs/results/2026-11-05/drills/lost-send-response.json';
import duplicateRequest from '../../../../docs/results/2026-11-05/drills/duplicate-request.json';
import restoredJournal from '../../../../docs/results/2026-11-05/drills/restored-journal.json';
import reorg from '../../../../docs/results/2026-11-05/drills/reorg.json';

type DrillFile={id:string;method:string;passed:boolean;checks:{name:string;passed:boolean}[]};
const files:DrillFile[]=[sourceOutage,signerOutage,conflictingChain,lostSendResponse,duplicateRequest,restoredJournal,reorg];
export default files;
