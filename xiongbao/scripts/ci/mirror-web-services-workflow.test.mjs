// .github/workflows/mirror-web-services.yml copies SearXNG and Crawl4AI to our own registry by hand,
// for a server that cannot reach Docker Hub. Its sign-in and logout steps must stay word for word
// release.yml's; the images it copies must be the versions docker-compose.yml runs and the very
// manifests the model-e2e evaluation starts; and its copy step is run here as written, against a
// stub `crane`.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..");
const workflows = join(root, ".github", "workflows");
const text = readFileSync(join(workflows, "mirror-web-services.yml"), "utf8");
const doc = Bun.YAML.parse(text);
const releaseDoc = Bun.YAML.parse(
  readFileSync(join(workflows, "release.yml"), "utf8"),
);
const evalText = readFileSync(join(workflows, "model-e2e.yml"), "utf8");
const manual = readFileSync(
  join(root, "xiongbao", "docs", "deployment-xiongbao.md"),
  "utf8",
);
const compose = readFileSync(
  join(root, "xiongbao", "docker-compose.yml"),
  "utf8",
);
const job = doc.jobs.mirror;
const dirs = [];

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "mirror-web-services-"));
  dirs.push(dir);
  return dir;
}

const expression = (inner) => `\${{ ${inner} }}`;

function stepOf(workflow, id) {
  const found = workflow.jobs.mirror.steps.find((s) => s.id === id);
  if (!found) throw new Error(`no step ${id}`);
  return found;
}

/** The images the copy step copies: [source, digest, tag], from the here-document. */
const images = stepOf(doc, "copy")
  .run.split("<<'IMAGES'\n")[1]
  .split("\nIMAGES")[0]
  .split("\n")
  .map((line) => line.trim().split(/\s+/));

test("the only trigger is a manual dispatch, from main, and nothing runs on a pull request", () => {
  expect(Object.keys(doc.on)).toEqual(["workflow_dispatch"]);
  expect(doc.on.workflow_dispatch).toBeNull();
  expect(text).not.toContain("pull_request");
  expect(Object.keys(doc.jobs)).toEqual(["mirror"]);
  const condition = job.if.replace(/\s+/g, " ").trim();
  expect(condition).toContain("github.event_name == 'workflow_dispatch'");
  expect(condition).toContain("github.ref == 'refs/heads/main'");
  expect(condition).not.toContain("||");
});

test("the job runs in the release Environment with the least permissions, and time for a slow copy", () => {
  expect(job.environment).toBe("release");
  // Crawl4AI is several GB, and the copy crosses into a registry in China.
  expect(job["timeout-minutes"]).toBe(120);
  expect(job.permissions).toEqual({ contents: "read", packages: "read" });
  expect(doc.permissions).toEqual({ contents: "read" });
});

test("every action is pinned to a full commit, crane to the release's version", () => {
  const uses = job.steps.map((s) => s.uses).filter(Boolean);
  expect(uses.length).toBeGreaterThan(0);
  for (const use of uses) expect(use).toMatch(/^[\w./-]+@[0-9a-f]{40}( |$)/);
  const own = releaseDoc.jobs.mirror.steps.find((s) =>
    s.uses?.startsWith("imjasonh/setup-crane@"),
  );
  const setup = job.steps.find((s) =>
    s.uses?.startsWith("imjasonh/setup-crane@"),
  );
  expect(setup.uses).toBe(own.uses);
  expect(setup.with.version).toBe("v0.22.1");
});

