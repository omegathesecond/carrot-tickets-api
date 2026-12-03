// node scripts/sync-registration.mjs /absolute/dashboard-checkout /absolute/website-checkout
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const api=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const [dashboard,website]=process.argv.slice(2);
if(!dashboard||!website) throw new Error('Pass dashboard and website checkout paths');
const core=readFileSync(resolve(api,'src/registration/form.ts'),'utf8');
const renderer=readFileSync(resolve(dashboard,'src/registration/RegistrationFields.tsx'),'utf8');
for(const target of [dashboard,website]) {
 mkdirSync(resolve(target,'src/registration'),{recursive:true});
 writeFileSync(resolve(target,'src/registration/form.ts'),'// Generated from carrot-tickets-api/src/registration/form.ts; run sync-registration.mjs to update.\n'+core);
}
writeFileSync(resolve(website,'src/registration/RegistrationFields.tsx'),'// Generated from carrot-tickets-dashboard/src/registration/RegistrationFields.tsx.\n'+renderer);

writeFileSync(resolve(website,'src/registration/RegistrationAttendees.tsx'),'// Generated from carrot-tickets-dashboard/src/registration/RegistrationAttendees.tsx.\n'+readFileSync(resolve(dashboard,'src/registration/RegistrationAttendees.tsx'),'utf8'));
