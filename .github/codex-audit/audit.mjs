import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repository = 'canquedehuiyi-cpu/xiongbao';
const model = 'gpt-6.2-astra';
const reasoning = 'max';
const maxPatchBytes = 2 * 1024 * 1024;
const shaPattern = /^(?!0{40})[a-f0-9]{40}$/;
const deliveryPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function validateInput(sha, ref, delivery) {
  if (!shaPattern.test(sha) || !/^refs\/heads\/[^\r\n]{1,512}$/.test(ref) || !deliveryPattern.test(delivery)) {
    throw new Error('Invalid commit, branch or GitHub delivery ID.');
  }
  return { sha, ref, delivery };
}

export function documentationOnly(paths) {
  return paths.length > 0 && paths.every((path) =>
    /^(docs\/[^]+|(?:[^/]+\/)*README)(?:\.md|\.mdx|\.txt)$/i.test(path) &&
    !path.split('/').some((part) => part.startsWith('.')),
  );
}

export function findExactCI(runs, sha) {
  return runs
    .filter((run) =>
      run.head_sha === sha &&
      run.head_repository?.full_name === repository &&
      (run.event === 'push' || run.event === 'workflow_dispatch'),
    )
    .sort((a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt)[0] ?? null;
}

function plainText(value, limit) {
  return typeof value === 'string'
    ? value.replace(/https?:\/\/[^\s]+/gi, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[@<>\x60]/g, ' ').trim().slice(0, limit)
    : '';
}

function ciReason(ci) {
  if (!ci) return '缺少对应这个 SHA 的交付 CI。';
  if (ci.status !== 'completed') return '对应这个 SHA 的交付 CI 尚未完成。';
  if (ci.conclusion !== 'success') return '对应这个 SHA 的交付 CI 未通过。';
  return '';
}

export function decide(evidence, review) {
  if (!evidence) return { passed: false, reason: '无法取得该提交的 Git 或 CI 证据。', findings: [], modelCompleted: false };
  if (!review || typeof review.passed !== 'boolean' || typeof review.summary !== 'string' ||
      !Array.isArray(review.findings) ||
      review.findings.some((item) => !item || typeof item.blocking !== 'boolean' ||
        typeof item.path !== 'string' || !Number.isInteger(item.line) ||
        item.line < 0 || typeof item.detail !== 'string')) {
    return { passed: false, reason: 'Astra MAX 未返回可核验的审计结果。', findings: [], modelCompleted: false };
  }

  const findings = review.findings.slice(0, 30).map((item) => ({
    blocking: item.blocking,
    path: plainText(item.path, 240),
    line: item.line,
    detail: plainText(item.detail, 500),
  }));
  const codeEvidence = ciReason(evidence.ci);
  const reason = !evidence.patchComplete
    ? '提交差异超过一次审计的容量，需要分批核验。'
    : !review.passed || review.findings.some((item) => item.blocking)
      ? '代码或文档审计发现阻断问题，或现有证据不足。'
      : codeEvidence && (!evidence.documentationOnly || evidence.ci)
        ? codeEvidence
        : '';

  return {
    passed: !reason,
    reason: reason || '该提交的适用审计项和验证证据均通过。',
    findings,
    summary: plainText(review.summary, 1800),
    modelCompleted: true,
    ci: evidence.ci,
    docOnly: evidence.documentationOnly,
  };
}

function git(args, maxBuffer = 4 * 1024 * 1024) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer,
    env: {
      PATH: process.env.PATH,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function github(path, options) {
  const response = await fetch('https://api.github.com/repos/' + repository + path, {
    method: options?.method ?? 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: 'Bearer ' + process.env.GH_TOKEN,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(25_000),
    body: options?.body ? JSON.stringify(options.body) : undefined,
  });
  if (!response.ok) throw new Error('GitHub API failed with HTTP ' + response.status);
  return response.json();
}

async function prepare(input, evidenceDirectory) {
  mkdirSync(evidenceDirectory, { recursive: true });
  const bare = join(evidenceDirectory, 'source.git');
  git(['init', '--bare', '--quiet', bare]);
  const repo = ['--git-dir', bare];
  git([...repo, 'fetch', '--no-tags', '--no-recurse-submodules', '--depth=2',
    'https://github.com/' + repository + '.git', input.sha]);
  if (git([...repo, 'rev-parse', 'FETCH_HEAD']).trim() !== input.sha) {
    throw new Error('Fetched commit does not match the audit SHA.');
  }

  const object = git([...repo, 'cat-file', 'commit', input.sha]);
  const firstParent = object.split('\n\n', 1)[0].match(/^parent ([a-f0-9]{40})$/m)?.[1];
  const common = [...repo, 'diff-tree', '--root', '--no-commit-id', '--no-ext-diff',
    '--no-textconv', '--no-renames', '-r'];
  const revs = firstParent ? [firstParent, input.sha] : [input.sha];
  const paths = git([...common, '--name-only', '-z', ...revs]).split('\0').filter(Boolean);

  let patch = '';
  let patchComplete = true;
  try {
    patch = git([...common, '-p', '--no-color', ...revs], maxPatchBytes);
  } catch (error) {
    if (error.code !== 'ENOBUFS') throw error;
    patch = error.stdout ?? '';
    patchComplete = false;
  }
  writeFileSync(join(evidenceDirectory, 'change.patch'), patch);

  const query = new URLSearchParams({ head_sha: input.sha, per_page: '100' });
  const data = await github('/actions/workflows/ci.yml/runs?' + query);
  const run = findExactCI(data.workflow_runs, input.sha);
  const ci = run ? {
    id: run.id,
    attempt: run.run_attempt,
    status: run.status,
    conclusion: run.conclusion,
  } : null;
  writeFileSync(join(evidenceDirectory, 'evidence.json'), JSON.stringify({
    ...input,
    firstParent: firstParent ?? null,
    documentationOnly: documentationOnly(paths),
    changedFileCount: paths.length,
    patchComplete,
    ci,
  }, null, 2));
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

export function checkPayload(input, result, runId, runAttempt) {
  const configured = '配置模型 ' + model + '，推理档位 ' + reasoning.toUpperCase();
  const pass = result?.passed === true && result.modelCompleted === true;
  const title = pass ? '通过' : '不通过';
  const workflowURL = 'https://github.com/' + repository + '/actions/runs/' + runId;
  const label = pass ? 'success' : 'failure';
  const summary = [
    title + ' · ' + input.sha,
    configured + (result?.modelCompleted ? '，已收到模型审计输出。' : '，模型输出未核验。'),
    '来源分支 ' + plainText(input.ref, 512),
    'GitHub 投递 ' + input.delivery,
    plainText(result?.reason, 1000) || '本次云端审计未取得完整结果。',
    plainText(result?.summary, 1800),
  ];
  if (Number.isSafeInteger(result?.ci?.id)) {
    summary.push('[精确 SHA 的交付 CI](https://github.com/' + repository + '/actions/runs/' + result.ci.id + ')');
  } else if (result?.docOnly) {
    summary.push('审计范围为文档。');
  }
  for (const finding of result?.findings?.slice(0, 30) ?? []) {
    summary.push(plainText(finding.path, 240) + ' 第 ' + Number(finding.line) + ' 行 · ' + plainText(finding.detail, 500));
  }
  return {
    name: '熊宝云端 Codex 审计',
    head_sha: input.sha,
    external_id: runId + '/' + runAttempt,
    details_url: workflowURL,
    status: 'completed',
    conclusion: label,
    output: { title, summary: summary.filter(Boolean).join('\n\n') },
  };
}

async function main() {
  const stage = process.argv[2];
  if (process.env.GITHUB_REPOSITORY !== repository ||
      process.env.GITHUB_REF !== 'refs/heads/codex/audit-control') {
    throw new Error('Audit execution requires the designated repository and control branch.');
  }
  const input = validateInput(process.env.AUDIT_SHA, process.env.AUDIT_PUSH_REF, process.env.AUDIT_DELIVERY);
  const evidenceDir = join(process.env.RUNNER_TEMP, 'xiongbao-audit-evidence');
  if (stage === 'prepare') {
    await prepare(input, evidenceDir);
  } else if (stage === 'result') {
    const evidence = readJson(join(evidenceDir, 'evidence.json'));
    const review = readJson(join(process.env.RUNNER_TEMP, 'xiongbao-audit-result.json'));
    appendFileSync(process.env.GITHUB_OUTPUT, 'result=' + JSON.stringify(decide(evidence, review)) + '\n');
  } else if (stage === 'publish') {
    const review = process.env.AUDIT_RESULT ? JSON.parse(process.env.AUDIT_RESULT) : null;
    const body = checkPayload(input, review, process.env.GITHUB_RUN_ID, process.env.GITHUB_RUN_ATTEMPT);
    const check = await github('/check-runs', { method: 'POST', body });
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, body.output.summary + '\n\n[提交检查](' + check.html_url + ')\n');
    if (body.conclusion !== 'success') process.exitCode = 1;
  } else {
    throw new Error('Unknown audit stage.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
