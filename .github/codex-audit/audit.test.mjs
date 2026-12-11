import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPayload, decide, documentationOnly, findExactCI, validateInput } from './audit.mjs';

const sha = 'a'.repeat(40);
const ref = 'refs/heads/dev/feature';
const id = '110099aa-0123-4bbb-8888-eeecccaaa123';
const input = validateInput(sha, ref, id);
const review = { passed: true, summary: '已核对调用方。', findings: [] };
const passedCI = { id: 401, status: 'completed', conclusion: 'success' };
const evidence = { patchComplete: true, documentationOnly: false, ci: passedCI };

test('a full commit SHA, branch and delivery are required', () => {
  assert.throws(() => validateInput('main', ref, id));
  assert.throws(() => validateInput('0'.repeat(40), ref, id));
  assert.throws(() => validateInput(sha, 'refs/tags/v1', id));
  assert.throws(() => validateInput(sha, ref, 'wrong'));
});

test('only ordinary repository docs are eligible for a documentation-only verdict', () => {
  assert.equal(documentationOnly(['docs/guide.md', 'xiongbao/README.md']), true);
  assert.equal(documentationOnly(['docs/guide.md', '.github/workflows/ci.yml']), false);
  assert.equal(documentationOnly(['docs/.config.md']), false);
  assert.equal(documentationOnly([]), false);
});

test('an old SHA, a fork and a synthetic pull request merge do not supply exact CI', () => {
  const base = {
    head_sha: sha,
    head_repository: { full_name: 'canquedehuiyi-cpu/xiongbao' },
    run_number: 44,
    run_attempt: 2,
    event: 'push',
  };
  const wrong = [
    { ...base, head_sha: 'f'.repeat(40), run_number: 70 },
    { ...base, head_repository: { full_name: 'other/xiongbao' }, run_number: 80 },
    { ...base, event: 'pull_request', run_number: 90 },
  ];
  assert.equal(findExactCI(wrong, sha), null);
  assert.equal(findExactCI([...wrong, { ...base, run_attempt: 1 }, base], sha), base);
});

test('pass requires review and evidence, including completed successful CI for code', () => {
  assert.equal(decide(evidence, review).passed, true);
  assert.equal(decide(evidence, null).passed, false);
  assert.equal(decide(null, review).passed, false);
  assert.equal(decide({ ...evidence, patchComplete: false }, review).passed, false);
  assert.equal(decide({ ...evidence, ci: null }, review).passed, false);
  assert.equal(decide({ ...evidence, ci: { ...passedCI, status: 'in_progress' } }, review).passed, false);
  assert.equal(decide({ ...evidence, ci: { ...passedCI, conclusion: 'failure' } }, review).passed, false);
  assert.equal(decide({ ...evidence, documentationOnly: true, ci: null }, review).passed, true);
});

test('blockers make a check fail even if the review claims pass', () => {
  const findings = [{ blocking: true, path: 'app/file.ts', line: 42, detail: '权限在调用后才检查。' }];
  const verdict = decide(evidence, { ...review, findings });
  assert.equal(verdict.passed, false);
  const check = checkPayload(input, verdict, '10', '1');
  assert.equal(check.head_sha, sha);
  assert.equal(check.conclusion, 'failure');
  assert.equal(check.output.title, '不通过');
  assert.match(check.output.summary, /GPT-6\.2 ASTRA|gpt-6\.2-astra/);
  assert.match(check.output.summary, /MAX/);
  assert.match(check.output.summary, /app\/file\.ts 第 42 行/);
});
