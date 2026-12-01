/** The funded test loans, from the public records in docs/results. Parsed at build time, so a malformed record fails the build. */
import {outcomeOf,parseInclusions,parseLoanRecord,type Inclusion,type LoanRecord,type Outcome} from '@sicara/model/public-evidence';
import {parseReplay,type Replay} from './replay';
import newApp from '../../../../docs/results/2026-11-24/acceptance-ui.json';
import proofs1124 from '../../../../docs/results/2026-11-24/zcash-proofs.json';
import replayNewApp from '../../../../docs/results/2026-11-24/replay-ui.json';
import normal from '../../../../docs/results/2026-11-05/acceptance-normal.json';
import unpaid from '../../../../docs/results/2026-11-05/acceptance-default.json';
import backup from '../../../../docs/results/2026-11-05/acceptance-backup.json';
import max from '../../../../docs/results/2026-11-05/acceptance-max.json';
import proofs1105 from '../../../../docs/results/2026-11-05/zcash-proofs.json';
import replayNormal from '../../../../docs/results/2026-11-05/replay-normal.json';
import replayUnpaid from '../../../../docs/results/2026-11-05/replay-default.json';
import replayBackup from '../../../../docs/results/2026-11-05/replay-backup.json';
import replayMax from '../../../../docs/results/2026-11-05/replay-max.json';
import drillFiles from './drills';
import readinessSnapshot from '../../../../docs/results/2026-11-24/readiness.json';

export type RecordedLoan={id:string;title:string;summary:string;borrowed:string;date:string;outcome:Outcome;record:LoanRecord;replay:Replay;proofs:Inclusion[]};

function loan(id:string,title:string,summary:string,borrowed:string,date:string,record:unknown,replay:unknown,proofs:unknown):RecordedLoan{
 const r=parseLoanRecord(record),p=parseReplay(replay);
 if(p.loan!==r.loan)throw new Error(`Replay ${id} belongs to another loan`);
 return {id,title,summary,borrowed,date,outcome:outcomeOf(r),record:r,replay:p,proofs:parseInclusions(proofs)};
}

export const recordedLoans:RecordedLoan[]=[
 loan('ui','Through the new app','Borrowed and repaid through the redesigned app, with every signer also checking Zcash blocks against Seam’s relay.','1.00','Nov 24',newApp,replayNewApp,proofs1124),
 loan('normal','A standard loan','Borrowed, repaid with 2% interest, and the ZEC came back.','1.00','Nov 5',normal,replayNormal,proofs1105),
 loan('default','The borrower doesn’t repay','Never repaid. After the deadline and the time lock, the lender claimed the minimum collateral and the rest went back to the borrower.','1.00','Nov 5',unpaid,replayUnpaid,proofs1105),
 loan('backup','The return is missed','Repaid, then returned through the backup route: the time-locked default moved the collateral into escrow, and the borrower and co-signer signed the refund.','1.00','Nov 5',backup,replayBackup,proofs1105),
 loan('max','The full limit','Borrowed the full limit, repaid, and the ZEC came back, in 36 minutes.','10.29','Nov 6',max,replayMax,proofs1105),
];

export type Drill={id:string;title:string;method:'live'|'simulated';passed:boolean;checks:{name:string;passed:boolean}[]};
const drillTitles:Record<string,string>={
 'source-outage':'A Zcash data source goes down mid-check','signer-outage':'The co-signer stops during signing','conflicting-chain':'Sources disagree about the chain',
 'lost-send-response':'A send’s response is lost','duplicate-request':'The same request arrives twice','restored-journal':'A signer is restored from an old backup',
 reorg:'The chain reorganizes',
};
export const drills:Drill[]=drillFiles.map(d=>({id:d.id,title:drillTitles[d.id]??d.id,method:d.method==='live'?'live':'simulated',passed:d.passed===true,checks:d.checks}));

const gateTitles:Record<string,string>={'independent-operators':'Three independent people run the signers','normal-loan':'A repaid loan verified on chain','unpaid-default':'An unpaid loan verified on chain','backup-return':'A backup return verified on chain','failure-drills':'Every failure drill passed','live-sources':'Zcash sources and the relay agree now'};
/** The gates that keep new-user deposits closed, as `make readiness` last read them. */
export const readiness={checkedAt:readinessSnapshot.checkedAt,ready:readinessSnapshot.ready,gates:readinessSnapshot.gates.map(g=>({...g,title:gateTitles[g.id]??g.id}))};
