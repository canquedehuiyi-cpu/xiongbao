const repo = 'canquedehuiyi-cpu/xiongbao';
const repositoryId = 1470209035;
const deliveryCI = 436386141;
const workflow = 'codex-push-audit.yml';
const controlBranch = 'codex/audit-control';
const githubAPI = 'https://api.github.com/repos/' + repo;
const shaPattern = /^(?!0{40})[a-f0-9]{40}$/;
const emptySHA = '0'.repeat(40);
const branchPattern = /^refs\/heads\/[^\r\n]{1,512}$/;
const deliveryPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const bodyLimit = 25 * 1024 * 1024;
const pendingPrefix = 'pending:';

const encoder = new TextEncoder();

async function verifySignature(raw, signature, secret) {
  if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const bytes = Uint8Array.from(signature.slice(7).match(/../g), (hex) => Number.parseInt(hex, 16));
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  );
  return crypto.subtle.verify('HMAC', key, bytes, raw);
}

export function eventToWork(type, payload, delivery, key) {
  if (payload?.repository?.id !== repositoryId || payload.repository.full_name !== repo) {
    throw new Error('Unexpected repository.');
  }
  if (type === 'ping') return null;
  if (type === 'workflow_run') {
    const run = payload.workflow_run;
    if (payload.action !== 'completed' || run?.workflow_id !== deliveryCI ||
        run?.head_repository?.id !== repositoryId || !run.head_branch ||
        !['push', 'workflow_dispatch'].includes(run.event)) return null;
    const ref = 'refs/heads/' + run.head_branch;
    if (!shaPattern.test(run.head_sha) || !branchPattern.test(ref)) throw new Error('Invalid CI event.');
    return { key, delivery, ref, candidates: [run.head_sha], range: null };
  }
  if (type !== 'push') return null;
  if (payload.deleted || !String(payload.ref).startsWith('refs/heads/')) return null;
  if (!branchPattern.test(payload.ref) || !shaPattern.test(payload.after) ||
      !/^[a-f0-9]{40}$/.test(payload.before) ||
      !Array.isArray(payload.commits) || payload.commits.length > 2048 ||
      payload.commits.some((commit) => !shaPattern.test(commit?.id))) {
    throw new Error('Invalid push event.');
  }

  const candidates = [...new Set([...payload.commits.map((commit) => commit.id), payload.after])];
  const needsPaging = payload.commits.length === 2048 ||
    (Number.isSafeInteger(payload.size) && payload.size > payload.commits.length);
  return {
    key,
    delivery,
    ref: payload.ref,
    candidates,
    range: needsPaging ? { before: payload.before, after: payload.after } : null,
  };
}

export const handler = {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/healthz' && request.method === 'GET') {
      return Response.json({ ready: Boolean(env.GITHUB_WEBHOOK_SECRET && env.GH_AUDIT_DISPATCH_TOKEN) });
    }
    if (path !== '/github/push') return new Response(null, { status: 404 });
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    if (!env.GITHUB_WEBHOOK_SECRET || !env.GH_AUDIT_DISPATCH_TOKEN) {
      return new Response('Webhook is not configured.', { status: 503 });
    }
    const signature = request.headers.get('x-hub-signature-256') ?? '';
    if (!/^sha256=[a-f0-9]{64}$/.test(signature)) return new Response(null, { status: 401 });
    if (Number(request.headers.get('content-length')) > bodyLimit) return new Response(null, { status: 413 });
    const raw = await request.arrayBuffer();
    if (raw.byteLength > bodyLimit) return new Response(null, { status: 413 });
    if (!(await verifySignature(raw, signature, env.GITHUB_WEBHOOK_SECRET))) {
      return new Response(null, { status: 401 });
    }

    const delivery = request.headers.get('x-github-delivery') ?? '';
    if (!deliveryPattern.test(delivery)) return new Response('Invalid delivery ID.', { status: 400 });
    const eventType = request.headers.get('x-github-event') ?? '';
    let work;
    try {
      work = eventToWork(eventType, JSON.parse(new TextDecoder().decode(raw)), delivery, signature.slice(7));
    } catch {
      return new Response('Invalid repository event.', { status: 422 });
    }
    if (!work) return new Response(null, { status: 204 });

    const queue = env.AUDIT_QUEUE.get(env.AUDIT_QUEUE.idFromName(repo));
    return queue.fetch('https://audit-queue.internal/enqueue', {
      method: 'POST',
      body: JSON.stringify(work),
    });
  },
};

