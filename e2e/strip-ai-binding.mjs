// CI only: remove the top-level Workers AI binding from wrangler.jsonc before
// end-to-end tests.
//
// Workers AI has no local simulator, so `wrangler pages dev` always opens a
// remote session for it, which needs Cloudflare credentials. CI deliberately
// gives the Cloudflare token only to the migrate and deploy steps. Voice
// transcription (the only AI user) is not covered by e2e tests. The deploy
// workflow restores the file with `git checkout` before it builds and deploys.

import { readFileSync, writeFileSync } from 'node:fs';

const path = 'wrangler.jsonc';
const before = readFileSync(path, 'utf8');
const after = before.replace(/\n\t"ai": \{\n\t\t"binding": "AI"\n\t\},\n/, '\n');
if (after === before) {
	console.error('strip-ai-binding: top-level "ai" block not found; update this script.');
	process.exit(1);
}
writeFileSync(path, after);
console.log('strip-ai-binding: removed the top-level AI binding for this test run.');
