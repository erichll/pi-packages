import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  applyProjectConfig,
  applyUserConfig,
  assertTrustedInstallation,
  loadConfig,
  loadTrustedConfig,
  userConfigPath,
} from "../src/index.ts";
import { protectedWriteHardDeny } from "../src/review/guards.ts";

const TEST_TMP_ROOT = join(
  dirname(fileURLToPath(import.meta.url)),
  ".tmp",
);

function makeTempDir(prefix: string): string {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(join(TEST_TMP_ROOT, prefix));
}

test("project config can only tighten trusted settings and is frozen", () => {
  const trusted = loadConfig();
  const effective = applyProjectConfig(trusted, {
    timeoutMs: 10_000,
    retries: 0,
    maxReviewerInputTokens: 4_096,
    breakGlassEnabled: false,
    failureMode: "deny",
    autoConfirmBoundedAllows: [],
  });
  assert.equal(effective.timeoutMs, 10_000);
  assert.equal(effective.retries, 0);
  assert.equal(effective.maxReviewerInputTokens, 4_096);
  assert.equal(effective.breakGlassEnabled, false);
  assert.deepEqual(effective.policyAudit, { enabled: true, retentionDays: 180 });
  assert.equal(effective.model, trusted.model);
  assert.deepEqual(effective.autoConfirmBoundedAllows, []);
  assert.equal(Object.isFrozen(effective), true);
  assert.equal(Object.isFrozen(effective.autoConfirmBoundedAllows), true);

  assert.throws(() =>
    applyProjectConfig(trusted, { model: "attacker/reviewer" }),
  );
  assert.deepEqual(applyProjectConfig(trusted, { policyAudit: { retentionDays: 30 } }).policyAudit, {
    enabled: true,
    retentionDays: 30,
  });
  assert.deepEqual(applyProjectConfig(trusted, { policyAudit: { enabled: false } }).policyAudit, {
    enabled: false,
    retentionDays: 180,
  });
  assert.throws(() => applyProjectConfig(trusted, { policyAudit: { retentionDays: 181 } }));
  assert.throws(() => applyProjectConfig({ ...trusted, policyAudit: { enabled: false, retentionDays: 180 } }, { policyAudit: { enabled: true } }));
  assert.throws(() =>
    applyProjectConfig(trusted, { grantTtlMs: trusted.grantTtlMs + 1 }),
  );
  assert.throws(() =>
    applyProjectConfig(trusted, {
      maxReviewerInputTokens: trusted.maxReviewerInputTokens + 1,
    }),
  );
  assert.throws(() =>
    applyProjectConfig(trusted, { failureMode: "defer" }),
  );
  assert.throws(() =>
    applyProjectConfig(
      { ...trusted, breakGlassEnabled: false },
      { breakGlassEnabled: true },
    ),
  );
  assert.throws(() =>
    applyProjectConfig(
      { ...trusted, autoConfirmBoundedAllows: [] },
      { autoConfirmBoundedAllows: ["external_directory"] },
    ),
  );
});

test("user config can fully overlay package trusted settings", () => {
  const packageConfig = loadConfig();
  assert.equal(packageConfig.model, "codex-auto-review");
  assert.equal(packageConfig.maxTokens, 2048);
  assert.equal(packageConfig.retryMaxTokens, 4096);
  assert.equal(applyUserConfig(packageConfig, { maxTokens: 512 }).retryMaxTokens, undefined);
  assert.equal(applyProjectConfig(packageConfig, { maxTokens: 512 }).retryMaxTokens, undefined);
  assert.throws(() => applyProjectConfig(packageConfig, { retryMaxTokens: 4096 }));
  assert.throws(() => applyUserConfig(packageConfig, { retryMaxTokens: 8192 }));
  assert.throws(() => applyUserConfig(packageConfig, { retryMaxTokens: 512 }));
  assert.equal(packageConfig.maxReviewerInputTokens, 8_192);
  assert.equal(packageConfig.breakGlassEnabled, true);
  const effective = applyUserConfig(packageConfig, {
    model: "user-provider/other-reviewer",
    autoConfirmBoundedAllows: ["external_directory", "path"],
    timeoutMs: 12_000,
    failureMode: "defer",
    policyAudit: { retentionDays: 365 },
  });
  assert.equal(effective.model, "user-provider/other-reviewer");
  assert.deepEqual(effective.autoConfirmBoundedAllows, [
    "external_directory",
    "path",
  ]);
  assert.equal(effective.timeoutMs, 12_000);
  assert.equal(effective.failureMode, "defer");
  assert.deepEqual(effective.policyAudit, { enabled: true, retentionDays: 365 });
  assert.equal(effective.retries, packageConfig.retries);

  const bareModel = applyUserConfig(packageConfig, {
    model: "codex-auto-review",
  });
  assert.equal(bareModel.model, "codex-auto-review");

  assert.throws(() => applyUserConfig(packageConfig, { model: "" }));
  assert.throws(() => applyUserConfig(packageConfig, { policyAudit: null }));
  for (const surface of [
    "path_read",
    "path_write",
    "external_directory_read",
    "external_directory_write",
  ]) {
    assert.throws(() =>
      applyUserConfig(packageConfig, { autoConfirmBoundedAllows: [surface] }),
    );
  }
  assert.throws(() =>
    applyUserConfig(packageConfig, { maxReviewerInputTokens: 2_047 }),
  );
  assert.throws(() =>
    applyUserConfig(packageConfig, { maxReviewerInputTokens: 32_769 }),
  );
  // Multi-segment model ids (provider/group/model) are valid and resolve like
  // parseModelRef: first segment is the provider, the rest is the model id.
  const nestedModel = applyUserConfig(packageConfig, {
    model: "acme/exam-group/example-flash",
  });
  assert.equal(nestedModel.model, "acme/exam-group/example-flash");
  // Malformed ids with empty segments are rejected.
  assert.throws(() =>
    applyUserConfig(packageConfig, { model: "provider/" }),
  );
  assert.throws(() =>
    applyUserConfig(packageConfig, { model: "/provider/model" }),
  );
  assert.throws(() =>
    applyUserConfig(packageConfig, { model: "a//b" }),
  );
  assert.throws(() =>
    applyUserConfig(packageConfig, { model: "has space" }),
  );
});

