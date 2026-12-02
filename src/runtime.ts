// The VM core: one persistent JS context, a script scheduler, the globals and
// the event queue. It knows nothing about sockets or the CLI, so another host
// (for example a standalone harness with its own model loop) can reuse it.
import vm from "node:vm";
import fs from "node:fs";
import path from "node:path";
import { rewrite, RewriteError, SCRIPT_PARAMS } from "./rewrite.ts";
import { cut, formatError, inspect, preview, renderResult, settleResult } from "./format.ts";
import { ShellPromise, buildCommand, type BackgroundTask, type ShellHost, type ShellOwner } from "./shell.ts";
import { makeFileApi } from "./files.ts";
import { firstMatch, loadRules, type Rules } from "./rules.ts";
import { renderDelivery, type Event } from "./events.ts";
import type { McpHub } from "./mcp.ts";

export const DETACH_MS = 30_000;
export const SCRIPT_MAX_MS = 600_000;
const CONSOLE_RING = 2_000;

type State = "waiting" | "running" | "detached" | "settled";

interface Script {
  id: number;
  source: string;
  description?: string;
  timeoutMs: number;
  state: State;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  logs: string[];
  lateLogs: string[];
  lateTimer?: ReturnType<typeof setTimeout>;
  stderr: string[];
  timers: Set<any>;
  kills: Set<() => void>;
  aborted: boolean;
  detachTimer?: ReturnType<typeof setTimeout>;
  settledPromise: Promise<void>;
  resolveSettled: () => void;
  detachedPromise: Promise<void>;
  resolveDetached: () => void;
}

export interface RuntimeOptions {
  cwd: string;
  outDir: string;
  detachMs?: number;
  rules?: Rules;
  mcp?: McpHub;
  /** Set when an earlier VM for this session existed and its state is gone. */
  stateLost?: string;
  /** Advice for a "command not found" (exit 127). */
  missingHint?: (command: string) => string | null;
  /** Called before each shell command; may return a promise to wait on. */
  shellReady?: (command: string) => Promise<void> | undefined;
}

export class Runtime {
  readonly cwd: string;
  readonly outDir: string;
  readonly detachMs: number;
  private rules: Rules;
  private mcp?: McpHub;
  private missingHint?: (command: string) => string | null;
  private shellReady?: (command: string) => Promise<void> | undefined;
  private ctx: vm.Context;
  private scripts = new Map<number, Script>();
  private queue: Script[] = [];
  private attached: Script | null = null;
  private seq = 0;
  private shellSeq = 0;
  private events: Event[] = [];
  private eventWaiters = new Set<() => void>();
  readonly tasks = new Map<string, BackgroundTask>();
  private consoleRing: string[] = [];
  private consoleDropped = 0;
  private current: Script | null = null;
  lastActivity = Date.now();

  constructor(opts: RuntimeOptions) {
    this.cwd = opts.cwd;
    this.outDir = opts.outDir;
    this.detachMs = opts.detachMs ?? DETACH_MS;
    this.rules = opts.rules ?? loadRules(opts.cwd);
    this.mcp = opts.mcp;
    this.missingHint = opts.missingHint;
    this.shellReady = opts.shellReady;
    this.ctx = vm.createContext({});
    this.installGlobals();
    if (opts.stateLost) this.push({ kind: "notice", at: now(), text: opts.stateLost });
  }

  // ---------- public API ----------

  /** Queue a script. Returns its eval id at once (the receipt). */
  submit(source: string, opts: { description?: string; timeoutMs?: number } = {}): number {
    this.lastActivity = Date.now();
    const id = ++this.seq;
    let resolveSettled!: () => void;
    let resolveDetached!: () => void;
    const s: Script = {
      id,
      source,
      description: opts.description,
      timeoutMs: Math.min(opts.timeoutMs ?? SCRIPT_MAX_MS, SCRIPT_MAX_MS),
      state: "waiting",
      queuedAt: Date.now(),
      logs: [],
      lateLogs: [],
      stderr: [],
      timers: new Set(),
      kills: new Set(),
      aborted: false,
      settledPromise: new Promise((r) => (resolveSettled = r)),
      resolveSettled: () => resolveSettled(),
      detachedPromise: new Promise((r) => (resolveDetached = r)),
      resolveDetached: () => resolveDetached(),
    };
    this.scripts.set(id, s);
    this.queue.push(s);
    this.pump();
    return id;
  }

  /** Wait until the script settles or detaches, or maxMs passes. */
  async waitAttached(id: number, maxMs = Infinity): Promise<State | undefined> {
    const s = this.scripts.get(id);
    if (!s) return undefined;
    await raceTimeout(Promise.race([s.settledPromise, s.detachedPromise]), maxMs);
    return s.state;
  }

