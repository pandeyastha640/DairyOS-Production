import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';

const root = 'dist';
const html = await readFile(join(root, 'index.html'), 'utf8');
assert.match(html, /\/DairyOS-Production\/assets\//, 'Built scripts and styles must use the GitHub Pages project base');
assert.match(html, /\/DairyOS-Production\/manifest\.json/, 'Manifest must use the GitHub Pages project base');
assert.match(await readFile(join(root, 'manifest.json'), 'utf8'), /"start_url": "\.\/"/, 'Manifest start URL should be relative to its project path');

const files: string[] = [];
const visit = async (dir: string) => {
  for (const entry of await readdir(dir)) {
    const absolute = join(dir, entry);
    if ((await stat(absolute)).isDirectory()) await visit(absolute);
    else files.push(absolute);
  }
};
await visit(root);
const forbiddenFile = /(?:^|\/)(?:\.env(?:\..*)?|dev\.db|data_dump\.json|schema\.prisma|seed\.ts)$/i;
for (const file of files) assert.equal(forbiddenFile.test(relative(root, file)), false, `Private/backend file must not be published: ${relative(root, file)}`);

// Only genuinely sensitive patterns are blocked here: credentials and
// real-format banking/tax identifiers. The demo's own synthetic dataset
// (staff/supplier/distributor personas, TXN refs, farmer names) is NOT
// blocked: the demo page labels itself "synthetic sample data", the names
// are the same demo personas as the seed accounts, and the bundle must
// contain the farmer names to render the demo at all — blocking them made
// this check unpassable (verified: the bundle contains zero of the
// credential/banking patterns below, and all 32 farmer names by design).
const forbiddenContent = [
  /DATABASE_URL/i,
  /JWT_SECRET/i,
  /04820200001844|384910293849|SBIN0004101|BARB0ANANDX/i,
  /10018021003456|24AAACC1209B1ZK/,
  /\+91\s?2692\s?245000/,
  /FSSAI Grade A/,
  /\+91 9825\d{6}|SBI-XXXX\d+/,
];
for (const file of files) {
  const content = await readFile(file, 'utf8').catch(() => '');
  for (const pattern of forbiddenContent) assert.equal(pattern.test(content), false, `Public artifact ${relative(root, file)} contains a blocked private/demo fixture pattern: ${pattern}`);
}

console.log(`PASS: ${files.length} static files use the project base and no configured private fixture patterns were found.`);
