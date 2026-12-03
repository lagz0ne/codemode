// `$`: the template-tag shell.
//  - each ${} value is single-quoted as one argument (arrays: one per item; {raw} unquoted)
//  - stderr is merged into stdout
//  - non-zero exit throws ShellError, except exit 1 from an "answer" command
//    (grep, rg, ast-grep, find, diff, test, [, git diff, git grep) at the end of the line
//  - a successful command keeps its whole output (spill file, up to 64 MiB)
//  - a failing command's output can lose its middle
//  - past its timeout a command moves to the background instead of dying,
//    except a command that starts with `sleep`, which is stopped
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { INSPECT } from "./format.ts";

export const INLINE_LIMIT = 30_000; // bytes of output kept in `stdout`
export const SPILL_LIMIT = 64 * 1024 * 1024; // bytes kept in the spill file
export const DEFAULT_TIMEOUT = 600_000;
export const MAX_TIMEOUT = 7_200_000;
const TAIL_KEEP = 15_000;

export interface BackgroundTask {
  taskId: string;
  command: string;
  outputPath: string;
  pid: number | undefined;
  startedAt: number;
  exitCode?: number | null;
  done: boolean;
  kill(): void;
}

export interface ShellHost {
  cwd: string;
  outDir: string;
  /** Returns a reason when the command is denied. */
  check(command: string): string | null;
  nextId(): string;
  onBackground(task: BackgroundTask): void;
  onTaskDone(task: BackgroundTask): void;
  /** Resolves when tools this command may need are ready (e.g. a download in flight). */
  ready?(command: string): Promise<void> | undefined;
  /** Advice for a "command not found" (exit 127), or null. */
  missingHint?(command: string): string | null;
}

/** Per-script hooks so abort() can kill a script's commands. */
export interface ShellOwner {
  track(kill: () => void): () => void;
  aborted(): boolean;
}

export interface ShellOptions {
  throws: boolean;
  quiet: boolean;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string>;
  /** Start in the background at once (the Bash stand-in's run_in_background). */
  background?: boolean;
}

export class ShellOutput {
  stdout = "";
  /** The harness's own notices (the command's stderr is merged into stdout). */
  stderr = "";
  exitCode: number | null = 0;
  truncated = false;
  /** True when `stdout` holds the whole output. */
  whole = true;
  file?: string;
  bytes?: number;
  running?: { taskId: string; outputPath: string };
  error?: string;
  note?: string;
  command = "";

  text() {
    return this.stdout;
  }
  lines() {
    return splitLines(this.stdout);
  }
  json() {
    return JSON.parse(this.stdout);
  }
  get output() {
    let s = this.stdout;
    if (this.stderr) s += (s && !s.endsWith("\n") ? "\n" : "") + `[stderr] ${this.stderr.trim()}`;
    if (this.error) s += (s && !s.endsWith("\n") ? "\n" : "") + `[error] ${this.error}`;
    if (this.note) s += (s && !s.endsWith("\n") ? "\n" : "") + `[note] ${this.note}`;
    if (this.running) s += (s && !s.endsWith("\n") ? "\n" : "") + `[running in background as ${this.running.taskId}; output streams to ${this.running.outputPath}]`;
    else if (this.exitCode !== 0) s += (s && !s.endsWith("\n") ? "\n" : "") + `[exit ${this.exitCode}]`;
    return s;
  }
  /** The whole output: reads the spill file when there is one. */
  fullText(): string {
    const f = this.running?.outputPath ?? (this.truncated && this.whole === false && this.file ? this.file : undefined);
    if (f && fs.existsSync(f)) return fs.readFileSync(f, "utf8");
    return this.stdout;
  }
  [INSPECT]() {
    return this.output || (this.exitCode === 0 ? "(no output, exit 0)" : "");
  }
  toString() {
    return this.stdout;
  }
}

export class ShellError extends Error {
  constructor(public result: ShellOutput) {
    const why = result.error ?? `exit ${result.exitCode}`;
    const head = result.stdout.trim().split("\n").slice(-20).join("\n");
    super(`${why}: ${result.command}${head ? "\n" + head : ""}`);
    this.name = "ShellError";
    Object.assign(this, {
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      truncated: result.truncated,
      whole: result.whole,
      file: result.file,
      bytes: result.bytes,
      error: result.error,
      output: result.output,
    });
  }
  [INSPECT]() {
    return `ShellError: ${this.result.command}\n${this.result.output}`;
  }
}