test("secrets appear only in the sign-in step's environment, which is release.yml's word for word", () => {
  for (const s of job.steps) {
    const holders = JSON.stringify({ run: s.run, with: s.with, if: s.if });
    expect(holders).not.toContain("secrets.");
    expect(s.run ?? "").not.toContain("${{");
    if (s.id === "login") continue;
    expect(JSON.stringify(s.env ?? {})).not.toContain("secrets.");
  }
  for (const id of ["login", "logout"]) {
    const here = stepOf(doc, id);
    const there = stepOf(releaseDoc, id);
    expect([id, here.run]).toEqual([id, there.run]);
    expect([id, here.env ?? {}]).toEqual([id, there.env ?? {}]);
  }
  // The logout runs whatever happened before it: the file holds the push credentials.
  expect(stepOf(doc, "logout").if).toBe(expression("always()"));
  const order = job.steps.map((s) => s.id);
  expect(order.indexOf("login")).toBeLessThan(order.indexOf("copy"));
  expect(order.at(-1)).toBe("logout");
  expect(stepOf(doc, "copy").env).toEqual({
    XB_REGISTRY: expression("vars.XB_REGISTRY"),
    XB_IMAGE_REPOSITORY: expression("vars.XB_IMAGE_REPOSITORY"),
  });
});