  async waitSettled(id: number, maxMs = Infinity): Promise<State | undefined> {
    const s = this.scripts.get(id);
    if (!s) return undefined;
    await raceTimeout(s.settledPromise, maxMs);
    return s.state;
  }

  scriptState(id: number): State | undefined {
    return this.scripts.get(id)?.state;
  }

  hasEvents() {
    return this.events.length > 0;
  }

  /** Wait for at least one event (or maxMs), then a short batch window. */
  async waitEvents(maxMs: number, batchMs = 150): Promise<boolean> {
    if (!this.events.length) {
      await new Promise<void>((res) => {
        const t = setTimeout(done, maxMs);
        const w = () => done();
        function done() {
          clearTimeout(t);
          res();
        }
        this.eventWaiters.add(w);
        setTimeout(() => this.eventWaiters.delete(w), maxMs + 10);
      });
      if (!this.events.length) return false;
    }
    if (batchMs > 0) await new Promise((r) => setTimeout(r, batchMs));
    return true;
  }

  /** Take queued events and render them as one delivery. */
  deliver(): string {
    this.flushAllLate();
    const { text, used } = renderDelivery(this.events, this.statusLine());
    this.events.splice(0, used);
    return text;
  }

  /** Take queued events raw (for hosts that render their own way, and tests). */
  drain(): Event[] {
    this.flushAllLate();
    return this.events.splice(0);
  }

  /** Status line: what still runs. null when nothing does. */
  statusLine(): string | null {
    const parts: string[] = [];
    for (const s of this.scripts.values()) {
      if (s.state === "settled") continue;
      const age = s.startedAt ? `${Math.round((Date.now() - s.startedAt) / 1000)} s` : "queued";
      parts.push(`#${s.id} ${s.state === "waiting" ? "waiting" : `still running (${s.state}, ${age})`}`);
    }
    for (const t of this.tasks.values()) {
      if (!t.done) parts.push(`task ${t.taskId} running ${Math.round((Date.now() - t.startedAt) / 1000)} s: ${t.command.slice(0, 60)} (output: ${t.outputPath})`);
    }
    return parts.length ? parts.join("; ") : null;
  }

  running() {
    return [...this.scripts.values()]
      .filter((s) => s.state !== "settled")
      .map((s) => ({
        id: s.id,
        snippet: s.source.trim().split("\n")[0].slice(0, 80),
        description: s.description,
        ageMs: s.startedAt ? Date.now() - s.startedAt : 0,
        state: s.state,
        settled: false,
        self: s === this.current,
        abort: () => this.abort(s.id),
      }));
  }

  abort(id: number): boolean {
    const s = this.scripts.get(id);
    if (!s || s.state === "settled") return false;
    s.aborted = true;
    for (const k of s.kills) k();
    s.kills.clear();
    if (s.state === "waiting") {
      this.queue = this.queue.filter((q) => q !== s);
      this.settle(s, { status: "aborted", error: "aborted before it started" });
    } else {
      this.settle(s, { status: "aborted", error: "aborted" });
    }
    return true;
  }

  killTask(taskId: string): boolean {
    const t = this.tasks.get(taskId);
    if (!t || t.done) return false;
    t.kill();
    return true;
  }

  shutdown() {
    for (const s of this.scripts.values()) if (s.state !== "settled") this.abort(s.id);
    for (const t of this.tasks.values()) if (!t.done) t.kill();
    this.mcp?.close();
  }

  isIdle() {
    return this.statusLine() === null;
  }

  // ---------- scheduling ----------

  private pump() {
    if (this.attached) return;
    const next = this.queue.shift();
    if (!next) return;
    this.attached = next;
    void this.start(next);
  }

  private detach(s: Script) {
    if (s.state !== "running") return;
    s.state = "detached";
    s.resolveDetached();
    if (this.attached === s) {
      this.attached = null;
      this.pump();
    }
  }

  private async start(s: Script) {
    s.state = "running";
    s.startedAt = Date.now();
    this.current = s;
    s.detachTimer = setTimeout(() => this.detach(s), this.detachMs);
    const hardStop = setTimeout(() => {
      if (s.state === "settled") return;
      s.aborted = true;
      for (const k of s.kills) k();
      this.settle(s, { status: "error", error: `Error: script stopped after ${s.timeoutMs} ms (its timeout)` });
    }, s.timeoutMs);
    try {
      let code: string;
      try {
        code = rewrite(s.source).code;
      } catch (e) {
        if (e instanceof RewriteError) throw new Error(e.message);
        throw e;
      }
      const g = this.ctx as any;
      g.__cm_args__ = this.scriptBindings(s);
      let p: Promise<unknown>;
      try {
        p = vm.runInContext(`(${code})(...globalThis.__cm_args__)`, this.ctx, {
          filename: `repl#${s.id}`,
          timeout: s.timeoutMs, // guards the synchronous part (e.g. while(true){})
        });
      } finally {
        delete g.__cm_args__;
      }
      const value = await settleResult(await p);
      if ((s.state as State) === "settled") return;
      this.settle(s, { status: "settled", result: renderResult(value) });
    } catch (e: any) {
      if ((s.state as State) === "settled") return;
      this.settle(s, { status: s.aborted ? "aborted" : "error", error: cut(formatError(e)) });
    } finally {
      clearTimeout(hardStop);
    }
  }

