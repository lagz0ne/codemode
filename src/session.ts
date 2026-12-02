// Where a session's daemon lives. One daemon (one VM) per project.
// The project is CODEMODE_SESSION if set, else the git top level of the cwd,
// else the cwd. So `cd sub/dir` in a later Bash call reaches the same VM, and
// that call's script runs in sub/dir (the CLI sends its cwd with each script).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SessionPaths {
  project: string;
  key: string;
  dir: string;
  socket: string;
  log: string;
  epoch: string;
  lock: string;
  outDir: string;
}

export function codemodeHome() {
  return process.env.CODEMODE_HOME || path.join(os.homedir(), ".codemode");
}

export function projectDir(cwd = process.cwd()): string {
  const real = fs.realpathSync(cwd);
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: real, encoding: "utf8" });
  if (r.status === 0 && r.stdout.trim()) return fs.realpathSync(r.stdout.trim());
  return real;
}

export function sessionPaths(cwd = process.cwd()): SessionPaths {
  const project = projectDir(cwd);
  const key = createHash("sha256")
    .update(project + "\0" + (process.env.CODEMODE_SESSION ?? ""))
    .digest("hex")
    .slice(0, 12);
  // Unix socket paths are limited to ~104 bytes, so keep this short.
  const dir = path.join(codemodeHome(), "s", key);
  return {
    project,
    key,
    dir,
    socket: path.join(dir, "sock"),
    log: path.join(dir, "daemon.log"),
    epoch: path.join(dir, "epoch"),
    lock: path.join(dir, "start.lock"),
    outDir: path.join(dir, "out"),
  };
}
