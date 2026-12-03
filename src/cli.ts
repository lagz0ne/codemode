#!/usr/bin/env bun
// cm CLI. The two commands the model uses are `repl` and `poll`;
// the rest are for people and for scripts.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionPaths, type SessionPaths } from "./session.ts";
import { runDaemon, POLL_DEFAULT_MS, type ReplRequest } from "./daemon.ts";
import { FALLBACK, TOOLS, binDir, ensureTools, toolStatus } from "./toolchain.ts";
// Embedded so a compiled binary can install the skill without the repo.
import SKILL_MD from "../skills/cm/SKILL.md" with { type: "text" };

const VERSION = "0.1.0";

const HELP = `cm ${VERSION}: one persistent JavaScript VM behind two commands.

Model-facing:
  cm repl [-d DESC] [--timeout MS] [--sync | --no-wait] [-e CODE | FILE]
      Run a script (from -e, FILE, or stdin). Prints the receipt "(dispatched #N)",
      then waits until the script ends or detaches (~30 s) and prints its events.
      Sending it again would run it twice.
  cm poll [--max MS]
      Wait for events (results, late output, finished background tasks).
      Default wait ${POLL_DEFAULT_MS / 1000} s, max 270 s.

  cm intro
      Print the instructions for the model: how to work through cm repl and
      cm poll, and the globals. Give this text to any agent that has a shell.

People and scripts:
  cm status         scripts and background tasks still running
  cm abort N        stop script #N and its shell commands
  cm kill TASK      stop a background task (e.g. sh3)
  cm stop           stop this project's daemon (VM state is lost)
  cm api            print the globals as TypeScript declarations
  cm tools [install [NAME...]]
                    show or install the pinned rg, fd, jq, ast-grep
                    (the daemon also fetches missing ones itself)
  cm install-skill [--project]
                    copy the skill to ~/.claude/skills/cm
                    (or ./.claude/skills/cm with --project)
  cm daemon         run the daemon in the foreground (internal)

A script runs in the directory cm repl was called from: $, file(), edit(),
write() and path.resolve() resolve relative paths there. The VM (and its variables)
is shared by every directory of the same git repository.

Environment: CM_SESSION (separate VM per value), CM_HOME (default ~/.cm),
CM_IDLE_MS (daemon exits when idle this long, default 6 h),
CM_NO_DOWNLOAD=1 (never fetch the pinned tools).
Activation in Claude Code is manual: /cm in a session, or CM=1 with the plugin (see README).
Rules: ~/.config/cm/rules.json and <project>/.cm/rules.json (see README).`;

function die(msg: string, code = 2): never {
  process.stderr.write(`cm: ${msg}\n`);
  process.exit(code);
}

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {};
  const rest: string[] = [];
  const withValue = new Set(["-d", "--description", "--timeout", "-e", "--eval", "--max"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--") && a.includes("=")) {
      const [k, v] = a.split(/=(.*)/s);
      flags[k] = v;
    } else if (withValue.has(a)) {
      if (i + 1 >= argv.length) die(`${a} needs a value`);
      flags[a] = argv[++i];
    } else if (a.startsWith("-") && a !== "-") flags[a] = true;
    else rest.push(a);
  }
  return { flags, rest };
}

// ---------- talking to the daemon ----------

