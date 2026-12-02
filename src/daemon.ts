// The daemon: owns one Runtime and serves it over a unix socket (HTTP).
import fs from "node:fs";
import { Runtime } from "./runtime.ts";
import { McpHub, loadMcpConfig } from "./mcp.ts";
import { loadRules } from "./rules.ts";
import type { SessionPaths } from "./session.ts";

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
}

export async function runDaemon(p: SessionPaths) {
  fs.mkdirSync(p.dir, { recursive: true });
  const stateLost = fs.existsSync(p.epoch)
    ? "REPL state was reset: the codemode daemon for this project restarted, so variables and functions from earlier scripts are gone. Define them again before use."
    : undefined;
  fs.writeFileSync(p.epoch, `${process.pid} ${new Date().toISOString()}\n`);

  const mcpConfig = loadMcpConfig(p.project);
  const rt = new Runtime({
    cwd: p.project,
    outDir: p.outDir,
    rules: loadRules(p.project),
    mcp: Object.keys(mcpConfig).length ? new McpHub(p.project, mcpConfig) : undefined,
    stateLost,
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
            const id = rt.submit(r.code, { description: r.description, timeoutMs: r.timeoutMs });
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