function splitLines(s: string) {
  const l = s.split("\n");
  if (l.length && l[l.length - 1] === "") l.pop();
  return l;
}

// ---------- quoting ----------

export function quote(s: string): string {
  if (s === "") return "''";
  if (/^[A-Za-z0-9_\/.,:=+@%-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function interp(v: any): string {
  if (v == null) return "''";
  if (Array.isArray(v)) return v.map(interp).join(" ");
  if (typeof v === "object" && typeof v.raw === "string" && Object.keys(v).length === 1) return v.raw;
  if (typeof v === "object" && typeof v.stdout === "string" && "exitCode" in v) return quote(v.stdout.replace(/\n$/, ""));
  return quote(String(v));
}

export function buildCommand(strings: TemplateStringsArray | string[], values: unknown[]): string {
  const raw: readonly string[] = (strings as any).raw ?? strings;
  let s = "";
  raw.forEach((part, i) => {
    s += part.replace(/\\`/g, "`").replace(/\\\$\{/g, "${");
    if (i < values.length) s += interp(values[i]);
  });
  return s;
}

// ---------- the "exit 1 is an answer" rule ----------

const ANSWER_NOTES: Record<string, string> = {
  grep: "exit 1 from grep means no match",
  egrep: "exit 1 from egrep means no match",
  fgrep: "exit 1 from fgrep means no match",
  rg: "exit 1 from rg means no match",
  find: "exit 1 from find means some paths could not be read (not a failure of the search)",
  diff: "exit 1 from diff means the files differ",
  test: "exit 1 from test means the condition is false",
  "[": "exit 1 from [ means the condition is false",
  "ast-grep": "exit 1 from ast-grep means no match",
  "git diff": "exit 1 from git diff means there are differences",
  "git grep": "exit 1 from git grep means no match",
};

/** Words of the last simple command, or null when unsure. */
export function lastCommandWords(cmd: string): string[] | null {
  const segs: string[] = [];
  let cur = "";
  let q: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      cur += c;
      if (c === "\\" && q === '"') cur += cmd[++i] ?? "";
      else if (c === q) q = null;
      continue;
    }
    if (c === "\\") {
      cur += c + (cmd[++i] ?? "");
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
      continue;
    }
    if (c === "`" || c === "(" || c === ")") return null;
    if (c === "#" && (cur === "" || /\s$/.test(cur))) {
      while (i < cmd.length && cmd[i] !== "\n") i++;
      segs.push(cur);
      cur = "";
      continue;
    }
    if (c === ";" || c === "\n" || c === "|" || c === "&") {
      if ((c === "|" || c === "&") && cmd[i + 1] === c) i++;
      segs.push(cur);
      cur = "";
      continue;
    }
    cur += c;
  }
  if (q) return null;
  segs.push(cur);
  const last = segs.map((s) => s.trim()).filter(Boolean).pop();
  if (!last) return null;
  const words = (last.match(/'[^']*'|"(?:\\.|[^"])*"|\S+/g) ?? []).map((w) => w.replace(/^['"]|['"]$/g, ""));
  while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words[0] === "command" || words[0] === "exec") words.shift();
  return words.length ? words : null;
}

export function answerNote(cmd: string): string | null {
  const w = lastCommandWords(cmd);
  if (!w) return null;
  const base = path.basename(w[0]);
  if (base === "git") {
    let i = 1;
    while (i < w.length && w[i].startsWith("-")) i += w[i] === "-C" || w[i] === "-c" ? 2 : 1;
    const sub = w[i];
    return ANSWER_NOTES[`git ${sub}`] ?? null;
  }
  return ANSWER_NOTES[base] ?? null;
}

// ---------- running ----------

