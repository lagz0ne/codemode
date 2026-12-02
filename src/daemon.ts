// The daemon: owns one Runtime and serves it over a unix socket (HTTP).
import fs from "node:fs";
import path from "node:path";
import { Runtime } from "./runtime.ts";
import { McpHub, loadMcpConfig } from "./mcp.ts";
import { loadRules } from "./rules.ts";
import type { SessionPaths } from "./session.ts";
import { FALLBACK, TOOLS, downloadsDisabled, ensureTools, pathWithBin, toolStatus } from "./toolchain.ts";

export const POLL_DEFAULT_MS = 100_000; // fits the Bash tool's 2-minute default timeout
export const POLL_MAX_MS = 270_000; // ends before a 5-minute prompt cache expires
const IDLE_MS = Number(process.env.CODEMODE_IDLE_MS || 6 * 3600_000);

export interface ReplRequest {
  code: string;
  description?: string;
  timeoutMs?: number;
  /** Wait for the script to settle (permission-asking modes). */
  sync?: boolean;
  /** Return only the receipt. */
  noWait?: boolean;
  /** The caller's working directory (absolute). Relative paths in the script resolve here. */
  cwd?: string;
}

function callerDir(cwd: unknown): string | undefined {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) return undefined;
  try {
    return fs.statSync(cwd).isDirectory() ? cwd : undefined;
  } catch {
    return undefined;
  }
}

export async function runDaemon(p: SessionPaths) {
  fs.mkdirSync(p.dir, { recursive: true });
  const stateLost = fs.existsSync(p.epoch)
    ? "REPL state was reset: the codemode daemon for this project restarted, so variables and functions from earlier scripts are gone. Define them again before use."
    : undefined;
  fs.writeFileSync(p.epoch, `${process.pid} ${new Date().toISOString()}\n`);

  // Pinned rg/fd/jq/ast-grep: appended to PATH for `$`; missing ones are fetched in
  // the background so the first script does not wait on a download.
  process.env.PATH = pathWithBin();
  const toolNote = new Map<string, string>();
  const missing = toolStatus().filter((t) => t.state === "missing");
  for (const t of missing) {
    toolNote.set(
      t.name,
      !t.supported
        ? `${t.name} is not installed and codemode has no pinned build for this platform.`
        : downloadsDisabled()
          ? `${t.name} is not installed, and downloads are off (CODEMODE_NO_DOWNLOAD=1). Run codemode tools install, or install it yourself.`
          : `${t.name} is not installed yet: codemode is fetching a pinned copy now. Try again in a few seconds.`,
    );
  }
  let installing: Promise<unknown> | null = null;
  if (missing.length && !downloadsDisabled()) {
    installing = ensureTools({ names: missing.filter((t) => t.supported).map((t) => t.name) }).then((rs) => {
      for (const r of rs) {
        if (r.ok) toolNote.delete(r.name);
        else toolNote.set(r.name, `${r.name} is missing and the pinned download failed (${r.message}).`);
        console.error(`codemode tools: ${r.name}: ${r.message}`);
      }
      installing = null;
    });
  }
  // A command that names a tool still downloading waits for it (at most 30 s)
  // instead of failing with exit 127 on the first script.
  const pending = new RegExp(`(^|[^\\w.-])(${missing.map((t) => t.name).join("|") || "(?!)"})([^\\w.-]|$)`);
  const shellReady = (cmd: string) => (installing && pending.test(cmd) ? Promise.race([installing, Bun.sleep(30_000)]).then(() => {}) : undefined);
  const missingHint = (cmd: string) => {
    if (!TOOLS.some((t) => t.name === cmd)) return null;
    const why = toolNote.get(cmd) ?? `${cmd} was not found on PATH.`;
    return `${why} Fallback: ${FALLBACK[cmd]}.`;
  };

  const mcpConfig = loadMcpConfig(p.project);
  const rt = new Runtime({
    cwd: p.project,
    outDir: p.outDir,
    rules: loadRules(p.project),
    mcp: Object.keys(mcpConfig).length ? new McpHub(p.project, mcpConfig) : undefined,
    stateLost,
    missingHint,
    shellReady,
  });

  let lastRequest = Date.now();
  try {
    fs.rmSync(p.socket, { force: true });
  } catch {}

  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

  const server = Bun.serve(<any>{
    unix: p.socket,
    idleTimeout: 0,
    async fetch(req) {
      lastRequest = Date.now();
      const url = new URL(req.url);
      const body: any = req.method === "POST" ? await req.json().catch(() => ({})) : {};
      try {
        switch (url.pathname) {
          case "/repl": {
            const r = body as ReplRequest;
            if (typeof r.code !== "string" || !r.code.trim()) return json({ error: "no code" }, 400);
            const id = rt.submit(r.code, { description: r.description, timeoutMs: r.timeoutMs, cwd: callerDir(r.cwd) });
            const receipt = `(dispatched #${id})`;
            if (r.noWait) return json({ id, text: `${receipt} Sending it again would run it twice. Run codemode poll for its result.` });
            if (r.sync) await rt.waitSettled(id);
            else await rt.waitAttached(id, rt.detachMs + 2_000);
            // A short batch window so near-simultaneous events arrive together.
            await Bun.sleep(30);
            const state = rt.scriptState(id);
            const hint = state && state !== "settled" ? `\n(#${id} is still ${state}. Its result arrives through codemode poll. Do not send it again: it would run twice.)` : "";
            return json({ id, text: `${receipt}\n${rt.deliver()}${hint}` });
          }
          case "/poll": {
            const max = Math.max(0, Math.min(Number(body.maxMs ?? POLL_DEFAULT_MS), POLL_MAX_MS));
            const got = rt.hasEvents() || (await rt.waitEvents(max));
            if (got) return json({ text: rt.deliver() });
            const status = rt.statusLine();
            return json({
              text: `(no pending events)${status ? `\nstill running: ${status}` : ""}\nThis means only that this call delivered nothing; run codemode poll again to keep waiting.`,
            });
          }
          case "/status":
            return json({ pid: process.pid, project: p.project, running: rt.running().map(({ abort, ...x }) => x), tasks: [...rt.tasks.values()].map(({ kill, ...t }) => t), pendingEvents: rt.hasEvents() });
          case "/abort":
            return json({ ok: rt.abort(Number(body.id)) });
          case "/kill":
            return json({ ok: rt.killTask(String(body.taskId)) });
          case "/shutdown":
            setTimeout(() => stop(), 10);
            return json({ ok: true });
          default:
            return json({ error: "not found" }, 404);
        }
      } catch (e: any) {
        return json({ error: e?.message ?? String(e) }, 500);
      }
    },
  });

  function stop() {
    rt.shutdown();
    server.stop(true);
    try {
      fs.rmSync(p.socket, { force: true });
    } catch {}
    process.exit(0);
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  setInterval(() => {
    if (Date.now() - lastRequest > IDLE_MS && rt.isIdle()) stop();
  }, 60_000).unref();
  console.error(`codemode daemon ${process.pid} serving ${p.project} on ${p.socket}`);
}