export default handler;

function queueKey(time, hash) {
  return pendingPrefix + String(time).padStart(15, '0') + ':' + hash;
}

const dueAt = (key) => Number(key.slice(pendingPrefix.length, pendingPrefix.length + 15));

async function arrangeAlarm(storage) {
  const next = (await storage.list({ prefix: pendingPrefix, limit: 1 })).keys().next().value;
  if (next) await storage.setAlarm(Math.max(Date.now(), dueAt(next)));
}

export function retryDelay(failures) {
  return Math.min(30 * 60_000, 5000 * 2 ** Math.min(10, failures - 1));
}

function rest(env, path, method = 'GET', body = null) {
  return fetch(githubAPI + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + env.GH_AUDIT_DISPATCH_TOKEN,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
      'User-Agent': 'xiongbao-codex-audit',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25_000),
  });
}

export async function dispatchCommit(env, item, sha) {
  const result = await rest(env, '/actions/workflows/' + workflow + '/dispatches', 'POST', {
    ref: controlBranch,
    inputs: { sha, push_ref: item.event.ref, delivery: item.event.delivery },
  });
  if (!result.ok) throw new Error('Workflow dispatch HTTP ' + result.status);
}

export async function rangePage(env, item) {
  const range = item.event.range;
  const page = String(item.page);
  const history = range.before === emptySHA;
  const path = history
    ? '/commits?' + new URLSearchParams({ sha: range.after, per_page: '100', page })
    : '/compare/' + range.before + '...' + range.after + '?' + new URLSearchParams({ per_page: '100', page });
  const response = await rest(env, path);
  if (!response.ok) throw new Error('Push range lookup HTTP ' + response.status);
  const data = await response.json();
  const commits = history ? data : data?.commits;
  if (!Array.isArray(commits) || commits.some((commit) => !shaPattern.test(commit?.sha))) {
    throw new Error('Invalid GitHub commit range.');
  }
  const initial = new Set(item.event.candidates);
  const candidates = [...new Set(commits.map((commit) => commit.sha))].filter((sha) => !initial.has(sha));
  return { candidates, hasMore: /rel="next"/.test(response.headers.get('link') ?? '') };
}

export class AuditQueue {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const event = await request.json();
    await this.storage.transaction(async (tx) => {
      const dedup = 'delivery:' + event.key;
      if (!(await tx.get(dedup))) {
        const item = {
          event,
          candidates: event.candidates,
          offset: 0,
          failures: 0,
          page: event.range ? 1 : null,
        };
        await tx.put(dedup, event.delivery);
        await tx.put(queueKey(Date.now(), event.key), item);
      }
      await arrangeAlarm(tx);
    });
    return new Response(null, { status: 202 });
  }

  async alarm() {
    const next = (await this.storage.list({ prefix: pendingPrefix, limit: 1 })).entries().next().value;
    if (!next) return;
    const [key, item] = next;
    if (dueAt(key) > Date.now()) {
      await this.storage.setAlarm(dueAt(key));
      return;
    }

    let delay = 750;
    try {
      if (item.offset < item.candidates.length) {
        await dispatchCommit(this.env, item, item.candidates[item.offset]);
        item.offset += 1;
      } else if (item.page !== null) {
        const page = await rangePage(this.env, item);
        item.candidates = page.candidates;
        item.offset = 0;
        item.page = page.hasMore ? item.page + 1 : null;
      }
      item.failures = 0;
    } catch (error) {
      item.failures += 1;
      delay = retryDelay(item.failures);
      console.error('Audit delivery retry', item.event.delivery, error.message);
    }

    await this.storage.transaction(async (tx) => {
      await tx.delete(key);
      if (item.offset < item.candidates.length || item.page !== null) {
        await tx.put(queueKey(Date.now() + delay, item.event.key), item);
      }
      await arrangeAlarm(tx);
    });
  }
}
