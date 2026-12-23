import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  createDefaultPolicy,
  createWorkspaceSecretDenyWritePaths,
  isSecretDenyWriteBasename,
  toSandboxRuntimeConfig,
} from "../src/policy.ts";

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function makeTempRoot(prefix: string): string {
  const parent = join(packageRoot, ".tmp");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, prefix));
}

test("the default policy limits writes and protects sandbox configuration", () => {
  const policy = createDefaultPolicy("/workspace/project");
  assert.deepEqual(policy.filesystem.allowWrite, [
    "/workspace/project",
    "/dev/null",
  ]);
  assert.ok(
    policy.filesystem.denyWrite.includes(
      "/workspace/project/.pi/pi-auto-review.json",
    ),
  );
  assert.ok(
    policy.filesystem.denyWrite.includes(
      "/workspace/project/.pi/extensions/pi-sandbox/config.json",
    ),
  );
  assert.ok(
    policy.filesystem.denyWrite.includes(
      join(homedir(), ".pi", "agent", "extensions"),
    ),
  );
  assert.ok(
    policy.filesystem.denyWrite.includes(
      join(
        homedir(),
        ".pi",
        "agent",
        "extensions",
        "pi-sandbox",
        "config.json",
      ),
    ),
  );
  assert.deepEqual(policy.network.allowedDomains, []);
  assert.deepEqual(policy.network.deniedDomains, []);
  assert.equal(policy.network.strictAllowlist, false);
  const runtime = toSandboxRuntimeConfig(policy);
  assert.equal(runtime.filesystem.allowGitConfig, false);
  assert.deepEqual(runtime.network.allowedDomains, []);
  assert.equal(runtime.network.strictAllowlist, false);
});

