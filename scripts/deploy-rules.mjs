// Merge this game's block (firestore.rules) into the LIVE ruleset of the shared gopinath-apps
// project, leaving every other app's rules untouched. Saves the previous rules to .rules-backup.txt.
// Usage: npm run rules:deploy          (add -- --dry to print the merged rules without publishing)
import { readFileSync, writeFileSync } from 'node:fs';
import { cert, initializeApp } from 'firebase-admin/app';
import { getSecurityRules } from 'firebase-admin/security-rules';

const key = JSON.parse(readFileSync(process.env.FIREBASE_KEY_FILE ?? 'firebase-service-account.json', 'utf8'));
initializeApp({ credential: cert(key), projectId: key.project_id });
const rules = getSecurityRules();
const block = readFileSync('firestore.rules', 'utf8').trimEnd();
const current = (await rules.getFirestoreRuleset()).source[0].content;
writeFileSync('.rules-backup.txt', current);
const RE = /^[ \t]*\/\/ ── WATER SORT BATTLE \(begin\)[\s\S]*?\/\/ ── WATER SORT BATTLE \(end\)[^\n]*\n?/m;
let merged;
if (RE.test(current)) merged = current.replace(RE, block + '\n');
else {
  const m = current.match(/match\s+\/databases\/\{[^}]+\}\/documents\s*\{\n?/);
  if (!m) throw new Error('Could not find the documents block in the live rules');
  const at = m.index + m[0].length;
  merged = current.slice(0, at) + '\n' + block + '\n\n' + current.slice(at);
}
if (process.argv.includes('--dry')) { console.log(merged); process.exit(0); }
const rs = await rules.releaseFirestoreRulesetFromSource(merged);
console.log(`Released merged rules ${rs.name} to ${key.project_id} (previous rules saved to .rules-backup.txt)`);