export async function runShell(
  host: ShellHost,
  owner: ShellOwner | null,
  command: string,
  opts: ShellOptions,
): Promise<ShellOutput> {
  const out = new ShellOutput();
  out.command = command;
  const fail = (err: string) => {
    out.error = err;
    out.exitCode = null;
    if (opts.throws) throw new ShellError(out);
    return out;
  };
  if (owner?.aborted()) return fail("the script was aborted");
  const wait = host.ready?.(command);
  if (wait) await wait;
  const denied = host.check(command);
  if (denied) return fail(`denied: ${denied}`);
  if (/(^|[\s;|&])(nohup|setsid|disown)(\s|$)|[^&]&\s*$/.test(command)) {
    out.stderr += "warning: nohup/setsid/disown/trailing & start processes the user cannot see or stop. Use .timeout(ms) to move a long command to the background.\n";
  }
  const timeout = opts.background ? 0 : Math.min(opts.timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
  const id = host.nextId();
  fs.mkdirSync(host.outDir, { recursive: true });
  const file = path.join(host.outDir, `${id}.out`);
  const fd = fs.openSync(file, "w");
  const cwd = opts.cwd ? path.resolve(host.cwd, opts.cwd) : host.cwd;

  let child: ChildProcess;
  try {
    child = spawn("bash", ["-c", `exec 2>&1\n${command}`], {
      cwd,
      env: { ...process.env, ...opts.env },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true, // own process group: kill(-pid) stops the whole tree
    });
  } catch (e: any) {
    fs.closeSync(fd);
    return fail(`could not start bash: ${e.message}`);
  }
  const killTree = (sig: NodeJS.Signals = "SIGTERM") => {
    try {
      if (child.pid) process.kill(-child.pid, sig);
    } catch {}
  };

  let bytes = 0;
  let written = 0;
  let head = Buffer.alloc(0);
  let tail: Buffer[] = [];
  let tailLen = 0;
  const onData = (b: Buffer) => {
    bytes += b.length;
    if (written < SPILL_LIMIT) {
      const part = b.subarray(0, SPILL_LIMIT - written);
      try {
        fs.writeSync(fd, part);
      } catch {}
      written += part.length;
    }
    if (head.length < INLINE_LIMIT) head = Buffer.concat([head, b.subarray(0, INLINE_LIMIT - head.length)]);
    tail.push(b);
    tailLen += b.length;
    while (tailLen - tail[0].length >= TAIL_KEEP) tailLen -= tail.shift()!.length;
  };
  child.stdout!.on("data", onData);
  child.stderr!.on("data", onData);

  const exited = new Promise<number | null>((res) => {
    child.on("close", (code, sig) => res(code ?? (sig ? 128 + (({ SIGTERM: 15, SIGKILL: 9, SIGINT: 2 } as any)[sig] ?? 1) : null)));
    child.on("error", () => res(127));
  });
  const untrack = owner?.track(() => killTree("SIGKILL")) ?? (() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((res) => (timer = setTimeout(() => res("timeout"), timeout)));
  const first = await Promise.race([exited, timedOut]);
  clearTimeout(timer);
  untrack();

  if (first === "timeout") {
    if (!opts.background && /^\s*sleep\b/.test(command)) {
      killTree("SIGKILL");
      await exited;
      fs.closeSync(fd);
      fs.rmSync(file, { force: true });
      out.stdout = head.toString("utf8");
      return fail(`stopped at its ${timeout} ms timeout (a command that starts with sleep is stopped, not moved to the background)`);
    }
    const task: BackgroundTask = {
      taskId: id,
      command,
      outputPath: file,
      pid: child.pid,
      startedAt: Date.now(),
      done: false,
      kill: () => killTree("SIGTERM"),
    };
    host.onBackground(task);
    exited.then((code) => {
      try {
        fs.closeSync(fd);
      } catch {}
      task.exitCode = code;
      task.done = true;
      host.onTaskDone(task);
    });
    out.exitCode = null;
    out.stdout = head.toString("utf8");
    out.bytes = bytes;
    out.whole = false;
    out.truncated = true;
    out.file = file;
    out.running = { taskId: id, outputPath: file };
    out.stderr += opts.background
      ? `started in the background as ${id}; output streams to ${file}. A task-done event arrives when it ends.\n`
      : `still running after ${timeout} ms; moved to the background as ${id}. Read ${file} later instead of running it again.\n`;
    return out;
  }

  fs.closeSync(fd);
  const code = first as number | null;
  out.exitCode = code;
  out.bytes = bytes;
  let ok = code === 0;
  if (code === 1) {
    const note = answerNote(command);
    if (note) {
      ok = true;
      out.note = note;
    }
  }
  if (owner?.aborted()) {
    fs.rmSync(file, { force: true });
    out.stdout = head.toString("utf8");
    return fail("the script was aborted");
  }
  if (code === 127 && host.missingHint) {
    const m = head.toString("utf8").match(/(?:^|\n)(?:\S+: )?(?:line \d+: )?([\w.+-]+): (?:command )?not found/);
    const hint = m ? host.missingHint(m[1]) : null;
    if (hint) out.note = hint;
  }
  const willThrow = !ok && opts.throws;
  if (bytes <= INLINE_LIMIT) {
    out.stdout = head.toString("utf8");
    fs.rmSync(file, { force: true });
  } else if (!willThrow) {
    // Success (or nothrow): keep the whole output in the spill file.
    out.stdout = head.toString("utf8");
    out.truncated = true;
    out.whole = false;
    out.file = file;
    out.stderr += `output is ${bytes} bytes; stdout holds the first ${INLINE_LIMIT}. Whole output${bytes > SPILL_LIMIT ? ` (first ${SPILL_LIMIT} bytes)` : ""} is in ${file}; .text() on the promise reads it.\n`;
  } else {
    // Failure: no spill; keep head and tail, cut the middle.
    const tailBuf = Buffer.concat(tail).subarray(-TAIL_KEEP);
    const keptHead = head.subarray(0, INLINE_LIMIT - TAIL_KEEP);
    out.stdout = `${keptHead.toString("utf8")}\n[... ${bytes - keptHead.length - tailBuf.length} bytes cut from the middle ...]\n${tailBuf.toString("utf8")}`;
    out.truncated = true;
    out.whole = false;
    fs.rmSync(file, { force: true });
    out.stderr += `failing command printed ${bytes} bytes; the middle was cut.\n`;
  }
  if (!ok && opts.throws) throw new ShellError(out);
  return out;
}

/** The thenable returned by `$`. Options chain before it starts (next microtask). */
export class ShellPromise implements PromiseLike<ShellOutput> {
  private p?: Promise<ShellOutput>;
  private opts: ShellOptions = { throws: true, quiet: false };
  constructor(
    private host: ShellHost,
    private owner: ShellOwner | null,
    readonly command: string,
    timeout?: number,
  ) {
    if (timeout != null) this.opts.timeout = timeout;
    queueMicrotask(() => this.start());
  }
  private start() {
    return (this.p ??= runShell(this.host, this.owner, this.command, this.opts));
  }
  private set(k: keyof ShellOptions, v: any) {
    if (this.p) throw new Error(`.${k}() must be chained right after $\`...\`, before the command starts`);
    (this.opts as any)[k] = v;
    return this;
  }
  nothrow() {
    return this.set("throws", false);
  }
  throws(b = true) {
    return this.set("throws", b);
  }
  quiet() {
    return this.set("quiet", true);
  }
  timeout(ms: number) {
    return this.set("timeout", ms);
  }
  cwd(dir: string) {
    return this.set("cwd", dir);
  }
  env(vars: Record<string, string>) {
    return this.set("env", vars);
  }
  then<A = ShellOutput, B = never>(a?: ((v: ShellOutput) => A | PromiseLike<A>) | null, b?: ((e: any) => B | PromiseLike<B>) | null) {
    return this.start().then(a, b);
  }
  catch<B = never>(b?: ((e: any) => B | PromiseLike<B>) | null) {
    return this.start().catch(b);
  }
  finally(f?: (() => void) | null) {
    return this.start().finally(f);
  }
  /** Whole output (reads the spill file, up to 64 MiB). */
  text() {
    return this.start().then((o) => o.fullText());
  }
  lines() {
    return this.text().then(splitLines);
  }
  json() {
    return this.text().then((t) => JSON.parse(t));
  }
  [INSPECT]() {
    return `ShellPromise { ${this.command} }`;
  }
}