test("loadTrustedConfig merges optional user file over package defaults", () => {
  const root = makeTempDir("pi-auto-review-user-config-");
  const userPath = join(root, "config.json");
  const packageConfig = loadConfig();
  try {
    assert.deepEqual(
      loadTrustedConfig({
        packageConfig,
        userConfigPath: join(root, "missing.json"),
      }),
      packageConfig,
    );

    writeFileSync(
      userPath,
      JSON.stringify({
        autoConfirmBoundedAllows: ["external_directory", "path"],
      }),
    );
    const trusted = loadTrustedConfig({
      packageConfig,
      userConfigPath: userPath,
    });
    assert.deepEqual(trusted.autoConfirmBoundedAllows, [
      "external_directory",
      "path",
    ]);
    assert.equal(trusted.model, packageConfig.model);

    const project = applyProjectConfig(trusted, {
      autoConfirmBoundedAllows: ["external_directory"],
    });
    assert.deepEqual(project.autoConfirmBoundedAllows, ["external_directory"]);
    assert.throws(() =>
      applyProjectConfig(
        { ...packageConfig, autoConfirmBoundedAllows: ["external_directory"] },
        {
          autoConfirmBoundedAllows: ["external_directory", "path"],
        },
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("current-model mode is trusted configuration and projects cannot select it", () => {
  const packageConfig = loadConfig();
  const current = applyUserConfig(packageConfig, { model: "current" });
  assert.equal(current.model, "current");
  assert.equal(applyProjectConfig(current, { retries: 0 }).model, "current");
  assert.throws(() => applyProjectConfig(packageConfig, { model: "current" }));
  assert.throws(() => applyProjectConfig(current, { model: "provider/model" }));
});

test("userConfigPath resolves under the agent extensions directory", () => {
  assert.equal(
    userConfigPath("/home/demo"),
    "/home/demo/.pi/agent/extensions/pi-auto-review/config.json",
  );
});

test("the active Pi profile supplies the trusted config and retains write protection", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-auto-review-profile-")));
  const agentDir = join(root, "profile");
  const agentLink = join(root, "active-profile");
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    delete process.env.PI_CODING_AGENT_DIR;
    assert.equal(userConfigPath(), userConfigPath(homedir()));

    const configPath = join(agentDir, "extensions", "pi-auto-review", "config.json");
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify({ model: "profile/reviewer" }));
    symlinkSync(agentDir, agentLink, "junction");
    process.env.PI_CODING_AGENT_DIR = agentLink;

    assert.equal(userConfigPath(), join(agentLink, "extensions", "pi-auto-review", "config.json"));
    assert.equal(loadTrustedConfig().model, "profile/reviewer");
    const request = {
      id: "profile-write", source: "permission-system", surface: "filesystem-write",
      operation: "write", cwd: root,
    };
    for (const path of [
      userConfigPath(),
      configPath,
      join(dirname(configPath), "policy-audit.sqlite"),
      join(agentDir, "logs", "review.jsonl"),
      userConfigPath(homedir()),
    ]) {
      assert.equal(protectedWriteHardDeny({ ...request, path })?.rule, "security-control-tampering", path);
    }
    assert.equal(protectedWriteHardDeny({ ...request, path: join(root, "notes.txt") }), undefined);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("security package loaded from the workspace is rejected", () => {
  const root = makeTempDir("pi-auto-review-trust-");
  const packageRoot = join(root, "packages", "pi-auto-review");
  mkdirSync(packageRoot, { recursive: true });
  try {
    assert.throws(
      () => assertTrustedInstallation(root, packageRoot),
      /agent-writable workspace/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
