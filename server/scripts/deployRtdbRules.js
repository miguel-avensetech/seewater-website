// Uploads firebase/database.rules.json to the project's Realtime Database
// (same effect as `firebase deploy --only database`, using the service account).
//
//   npm run deploy-rtdb-rules
import { readFile } from 'node:fs/promises';
import { adminDatabase } from '../src/lib/firebaseAdmin.js';

const rules = await readFile(new URL('../../firebase/database.rules.json', import.meta.url), 'utf8');
JSON.parse(rules); // fail early on a syntax error
await adminDatabase().setRules(rules);
console.log('Realtime Database rules deployed.');
process.exit(0);
