/** Prints which ports each participant forwards from which peer. Public information only. */
import {tunnelPlan} from '../../packages/participant/enrollment-join';
console.log(JSON.stringify({client:tunnelPlan('client'),cosigner:tunnelPlan('cosigner'),lender:tunnelPlan('lender')}));