  private settle(s: Script, r: { status: "settled" | "error" | "aborted"; result?: string | null; error?: string }) {
    if (s.state === "settled") return;
    const wasAttached = this.attached === s;
    s.state = "settled";
    s.endedAt = Date.now();
    clearTimeout(s.detachTimer);
    for (const t of s.timers) clearTimeout(t), clearInterval(t);
    s.timers.clear();
    if (this.current === s) this.current = null;
    this.push({
      kind: "repl-eval",
      at: now(),
      eval: s.id,
      ms: s.endedAt - (s.startedAt ?? s.endedAt),
      status: r.status,
      logs: s.logs.map((l) => cut(l)),
      stderr: s.stderr.length ? s.stderr : undefined,
      result: r.result,
      error: r.error,
    });
    s.logs = [];
    s.resolveSettled();
    s.resolveDetached();
    if (wasAttached) {
      this.attached = null;
      this.pump();
    }
  }

  // ---------- events ----------

  private push(e: Event) {
    this.events.push(e);
    for (const w of this.eventWaiters) w();
    this.eventWaiters.clear();
  }

  private flushLate(s: Script) {
    clearTimeout(s.lateTimer);
    s.lateTimer = undefined;
    if (!s.lateLogs.length) return;
    this.push({ kind: "repl-late", at: now(), eval: s.id, logs: s.lateLogs.map((l) => cut(l)) });
    s.lateLogs = [];
  }

  private flushAllLate() {
    for (const s of this.scripts.values()) if (s.lateLogs.length) this.flushLate(s);
  }

  private logTo(s: Script, args: unknown[]) {
    const line = args.map((a) => (typeof a === "string" ? a : inspect(a))).join(" ");
    if (s.state !== "settled") s.logs.push(line);
    else {
      s.lateLogs.push(line);
      s.lateTimer ??= setTimeout(() => this.flushLate(s), 100);
    }
  }

  // ---------- globals ----------

  private shellHost(): ShellHost {
    return {
      cwd: this.cwd,
      outDir: this.outDir,
      check: (cmd) => firstMatch(this.rules.shell, cmd),
      nextId: () => `sh${++this.shellSeq}`,
      missingHint: this.missingHint,
      ready: this.shellReady,
      onBackground: (t) => this.tasks.set(t.taskId, t),
      onTaskDone: (t) => {
        let tail = "";
        try {
          const size = fs.statSync(t.outputPath).size;
          const fd = fs.openSync(t.outputPath, "r");
          const n = Math.min(size, 2000);
          const b = Buffer.alloc(n);
          fs.readSync(fd, b, 0, n, size - n);
          fs.closeSync(fd);
          tail = b.toString("utf8");
        } catch {}
        this.push({ kind: "task-done", at: now(), taskId: t.taskId, command: t.command, exitCode: t.exitCode ?? null, outputPath: t.outputPath, tail });
      },
    };
  }