test("the images are the versions docker-compose.yml runs, each pinned to one manifest digest", () => {
  expect(images.map(([source]) => source)).toEqual([
    "docker.io/searxng/searxng",
    "docker.io/unclecode/crawl4ai",
  ]);
  for (const [source, digest, tag] of images) {
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const name = source.replace(/^docker\.io\//, "");
    const version = compose.match(
      new RegExp(`image: ${name.replace("/", "\\/")}:(\\S+)`),
    )?.[1];
    expect([source, version]).toEqual([source, expect.any(String)]);
    // The tag here is the service's short name and compose's version.
    expect(tag).toBe(`${name.split("/")[1]}-${version}`);
  }
});

test("the deployment manual's single-container recipe names the very manifests this workflow copies", () => {
  for (const [source, digest, tag] of images) {
    const name = source.replace(/^docker\.io\//, "");
    const version = tag.slice(tag.indexOf("-") + 1);
    expect(manual).toContain(`${name}:${version}@${digest}`);
  }
});

test("the evaluation starts the very manifests this workflow copies", () => {
  for (const [source, digest, tag] of images) {
    const version = tag.slice(tag.indexOf("-") + 1);
    expect(evalText).toContain(`${source}:${version}@${digest}`);
  }
  // And hands their addresses to the server under test, not just starts them: in the shell, from the
  // runner's environment, where a variable written to GITHUB_ENV is sure to be (the env context of
  // an expression is not the place to look for it), and refusing to run without them.
  const evalDoc = Bun.YAML.parse(evalText);
  const tasks = evalDoc.jobs["employee-eval-xiongbao"].steps.find(
    (s) => s.name === "Tasks for a Xiongbao employee, over each chosen path",
  );
  expect(tasks.env.EVAL_SERVER_ENV).toBe("XIONGBAO_CONTENT_PORT=3773");
  expect(JSON.stringify(tasks.env)).not.toContain("EVAL_WEB_ENV");
  expect(tasks.run).toContain(
    'export EVAL_SERVER_ENV="$EVAL_SERVER_ENV,$EVAL_WEB_ENV"',
  );
  expect(tasks.run).toMatch(
    /if \[ -z "\$\{EVAL_WEB_ENV:-\}" \]; then[^\n]*\n[^\n]*::error::/,
  );
  expect(evalText).toMatch(
    /EVAL_WEB_ENV=XIONGBAO_SEARCH_URL=http:\/\/127\.0\.0\.1:8888,XIONGBAO_CRAWL_URL=http:\/\/127\.0\.0\.1:11235,XIONGBAO_CRAWL_TOKEN=\$token/,
  );
});

// ---- running the copy step ----

const REGISTRY = "xiongbao-work-cn-north-1.jcr.service.jdcloud.com";
const REPOSITORY = "xiongbao";

/**
 * Runs the copy step against a stub crane. `existing` maps a target reference (`registry/repo:tag`)
 * to the digest it already names; `readBack` overrides what a tag resolves to after the copy.
 */
function copy({ existing = {}, readBack = {}, digestError } = {}) {
  const temp = scratch();
  const bin = join(temp, "bin");
  mkdirSync(bin);
  const state = join(temp, "state");
  mkdirSync(state);
  const calls = join(temp, "calls");
  writeFileSync(calls, "");
  const key = (ref) => ref.replaceAll("/", "_");
  for (const [ref, digest] of Object.entries(existing))
    writeFileSync(join(state, key(ref)), digest);
  for (const [ref, digest] of Object.entries(readBack))
    writeFileSync(join(state, `readback-${key(ref)}`), digest);
  writeFileSync(
    join(bin, "crane"),
    `#!/usr/bin/env bash
printf 'crane %s\\n' "$*" >> ${JSON.stringify(calls)}
key() { printf '%s' "$1" | tr / _; }
case "$1" in
  digest)
    if [ -n ${JSON.stringify(digestError ?? "")} ]; then echo ${JSON.stringify(digestError ?? "")} >&2; exit 1; fi
    f=${JSON.stringify(state)}/"$(key "$2")"
    if [ -e ${JSON.stringify(state)}/"readback-$(key "$2")" ] && [ -e "$f" ]; then cat ${JSON.stringify(state)}/"readback-$(key "$2")"; exit 0; fi
    if [ -e "$f" ]; then cat "$f"; else echo "MANIFEST_UNKNOWN: manifest unknown" >&2; exit 1; fi ;;
  copy)
    printf '%s' "\${2##*@}" > ${JSON.stringify(state)}/"$(key "$3")" ;;
  manifest)
    echo '{"mediaType":"application/vnd.oci.image.manifest.v1+json"}' ;;
  *) exit 2 ;;
esac
`,
  );
  chmodSync(join(bin, "crane"), 0o755);
  const output = join(temp, "github-output");
  const summary = join(temp, "summary");
  writeFileSync(output, "");
  writeFileSync(summary, "");
  const script = join(temp, "step.sh");
  writeFileSync(script, stepOf(doc, "copy").run);
  const result = spawnSync(
    "bash",
    ["--noprofile", "--norc", "-eo", "pipefail", script],
    {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: tmpdir(),
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        XB_REGISTRY: REGISTRY,
        XB_IMAGE_REPOSITORY: REPOSITORY,
      },
    },
  );
  return {
    status: result.status,
    log: result.stdout + result.stderr,
    calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    summary: readFileSync(summary, "utf8"),
  };
}

const target = (tag) => `${REGISTRY}/${REPOSITORY}:${tag}`;

test("each image is copied by its digest to its own tag in our repository, read back and listed", () => {
  const result = copy();
  expect(result.status).toBe(0);
  const copies = result.calls.filter((c) => c.startsWith("crane copy "));
  expect(copies).toEqual(
    images.map(
      ([source, digest, tag]) =>
        `crane copy ${source}@${digest} ${target(tag)}`,
    ),
  );
  for (const [source, digest, tag] of images) {
    expect(result.summary).toContain(
      `- \`${target(tag)}\` → \`${digest}\`（来自 \`${source}\``,
    );
  }
});

test("a tag that already names the same image is copied again without complaint", () => {
  const existing = Object.fromEntries(
    images.map(([, digest, tag]) => [target(tag), digest]),
  );
  expect(copy({ existing }).status).toBe(0);
});

test("a tag that names another image is never moved", () => {
  const [, , tag] = images[0];
  const result = copy({
    existing: { [target(tag)]: `sha256:${"b".repeat(64)}` },
  });
  expect(result.status).not.toBe(0);
  expect(result.log).toContain(`::error::${target(tag)} already names`);
  expect(result.calls.filter((c) => c.startsWith("crane copy "))).toEqual([]);
});

test("a copy that reads back as another digest fails the step", () => {
  const [, , tag] = images[1];
  const result = copy({
    readBack: { [target(tag)]: `sha256:${"c".repeat(64)}` },
  });
  expect(result.status).not.toBe(0);
  expect(result.log).toContain(`::error::${target(tag)} resolves to`);
});

test("an error other than not found, when looking for the tag, stops before any copy", () => {
  const result = copy({ digestError: "UNAUTHORIZED: authentication required" });
  expect(result.status).not.toBe(0);
  expect(result.log).toContain("::error::could not tell whether");
  expect(result.calls.filter((c) => c.startsWith("crane copy "))).toEqual([]);
});
