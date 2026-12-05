import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

// A separate process owns the literal LM Studio port, then starts clean server processes for both
// runtimes. No vi.mock, test transport, system credentials, existing local model, or skipped check.
it('accepts the same bounded Theia proposal on real Senpi and Pi, and reviews it across process restarts',async()=>{
  const script=fileURLToPath(new URL('../../../scripts/test-theia-native-comparison.mjs',import.meta.url));
  const stdout=await promisify(execFile)(process.execPath,[script],{timeout:270_000,maxBuffer:512*1024})
    .then(r=>r.stdout,e=>{throw new Error('Native A/B acceptance failed: '+(e.stdout||e.message));});
  const receipt=JSON.parse(stdout);
  expect(receipt.result).toBe('pass');
  expect(receipt.engines.map((r:{runtime:string})=>r.runtime)).toEqual(['senpi','pi']);
  expect(receipt.sameValidatedProposal).toBe(true);
  for(const direction of ['senpiToPi','piToSenpi']) expect(receipt.restartReview[direction]).toEqual([200,409,404]);
},280_000);