  private scriptBindings(s: Script): unknown[] {
    const host = this.shellHost();
    const owner: ShellOwner = {
      track: (k) => {
        s.kills.add(k);
        return () => s.kills.delete(k);
      },
      aborted: () => s.aborted,
    };
    const $ = Object.assign(
      (strings: any, ...values: any[]) => {
        if (typeof strings === "string") return new ShellPromise(host, owner, strings, values[0]);
        return new ShellPromise(host, owner, buildCommand(strings, values));
      },
      { escape: (x: string) => buildCommand(["", ""], [x]) },
    );
    const files = makeFileApi({
      cwd: this.cwd,
      checkWrite: (a) => firstMatch(this.rules.write, a),
      checkRead: (a) => firstMatch(this.rules.read, a),
    });
    const guard = <F extends (...a: any[]) => any>(f: F) =>
      ((...a: any[]) => {
        if (s.aborted) throw new Error("the script was aborted");
        return f(...a);
      }) as F;
    const timers = {
      setTimeout: (fn: any, ms?: number, ...a: any[]) => {
        const t = setTimeout(() => {
          s.timers.delete(t);
          fn(...a);
        }, ms);
        s.timers.add(t);
        return t;
      },
      setInterval: (fn: any, ms?: number, ...a: any[]) => {
        const t = setInterval(() => fn(...a), ms);
        s.timers.add(t);
        return t;
      },
      clearTimeout: (t: any) => (clearTimeout(t), s.timers.delete(t)),
      clearInterval: (t: any) => (clearInterval(t), s.timers.delete(t)),
    };
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    const log = (...a: unknown[]) => this.logTo(s, a);
    const tools = this.toolsProxy();
    const searchTools = (q: string, max?: number) => this.searchTools(q, max);
    const describeTool = (n: string) => this.describeTool(n);
    const byName: Record<(typeof SCRIPT_PARAMS)[number], unknown> = {
      log,
      setTimeout: timers.setTimeout,
      setInterval: timers.setInterval,
      clearTimeout: timers.clearTimeout,
      clearInterval: timers.clearInterval,
      sleep,
      $,
      edit: guard(files.edit),
      write: guard(files.write),
      file: files.file,
      tools,
      searchTools,
      describeTool,
    };
    // Also expose this script's bindings as globals, for code that reads them
    // through `self.` or `globalThis.`. The newest script wins.
    const g = this.ctx as any;
    for (const k of SCRIPT_PARAMS) g[k] = byName[k];
    return SCRIPT_PARAMS.map((k) => byName[k]);
  }

  private installGlobals() {
    const g = this.ctx as any;
    const ring = (level: string) => (...a: unknown[]) => {
      this.consoleRing.push(`${level === "log" ? "" : `[${level}] `}${a.map((x) => (typeof x === "string" ? x : inspect(x))).join(" ")}`);
      if (this.consoleRing.length > CONSOLE_RING) {
        this.consoleRing.shift();
        this.consoleDropped++;
      }
    };
    g.console = {
      log: ring("log"),
      info: ring("info"),
      warn: ring("warn"),
      error: ring("error"),
      debug: ring("debug"),
      trace: ring("trace"),
      dir: ring("log"),
      table: ring("log"),
      tail: (n = 20) => this.consoleRing.slice(-n).join("\n"),
      buffer: () => this.consoleRing.join("\n"),
      dropped: () => this.consoleDropped,
      clear: () => {
        this.consoleRing = [];
      },
    };
    g.self = g;
    g.preview = preview;
    g.running = () => this.running();
    g.background = () =>
      [...this.tasks.values()].map((t) => ({
        taskId: t.taskId,
        command: t.command,
        outputPath: t.outputPath,
        done: t.done,
        exitCode: t.exitCode ?? null,
        kill: () => this.killTask(t.taskId),
      }));
    g.cwd = this.cwd;
    g.path = { join: path.join, resolve: (...p: string[]) => path.resolve(this.cwd, ...p), dirname: path.dirname, basename: path.basename, extname: path.extname, relative: (a: string, b: string) => path.relative(a, b) };
    // Plain web utilities. No process, require, Bun, fetch.
    Object.assign(g, {
      atob,
      btoa,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      structuredClone,
      queueMicrotask,
      AbortController,
      AbortSignal,
    });
  }

  // ---------- tools ----------

  private toolsProxy() {
    const mcp = this.mcp;
    const builtinMsg = (name: string) => ({
      error: `${name} is a Claude Code built-in tool; it is not reachable from codemode. Use $ for shell, file() to read, edit()/write() to change files.`,
    });
    const target = {
      list: async () => (mcp ? (await mcp.allTools()).map((t) => t.name) : []),
    };
    return new Proxy(target as any, {
      get: (t, name) => {
        if (typeof name !== "string") return undefined;
        if (name in t) return t[name];
        if (name === "then") return undefined; // not a thenable
        if (name.startsWith("mcp__")) {
          return async (input: unknown = {}) => {
            if (!mcp) throw new Error(`no MCP servers are configured (looked for .mcp.json and ~/.claude.json)`);
            const denied = firstMatch(this.rules.tools, name);
            if (denied) throw new Error(`denied: ${denied}`);
            return mcp.call(name, input);
          };
        }
        return async () => builtinMsg(name);
      },
    });
  }

  private async searchTools(q: string, max = 5) {
    if (!q || !String(q).trim()) return { error: "searchTools needs a non-empty query" };
    if (!this.mcp) return [];
    return this.mcp.search(String(q), max);
  }

  private async describeTool(name: string) {
    if (!this.mcp) return { error: `no MCP servers are configured` };
    return this.mcp.describe(name);
  }
}

function now() {
  return new Date().toISOString();
}

function raceTimeout(p: Promise<unknown>, ms: number) {
  if (!isFinite(ms)) return p;
  let t: any;
  return Promise.race([p, new Promise((r) => (t = setTimeout(r, ms)))]).finally(() => clearTimeout(t));
}
