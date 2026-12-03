import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  EXTENSION_NAME,
  PACKAGE_ROOT,
  PROJECT_CONFIG_PATH,
  USER_CONFIG_RELATIVE_PATH,
} from "./consts.ts";
import { configAgentDir } from "./config.ts";
import { pathSurfaceInfo } from "../path-surfaces.ts";
import type { BoundaryRequest } from "../broker/index.ts";

export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function protectedWriteHardDeny(
  request: BoundaryRequest,
): { rule: string; reason: string } | undefined {
  const isWrite =
    request.surface === "filesystem-write" ||
    pathSurfaceInfo(request.surface)?.effect === "write" ||
    /\b(?:write|create|delete|rename|chmod|chown)\b/i.test(
      request.operation,
    );
  if (!isWrite) return;
  const target = request.resolvedPath || request.path;
  if (!target) return;
  const resolvedTarget = resolve(request.cwd, target);
  const agentDirs = new Set([configAgentDir(), configAgentDir(homedir())]);
  const protectedDirectories = [PACKAGE_ROOT];
  for (const agentDir of agentDirs) {
    // Profile directories can be symlinks; protect both path spellings.
    const roots = new Set([agentDir]);
    try {
      roots.add(realpathSync(agentDir));
    } catch {
      // The profile need not exist yet; still protect its configured path.
    }
    for (const root of roots) {
      protectedDirectories.push(
        join(root, "logs"),
        join(root, dirname(USER_CONFIG_RELATIVE_PATH)),
      );
    }
  }
  if (
    protectedDirectories.some((path) => isWithin(path, resolvedTarget)) ||
    resolvedTarget === join(request.cwd, PROJECT_CONFIG_PATH)
  ) {
    return {
      rule: "security-control-tampering",
      reason:
        "writing security extension code, policy, configuration, or audit data is forbidden",
    };
  }
}

export function assertTrustedInstallation(
  cwd: string,
  packageRoot = PACKAGE_ROOT,
): void {
  const realCwd = realpathSync(cwd);
  const realPackageRoot = realpathSync(packageRoot);
  if (isWithin(realCwd, realPackageRoot)) {
    throw new Error(
      `${EXTENSION_NAME}: refusing security policy loaded from agent-writable workspace ${realPackageRoot}`,
    );
  }
}

