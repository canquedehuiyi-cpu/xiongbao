import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditQueue, eventToWork, handler, retryDelay } from '../../ops/codex-audit-webhook/worker.mjs';

const repo = { id: 1470209035, full_name: 'canquedehuiyi-cpu/xiongbao' };
const sha = 'a'.repeat(40);
const first = 'b'.repeat(40);
const other = 'c'.repeat(40);
const ref = 'refs/heads/any-user/old-feature';
const id = '110099aa-0123-4bbb-8888-eeecccaaa123';
const data = { repository: repo, ref, before: other, after: sha, commits: [{ id: first }, { id: sha }] };
const secret = 'github-actions-fake-demo-signing-value';

async function signed(body, event, delivery = id, useSecret = secret) {
  const raw = JSON.stringify(body);
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(useSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const mac = Buffer.from(await crypto.subtle.sign('HMAC', key, encoder.encode(raw))).toString('hex');
  return new Request('https://receiver.test/github/push', {
    method: 'POST',
    headers: {
      'x-github-event': event,
      'x-github-delivery': delivery,
      'x-hub-signature-256': 'sha256=' + mac,
    },
    body: raw,
  });
}

function fakeStorage() {
  const records = new Map();
  let alarm = null;
  const storage = {
    get: async (key) => records.get(key),
    put: async (key, value) => records.set(key, structuredClone(value)),
    delete: async (key) => records.delete(key),
    list: async ({ prefix, limit }) => new Map(
      [...records].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a.localeCompare(b)).slice(0, limit),
    ),
    setAlarm: async (at) => { alarm = at; },
    transaction: async (work) => work(storage),
  };
  return { storage, records, alarm: () => alarm };
}

function environment(queue) {
  return {
    GITHUB_WEBHOOK_SECRET: secret,
    GH_AUDIT_DISPATCH_TOKEN: 'test-value',
    AUDIT_QUEUE: {
      idFromName: () => 'queue',
      get: () => ({ fetch: (url, options) => queue.fetch(new Request(url, options)) }),
    },
  };
}

test('signed pushes from any sender and branch include every pushed SHA', () => {
  const work = eventToWork('push', { ...data, sender: { login: 'someone-else' } }, id, 'test');
  assert.deepEqual(work.candidates, [first, sha]);
  assert.equal(work.ref, ref);
  const created = eventToWork('push', { ...data, before: '0'.repeat(40), commits: [] }, id, 'test');
  assert.deepEqual(created.candidates, [sha]);
  assert.equal(eventToWork('push', { ...data, deleted: true }, id, 'test'), null);
  assert.equal(eventToWork('push', { ...data, ref: 'refs/tags/v1' }, id, 'test'), null);
});

test('a truncated push retains the immutable range for follow-up', () => {
  const work = eventToWork('push', { ...data, size: 3, forced: true }, id, 'test');
  assert.deepEqual(work.range, { before: other, after: sha });
});

test('CI completion refreshes the same commit only for the configured delivery CI', () => {
  const run = {
    workflow_id: 436386141, head_sha: sha, head_branch: 'main',
    head_repository: repo, event: 'push',
  };
  const event = { repository: repo, action: 'completed', workflow_run: run };
  assert.deepEqual(eventToWork('workflow_run', event, id, 'test').candidates, [sha]);
  assert.equal(eventToWork('workflow_run', { ...event, workflow_run: { ...run, workflow_id: 9 } }, id, 'test'), null);
});

test('HMAC rejects a wrong secret and duplicate deliveries are queued once', async () => {
  const fixture = fakeStorage();
  const env = environment({
    fetch(request) { return new AuditQueue({ storage: fixture.storage }, env).fetch(request); },
  });
  assert.equal((await handler.fetch(await signed(data, 'push', id, 'wrong-secret'), env)).status, 401);
  assert.equal((await handler.fetch(await signed({ repository: repo }, 'ping'), env)).status, 204);
  assert.equal((await handler.fetch(await signed({ ...data, repository: { ...repo, id: 42 } }, 'push'), env)).status, 422);
  assert.equal((await handler.fetch(await signed(data, 'push'), env)).status, 202);
  const duplicateID = '110099aa-0123-4bbb-8888-eeecccaaa999';
  assert.equal((await handler.fetch(await signed(data, 'push', duplicateID), env)).status, 202);
  assert.equal([...fixture.records.keys()].filter((key) => key.startsWith('pending:')).length, 1);
  assert.ok(fixture.alarm() > 0);
});

test('a failed cloud dispatch stays queued for retry; a successful attempt only targets the control branch', async (t) => {
  const fixture = fakeStorage();
  const env = environment({
    fetch(request) { return new AuditQueue({ storage: fixture.storage }, env).fetch(request); },
  });
  const queue = new AuditQueue({ storage: fixture.storage }, env);
  await handler.fetch(await signed({ ...data, commits: [{ id: sha }] }, 'push'), env);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Response(null, { status: requests.length === 1 ? 503 : 204 });
  });
  await queue.alarm();
  const pending = [...fixture.records.keys()].find((key) => key.startsWith('pending:'));
  assert.ok(pending);
  assert.equal(fixture.records.get(pending).failures, 1);
  assert.ok(retryDelay(1) >= 5000);
  const later = fixture.alarm() + 1;
  t.mock.method(Date, 'now', () => later);
  await queue.alarm();
  assert.equal([...fixture.records.keys()].filter((key) => key.startsWith('pending:')).length, 0);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].url.endsWith('/actions/workflows/codex-push-audit.yml/dispatches'));
  assert.deepEqual(requests[1].body, { ref: 'codex/audit-control', inputs: { sha, push_ref: ref, delivery: id } });
});