test("the policy protects the active Pi profile even inside the writable workspace", () => {
  const workspace = "/workspace/project";
  const agentDir = join(workspace, "profile");
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const runtime = toSandboxRuntimeConfig(createDefaultPolicy(workspace));
    assert.ok(runtime.filesystem.allowWrite.includes(workspace));
    for (const path of [
      join(agentDir, "extensions"),
      join(agentDir, "extensions", "pi-sandbox", "config.json"),
      join(agentDir, "logs"),
      join(homedir(), ".pi", "agent", "extensions"),
    ]) {
      assert.ok(runtime.filesystem.denyWrite.includes(path), path);
    }
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("the default policy denies writes to common workspace secrets", () => {
  const workspace = "/workspace/project";
  const policy = createDefaultPolicy(workspace);

  assert.ok(policy.filesystem.denyWrite.includes(join(workspace, ".env")));
  assert.ok(
    policy.filesystem.denyWrite.includes(join(workspace, ".env.local")),
  );
  assert.ok(
    policy.filesystem.denyWrite.includes(
      join(workspace, ".env.production"),
    ),
  );
  assert.ok(
    policy.filesystem.denyWrite.includes(join(workspace, "secrets")),
  );
  assert.ok(
    policy.filesystem.denyWrite.includes(join(workspace, ".secrets")),
  );
  assert.ok(
    !policy.filesystem.denyWrite.includes(join(workspace, ".env.example")),
  );
});

test("secret basename classification spares templates and matches key material", () => {
  assert.equal(isSecretDenyWriteBasename(".env"), true);
  assert.equal(isSecretDenyWriteBasename(".env.preview"), true);
  assert.equal(isSecretDenyWriteBasename("server.pem"), true);
  assert.equal(isSecretDenyWriteBasename("tls.KEY"), true);
  assert.equal(isSecretDenyWriteBasename(".env.example"), false);
  assert.equal(isSecretDenyWriteBasename(".env.sample"), false);
  assert.equal(isSecretDenyWriteBasename("README.md"), false);
});

test("workspace secret deny paths discover nested existing secrets", () => {
  const root = makeTempRoot("pi-sandbox-policy-");
  try {
    const nested = join(root, "apps", "api");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, ".env"), "SECRET=1\n", "utf8");
    writeFileSync(join(nested, "server.pem"), "cert\n", "utf8");
    writeFileSync(join(nested, ".env.example"), "SECRET=\n", "utf8");
    mkdirSync(join(root, "packages", "web", "secrets"), { recursive: true });

    const denyWrite = createWorkspaceSecretDenyWritePaths(root, "linux");
    assert.ok(denyWrite.includes(join(root, ".env")));
    assert.ok(denyWrite.includes(join(nested, ".env")));
    assert.ok(denyWrite.includes(join(nested, "server.pem")));
    assert.ok(denyWrite.includes(join(root, "packages", "web", "secrets")));
    assert.ok(!denyWrite.includes(join(nested, ".env.example")));
    assert.ok(!denyWrite.some((path) => path.includes("*")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("darwin secret deny paths include nested create globs", () => {
  const denyWrite = createWorkspaceSecretDenyWritePaths(
    "/workspace/project",
    "darwin",
  );
  assert.ok(denyWrite.includes("**/.env"));
  assert.ok(denyWrite.includes("**/*.pem"));
  assert.ok(denyWrite.includes("**/secrets/**"));
  assert.ok(denyWrite.includes("/workspace/project/.env"));
});

test("additional read paths extend rather than replace the default allowlist", () => {
  const policy = createDefaultPolicy("/workspace/project", {
    additionalAllowRead: [
      "/home/user/.local/bin/rtk",
      "/opt/tools/helper",
    ],
  });

  assert.ok(policy.filesystem.allowRead.includes("/workspace/project"));
  assert.ok(policy.filesystem.allowRead.includes("/dev/null"));
  assert.ok(
    policy.filesystem.allowRead.includes("/home/user/.local/bin/rtk"),
  );
  assert.ok(policy.filesystem.allowRead.includes("/opt/tools/helper"));
});

test("default and strict policies do not grant extra trust-service IPC", () => {
  for (const strictAllowlist of [false, true]) {
    const policy = createDefaultPolicy("/workspace/project", {
      network: { allowedDomains: [], deniedDomains: [], strictAllowlist },
    });
    const runtime = toSandboxRuntimeConfig(policy);
    assert.equal("allowMachLookup" in policy.network, false, process.platform);
    assert.equal(runtime.network.allowMachLookup, undefined, process.platform);
    assert.notEqual(runtime.enableWeakerNetworkIsolation, true, process.platform);
  }
});

test("network policy is copied into the policy and runtime config", () => {
  const allowedDomains = ["github.com"];
  const deniedDomains = ["uploads.github.com", "*:22"];
  const policy = createDefaultPolicy("/workspace/project", {
    network: { allowedDomains, deniedDomains, strictAllowlist: true },
  });

  allowedDomains.push("later.example.com");
  deniedDomains.length = 0;
  assert.deepEqual(policy.network.allowedDomains, ["github.com"]);
  assert.deepEqual(policy.network.deniedDomains, ["uploads.github.com", "*:22"]);
  assert.equal(policy.network.allowLocalBinding, false);
  assert.equal(policy.network.allowAllUnixSockets, false);
  assert.deepEqual(policy.network.allowUnixSockets, []);

  const runtime = toSandboxRuntimeConfig(policy);
  assert.equal(runtime.network.strictAllowlist, true);
  policy.network.strictAllowlist = false;
  assert.equal(runtime.network.strictAllowlist, true);
  policy.network.allowedDomains.push("policy-change.example.com");
  policy.network.deniedDomains.length = 0;
  assert.deepEqual(runtime.network.allowedDomains, ["github.com"]);
  assert.deepEqual(runtime.network.deniedDomains, ["uploads.github.com", "*:22"]);
  assert.equal(runtime.network.allowLocalBinding, false);
  assert.equal(runtime.network.allowAllUnixSockets, false);
  assert.deepEqual(runtime.network.allowUnixSockets, []);
});

test("legacy programmatic policies without strictAllowlist preserve approval behavior", () => {
  const policy = createDefaultPolicy("/workspace/project");
  delete policy.network.strictAllowlist;
  assert.equal(toSandboxRuntimeConfig(policy).network.strictAllowlist, false);
});

test("default policy allows TrustEvaluationAgent for system curl TLS on darwin only", () => {
  const policy = createDefaultPolicy("/workspace/project");
  if (process.platform === "darwin") {
    assert.deepEqual(policy.network.allowMachLookup, [
      "com.apple.TrustEvaluationAgent",
    ]);
  } else {
    assert.equal(policy.network.allowMachLookup, undefined);
  }

  policy.network.allowMachLookup = ["com.apple.TrustEvaluationAgent"];
  const runtime = toSandboxRuntimeConfig(policy);
  assert.deepEqual(runtime.network.allowMachLookup, [
    "com.apple.TrustEvaluationAgent",
  ]);
  policy.network.allowMachLookup.push("com.example.Service");
  assert.deepEqual(runtime.network.allowMachLookup, [
    "com.apple.TrustEvaluationAgent",
  ]);
  delete policy.network.allowMachLookup;
  assert.equal(toSandboxRuntimeConfig(policy).network.allowMachLookup, undefined);
});
