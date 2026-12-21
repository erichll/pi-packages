// Opt-in only: contacts example.com and expired.badssl.com.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "darwin", "This TLS probe requires macOS");
const cwd = fileURLToPath(new URL("../packages/pi-sandbox/", import.meta.url));
const { createDefaultPolicy } = await import("../packages/pi-sandbox/src/policy.ts");
const { runSandboxedCommand } = await import("../packages/pi-sandbox/src/runner.ts");
const env = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
if (process.argv.includes("--secure-transport")) env.CURL_SSL_BACKEND = "secure-transport";
const version = execFileSync("/usr/bin/curl", ["-q", "-V"], { env, encoding: "utf8" }).split("\n")[0];
console.log(version);
if (env.CURL_SSL_BACKEND) assert.match(version, / SecureTransport(?: |$)/);

const valid = "example.com:443";
const expired = "expired.badssl.com:443";
let validPassed = false;
for (const scenario of ["valid", "expired", "deny", "strict", "reject", "approve"]) {
  test(scenario, async (t) => {
    if (scenario === "expired" && !validPassed) {
      return t.skip("Valid certificate control failed; expiration cannot be isolated");
    }
    const endpoint = scenario === "expired" ? expired : valid;
    const policy = createDefaultPolicy(cwd, { network: {
      allowedDomains: ["valid", "expired", "deny"].includes(scenario) ? [endpoint] : [],
      deniedDomains: scenario === "deny" ? [endpoint] : [],
      strictAllowlist: scenario === "strict",
    } });
    const approvals = [];
    let stdout = "", stderr = "";
    const { exitCode } = await runSandboxedCommand({
      cwd, policy, env, timeout: 30, command: "system curl TLS probe",
      // Observe SRT asks separately from reviews: DNS validation can reject first.
      broker: {
        modulePath: resolve(cwd, "src/srt-broker.mjs"),
        execArgv: ["--import", resolve(cwd, "test/fixtures/srt-network-probe.mjs")],
      },
      directInvocation: { command: "/usr/bin/curl", args: [
        "-q", "-sS", "--connect-timeout", "8", "--max-time", "20", "-o", "/dev/null",
        "-w", "connect=%{http_connect} http=%{http_code} verify=%{ssl_verify_result}",
        `https://${endpoint}/`,
      ] },
      onData() {},
      onStdout(data) { stdout += data; },
      onStderr(data) { stderr += data; },
      review: async () => "deny",
      reviewDomain: async ({ hostname, port }) => {
        const action = scenario === "approve" && hostname === "example.com" && port === 443
          ? "allow" : "deny";
        approvals.push(`${hostname}:${port} ${action}`);
        return action;
      },
    });
    const asks = stderr.match(/TEST_RUNTIME_ASK_CALLED/g)?.length ?? 0;
    const result = stdout.trim().split("\n").at(-1);
    const error = stderr.match(/^curl: .*/m)?.[0];
    t.diagnostic(JSON.stringify({ exitCode, result, error, asks, approvals }));
    const dynamic = scenario === "reject" || scenario === "approve";
    assert.equal(asks, dynamic ? 1 : 0);
    assert.deepEqual(approvals, dynamic ? [`${valid} ${scenario === "approve" ? "allow" : "deny"}`] : []);
    if (scenario === "expired") {
      assert.equal(exitCode, 60);
      assert.match(result, /^connect=200 http=000 /);
      assert.match(error, /certificate/i);
      // An identical failure for the valid control is not evidence of expiration.
      if (version.includes(" LibreSSL/")) assert.match(error, /expired/i);
    } else if (scenario === "valid" || scenario === "approve") {
      assert.equal(exitCode, 0);
      assert.equal(result, "connect=200 http=200 verify=0");
      if (scenario === "valid") validPassed = true;
    } else {
      assert.equal(exitCode, 56);
      assert.match(result, /^connect=403 http=000 /);
    }
  });
}
