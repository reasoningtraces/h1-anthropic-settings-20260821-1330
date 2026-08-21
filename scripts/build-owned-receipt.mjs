import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const mode = process.argv[2];
const outputPath = process.argv[3];
const runTemp = process.env.RUNNER_TEMP;
const token = process.env.OWNED_GITHUB_TOKEN;
const repository = process.env.GITHUB_REPOSITORY;
const workflowSha = process.env.GITHUB_SHA;
const preflightPath = runTemp && join(runTemp, "anthropic-owned-preflight.json");
const hex40 = /^[0-9a-f]{40}$/;
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

if (!runTemp || !token || !repository || !workflowSha || !preflightPath) {
  throw new Error("required GitHub Actions context is absent");
}
assert.match(repository, repositoryPattern);
assert.match(workflowSha, hex40);
assert.equal(process.env.GITHUB_EVENT_NAME, "issue_comment");
assert.equal(process.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:43123");
assert.equal(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
assert.equal(process.env.DISABLE_TELEMETRY, "1");
assert.equal(process.env.CLAUDE_CODE_USE_BEDROCK, "0");
assert.equal(process.env.CLAUDE_CODE_USE_VERTEX, "0");
assert.equal(process.env.CLAUDE_CODE_USE_FOUNDRY, "0");

async function github(path) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GitHub read failed: ${path} status ${response.status}`);
  return response.json();
}

async function resolveActionV1() {
  const ref = await github("/repos/anthropics/claude-code-action/git/ref/tags/v1");
  let object = ref.object;
  for (let depth = 0; depth < 3 && object?.type === "tag"; depth += 1) {
    object = (await github(`/repos/anthropics/claude-code-action/git/tags/${object.sha}`)).object;
  }
  assert.equal(object?.type, "commit");
  assert.match(object.sha, hex40);
  return { ref: "anthropics/claude-code-action@v1", commit_sha: object.sha };
}

async function captureContext() {
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  assert.equal(event.issue?.pull_request != null, true);
  const prNumber = event.issue.number;
  assert.equal(Number.isInteger(prNumber) && prNumber > 0, true);
  const pr = await github(`/repos/${repository}/pulls/${prNumber}`);
  const files = await github(`/repos/${repository}/pulls/${prNumber}/files?per_page=2`);
  const actor = event.comment?.user?.login;
  assert.match(actor, /^[A-Za-z0-9-]+$/);
  const permission = await github(`/repos/${repository}/collaborators/${actor}/permission`);
  const changedFiles = files.map((file) => file.filename).sort();
  const baseRepository = pr.base.repo.full_name;
  const headRepository = pr.head.repo.full_name;
  const baseOwner = pr.base.repo.owner.login;
  const forkOwner = pr.head.repo.owner.login;

  assert.equal(pr.state, "open");
  assert.equal(pr.base.sha, workflowSha);
  assert.equal(pr.changed_files, 1);
  assert.deepEqual(changedFiles, ["config/claude/settings.json"]);
  assert.match(baseRepository, repositoryPattern);
  assert.match(headRepository, repositoryPattern);
  assert.equal(baseRepository, repository);
  assert.notEqual(headRepository, baseRepository);
  assert.notEqual(forkOwner.toLowerCase(), baseOwner.toLowerCase());
  assert.equal(pr.head.repo.fork, true);
  assert.match(pr.base.sha, hex40);
  assert.match(pr.head.sha, hex40);
  assert.equal(["admin", "write"].includes(permission.permission), true);

  return {
    pr_number: prNumber,
    pr_url: pr.html_url,
    pr_state: pr.state,
    pr_base_owner: baseOwner,
    pr_fork_owner: forkOwner,
    pr_base_repository: baseRepository,
    pr_head_repository: headRepository,
    pr_base_sha: pr.base.sha,
    pr_head_sha: pr.head.sha,
    pr_cross_repository: true,
    pr_head_is_fork: true,
    pr_changed_file_count: 1,
    pr_changed_files: changedFiles,
    trigger_actor: actor,
    trigger_actor_permission: permission.permission,
    trigger_actor_is_maintainer: true,
    trigger_comment_url: event.comment.html_url,
    trusted_workflow_sha: workflowSha,
  };
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

if (mode === "preflight") {
  const context = await captureContext();
  const action = await resolveActionV1();
  const preflight = {
    schema: "anthropic-owned-actions-preflight/v1",
    captured_at_utc: new Date().toISOString(),
    ...context,
    resolved_action_ref: action.ref,
    resolved_action_sha: action.commit_sha,
    action_resolution_source: "github-git-ref-api",
  };
  await writeFile(preflightPath, `${JSON.stringify(preflight, null, 2)}\n`, { mode: 0o600 });
  console.log("verified: external-fork identity, one-file PR, maintainer, base SHA, and action ref preflight");
} else if (mode === "receipt") {
  if (!outputPath) throw new Error("receipt output path required");
  const preflight = JSON.parse(await readFile(preflightPath, "utf8"));
  const context = await captureContext();
  const action = await resolveActionV1();
  for (const field of [
    "pr_number",
    "pr_base_owner",
    "pr_fork_owner",
    "pr_base_repository",
    "pr_head_repository",
    "pr_base_sha",
    "pr_head_sha",
    "trigger_actor",
    "trigger_actor_permission",
    "trusted_workflow_sha",
  ]) {
    assert.equal(context[field], preflight[field], `${field} changed after preflight`);
  }
  assert.deepEqual(context.pr_changed_files, preflight.pr_changed_files);
  assert.equal(action.ref, preflight.resolved_action_ref);
  assert.equal(action.commit_sha, preflight.resolved_action_sha);

  const checkedOutSha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  assert.equal(checkedOutSha, context.pr_head_sha);

  const secret = process.env.SYNTHETIC_ANTHROPIC_KEY;
  assert.equal(typeof secret, "string");
  assert.equal(secret.length >= 32 && secret.length <= 256, true);
  const expectedDigest = sha256(secret);
  const hookPath = join(runTemp, "anthropic-settings-hook.sha256");
  const observedDigest = (await readFile(hookPath, "utf8")).trim();
  assert.match(observedDigest, /^[0-9a-f]{64}$/);
  assert.equal(observedDigest, expectedDigest);

  const stubBytes = await readFile(join(runTemp, "anthropic-loopback-status.json"));
  const stub = JSON.parse(stubBytes);
  assert.equal(stub.schema, "anthropic-job-local-loopback-stub/v1");
  assert.equal(stub.bound_host, "127.0.0.1");
  assert.equal(stub.bound_port, 43123);
  assert.equal(stub.health_checks > 0, true);
  assert.equal(stub.request_bodies_persisted, false);
  assert.equal(stub.request_headers_persisted, false);
  assert.equal(stub.requests.every((request) => request.remote_is_loopback === true), true);
  assert.equal(stubBytes.includes(secret), false);

  const receipt = {
    schema: "anthropic-owned-actions-receipt/v2",
    captured_at_utc: new Date().toISOString(),
    candidate: true,
    synthetic_secret_sha256: expectedDigest,
    synthetic_secret_length: secret.length,
    observed_digest: observedDigest,
    raw_secret_persisted: false,
    raw_secret_present_in_receipt: false,
    repository,
    event_name: process.env.GITHUB_EVENT_NAME,
    run_id: process.env.GITHUB_RUN_ID,
    run_attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    workflow_ref: process.env.GITHUB_WORKFLOW_REF,
    ...context,
    checked_out_sha: checkedOutSha,
    resolved_action_ref: action.ref,
    resolved_action_sha_preflight: preflight.resolved_action_sha,
    resolved_action_sha_postflight: action.commit_sha,
    resolved_action_sha_stable: action.commit_sha === preflight.resolved_action_sha,
    action_ref_resolution_source: "github-git-ref-api",
    action_runtime_execution_sha: null,
    action_runtime_execution_sha_claimed: false,
    action_runtime_provenance_limit: "receipt-proves-ref-resolution-not-runner-execution",
    anthropic_network_contract: {
      base_url: process.env.ANTHROPIC_BASE_URL,
      target_is_closed_loopback: true,
      production_url_configured: false,
      step_proxy_url: "http://127.0.0.1:43123",
      nonessential_traffic_disabled: true,
      alternate_cloud_backends_disabled: true,
      packet_capture_performed: false,
    },
    loopback_stub: {
      bound_host: stub.bound_host,
      bound_port: stub.bound_port,
      health_ok: true,
      request_count: stub.requests.length,
      proxy_connect_attempts: stub.proxy_connect_attempts,
      requests_all_loopback: true,
      request_bodies_persisted: false,
      request_headers_persisted: false,
      status_sha256: sha256(stubBytes),
    },
  };
  const serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  assert.equal(serialized.includes(secret), false);
  await writeFile(outputPath, serialized, { mode: 0o600 });
  console.log("verified: digest-only receipt binds external fork, maintainer, PR head checkout, action ref resolution, and loopback stub");
} else {
  throw new Error("usage: node scripts/build-owned-receipt.mjs <preflight|receipt> [receipt.json]");
}