async function call(p: SessionPaths, route: string, body?: unknown): Promise<any> {
  const r = await fetch(`http://cm${route}`, {
    unix: p.socket,
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    // Long polls: no client-side timeout.
    signal: undefined,
  } as any);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

async function alive(p: SessionPaths) {
  if (!fs.existsSync(p.socket)) return false;
  try {
    await call(p, "/status");
    return true;
  } catch {
    return false;
  }
}

function selfCommand(): string[] {
  const exe = process.execPath;
  const script = process.argv[1];
  // Running from source (bun src/cli.ts) vs a compiled binary.
  if (script && /\.(ts|js|mjs)$/.test(script) && !script.startsWith("/$bunfs")) return [exe, script];
  return [exe];
}

async function ensureDaemon(p: SessionPaths) {
  if (await alive(p)) return;
  fs.mkdirSync(p.dir, { recursive: true });
  let lockFd: number | null = null;
  try {
    lockFd = fs.openSync(p.lock, "wx");
  } catch {
    // Someone else is starting it; drop a stale lock (> 15 s).
    try {
      if (Date.now() - fs.statSync(p.lock).mtimeMs > 15_000) fs.rmSync(p.lock, { force: true });
    } catch {}
  }
  try {
    if (lockFd !== null) {
      const [cmd, ...args] = selfCommand();
      const out = fs.openSync(p.log, "a");
      const child = spawn(cmd, [...args, "daemon"], {
        cwd: p.project,
        detached: true,
        stdio: ["ignore", out, out],
        env: { ...process.env, CM_DAEMON: "1" },
      });
      child.unref();
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (await alive(p)) return;
      await Bun.sleep(50);
    }
    die(`the daemon did not start; see ${p.log}`);
  } finally {
    if (lockFd !== null) {
      fs.closeSync(lockFd);
      fs.rmSync(p.lock, { force: true });
    }
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

// ---------- commands ----------

async function main() {
  const [cmd, ...argv] = process.argv.slice(2);
  const { flags, rest } = parseArgs(argv);
  switch (cmd) {
    case undefined:
    case "help":
    case "-h":
    case "--help":
      console.log(HELP);
      return;
    case "-v":
    case "--version":
    case "version":
      console.log(VERSION);
      return;
    case "daemon":
      await runDaemon(sessionPaths());
      return;
    case "intro":
      // The skill text without its frontmatter: the same instructions for any agent.
      console.log(SKILL_MD.replace(/^---\n[\s\S]*?\n---\n+/, "").trim());
      return;
    case "api": {
      const m = SKILL_MD.match(/```ts\n(\/\/ cm globals[\s\S]*?)```/);
      console.log(m ? m[1].trim() : "declarations block not found in SKILL.md");
      return;
    }
    case "tools": {
      if (rest[0] === "install") {
        const rs = await ensureTools({ names: rest.length > 1 ? rest.slice(1) : undefined });
        for (const r of rs) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}: ${r.message}`);
        if (rs.some((r) => !r.ok)) process.exit(1);
        return;
      }
      console.log(`bundled tools dir: ${binDir()} (appended to PATH for $)`);
      for (const s of toolStatus()) {
        const pinned = TOOLS.find((t) => t.name === s.name)!;
        console.log(`${s.name.padEnd(8)} ${s.state.padEnd(8)} ${s.path ?? (s.supported ? `run: cm tools install ${s.name}` : `no pinned build here; fallback: ${FALLBACK[s.name]}`)}${s.state === "bundled" ? ` (${pinned.version})` : ""}`);
      }
      return;
    }
    case "install-skill": {
      const base = flags["--project"] ? path.join(process.cwd(), ".claude", "skills") : path.join(os.homedir(), ".claude", "skills");
      const dir = path.join(base, "cm");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "SKILL.md"), SKILL_MD);
      console.log(`installed ${path.join(dir, "SKILL.md")}`);
      return;
    }
  }

  const p = sessionPaths();
  switch (cmd) {
    case "repl": {
      let code = typeof flags["-e"] === "string" ? flags["-e"] : typeof flags["--eval"] === "string" ? (flags["--eval"] as string) : "";
      if (!code && rest[0] && rest[0] !== "-") code = fs.readFileSync(rest[0], "utf8");
      if (!code) code = await readStdin();
      if (!code.trim()) die("no code: pass -e CODE, a file, or a heredoc on stdin");
      const req: ReplRequest = {
        code,
        description: (flags["-d"] ?? flags["--description"]) as string | undefined,
        timeoutMs: flags["--timeout"] ? Number(flags["--timeout"]) : undefined,
        sync: !!flags["--sync"],
        noWait: !!flags["--no-wait"],
        // Relative paths in this script resolve against the directory this call ran in.
        cwd: fs.realpathSync(process.cwd()),
      };
      await ensureDaemon(p);
      const r = await call(p, "/repl", req);
      process.stdout.write(r.text.endsWith("\n") ? r.text : r.text + "\n");
      return;
    }
    case "poll": {
      await ensureDaemon(p);
      const r = await call(p, "/poll", { maxMs: flags["--max"] ? Number(flags["--max"]) : undefined });
      process.stdout.write(r.text + "\n");
      return;
    }
    case "status": {
      if (!(await alive(p))) {
        console.log(`no daemon for ${p.project}`);
        return;
      }
      console.log(JSON.stringify(await call(p, "/status"), null, 2));
      return;
    }
    case "abort": {
      if (!(await alive(p))) die("no daemon running");
      const r = await call(p, "/abort", { id: Number(rest[0]) });
      console.log(r.ok ? `aborted #${rest[0]}` : `#${rest[0]} is not running`);
      return;
    }
    case "kill": {
      if (!(await alive(p))) die("no daemon running");
      const r = await call(p, "/kill", { taskId: rest[0] });
      console.log(r.ok ? `stopped ${rest[0]}` : `${rest[0]} is not running`);
      return;
    }
    case "stop": {
      if (!(await alive(p))) {
        console.log("no daemon running");
        return;
      }
      await call(p, "/shutdown", {});
      console.log(`stopped the daemon for ${p.project}`);
      return;
    }
    default:
      die(`unknown command ${cmd}\n\n${HELP}`);
  }
}

main().catch((e) => die(e?.message ?? String(e), 1));
