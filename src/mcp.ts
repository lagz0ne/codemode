// A small MCP client hub: reads the same MCP server config Claude Code uses,
// connects to servers lazily, and exposes their tools as `mcp__<server>__<tool>`.
// Transports: stdio and Streamable HTTP (JSON or SSE responses). No OAuth.
//
// Config sources (later wins on the same server name):
//   ~/.claude.json            mcpServers           (user scope)
//   ~/.claude.json            projects[cwd].mcpServers (local scope)
//   <cwd>/.mcp.json           mcpServers           (project scope)
//   <cwd>/.codemode/mcp.json  mcpServers           (codemode only)
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ServerConfig {
  type?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

export interface ToolInfo {
  name: string; // mcp__server__tool
  server: string;
  tool: string;
  description: string;
  inputSchema: any;
}

const CONNECT_TIMEOUT = 20_000;
const ABOUT_LIMIT = 400;

function expandEnv(v: string): string {
  return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k, d) => process.env[k] ?? d ?? "");
}

function expandDeep<T>(x: T): T {
  if (typeof x === "string") return expandEnv(x) as any;
  if (Array.isArray(x)) return x.map(expandDeep) as any;
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, expandDeep(v)])) as any;
  return x;
}

export function loadMcpConfig(cwd: string): Record<string, ServerConfig> {
  const out: Record<string, ServerConfig> = {};
  const read = (f: string) => {
    try {
      return JSON.parse(fs.readFileSync(f, "utf8"));
    } catch {
      return null;
    }
  };
  const home = read(path.join(os.homedir(), ".claude.json"));
  Object.assign(out, home?.mcpServers ?? {});
  Object.assign(out, home?.projects?.[cwd]?.mcpServers ?? {});
  Object.assign(out, read(path.join(cwd, ".mcp.json"))?.mcpServers ?? {});
  Object.assign(out, read(path.join(cwd, ".codemode", "mcp.json"))?.mcpServers ?? {});
  return expandDeep(out);
}

// ---------- JSON Schema -> TypeScript ----------

const ident = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));

function jsdoc(desc: string | undefined, pad: string) {
  if (!desc) return "";
  const lines = String(desc).trim().split("\n");
  if (lines.length === 1) return `${pad}/** ${lines[0].replace(/\*\//g, "*\\/")} */\n`;
  return `${pad}/**\n${lines.map((l) => `${pad} * ${l.replace(/\*\//g, "*\\/")}`).join("\n")}\n${pad} */\n`;
}

export function schemaToTs(schema: any, pad = "", root: any = schema, depth = 0): string {
  if (!schema || typeof schema !== "object" || depth > 8) return "unknown";
  if (schema.$ref && typeof schema.$ref === "string") {
    const m = schema.$ref.match(/^#\/(\$defs|definitions)\/(.+)$/);
    const target = m ? root?.[m[1]]?.[m[2]] : undefined;
    return target ? schemaToTs(target, pad, root, depth + 1) : "unknown";
  }
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
  const alts = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alts)) return alts.map((a: any) => schemaToTs(a, pad, root, depth + 1)).join(" | ");
  if (Array.isArray(schema.allOf)) return schema.allOf.map((a: any) => schemaToTs(a, pad, root, depth + 1)).join(" & ");
  const t = schema.type;
  if (Array.isArray(t)) return t.map((x: string) => schemaToTs({ ...schema, type: x }, pad, root, depth + 1)).join(" | ");
  switch (t) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array": {
      const it = schemaToTs(schema.items, pad, root, depth + 1);
      return /[|&]/.test(it) ? `(${it})[]` : `${it}[]`;
    }
  }
  if (t === "object" || schema.properties) {
    const props = schema.properties ?? {};
    const req = new Set<string>(schema.required ?? []);
    const inner = pad + "  ";
    const lines = Object.entries(props).map(([k, v]: [string, any]) => {
      return `${jsdoc(v?.description, inner)}${inner}${ident(k)}${req.has(k) ? "" : "?"}: ${schemaToTs(v, inner, root, depth + 1)};`;
    });
    if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
      lines.push(`${inner}[key: string]: ${schemaToTs(schema.additionalProperties, inner, root, depth + 1)};`);
    }
    if (!lines.length) return schema.additionalProperties === false ? "{}" : "Record<string, unknown>";
    return `{\n${lines.join("\n")}\n${pad}}`;
  }
  return "unknown";
}

// ---------- transports ----------

interface Conn {
  request(method: string, params?: any): Promise<any>;
  notify(method: string, params?: any): void;
  close(): void;
}

function stdioConn(name: string, cfg: ServerConfig, cwd: string): Conn {
  const child: ChildProcess = spawn(cfg.command!, cfg.args ?? [], {
    cwd,
    env: { ...process.env, ...cfg.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let seq = 0;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: any) => void }>();
  let buf = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (d: string) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id != null && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.rej(Object.assign(new Error(msg.error.message ?? "MCP error"), { detail: msg.error }));
        else p.res(msg.result);
      } else if (msg.id != null && msg.method) {
        // Server-to-client request (e.g. roots/list, ping): answer minimally.
        const result = msg.method === "roots/list" ? { roots: [{ uri: `file://${cwd}`, name: path.basename(cwd) }] } : {};
        child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
      }
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (d: string) => (stderr = (stderr + d).slice(-4000)));
  const failAll = (why: string) => {
    for (const p of pending.values()) p.rej(new Error(`MCP server ${name}: ${why}${stderr ? `\n${stderr.trim()}` : ""}`));
    pending.clear();
  };
  child.on("exit", (code) => failAll(`exited with code ${code}`));
  child.on("error", (e) => failAll(e.message));
  return {
    request(method, params) {
      const id = ++seq;
      return new Promise((res, rej) => {
        pending.set(id, { res, rej });
        child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params) {
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    close() {
      child.kill();
    },
  };
}

function httpConn(name: string, cfg: ServerConfig): Conn {
  let seq = 0;
  let session: string | null = null;
  const post = async (body: any) => {
    const r = await fetch(cfg.url!, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
        ...cfg.headers,
      },
      body: JSON.stringify(body),
    });
    session = r.headers.get("mcp-session-id") ?? session;
    if (!r.ok && r.status !== 202) throw new Error(`MCP server ${name}: HTTP ${r.status} ${await r.text().catch(() => "")}`.trim());
    return r;
  };
  return {
    async request(method, params) {
      const id = ++seq;
      const r = await post({ jsonrpc: "2.0", id, method, params });
      const ct = r.headers.get("content-type") ?? "";
      let msg: any;
      if (ct.includes("text/event-stream")) {
        const text = await r.text();
        for (const block of text.split(/\n\n/)) {
          const data = block
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim())
            .join("\n");
          if (!data) continue;
          try {
            const m = JSON.parse(data);
            if (m.id === id) msg = m;
          } catch {}
        }
      } else msg = await r.json();
      if (!msg) throw new Error(`MCP server ${name}: no response to ${method}`);
      if (msg.error) throw Object.assign(new Error(msg.error.message ?? "MCP error"), { detail: msg.error });
      return msg.result;
    },
    notify(method, params) {
      void post({ jsonrpc: "2.0", method, params }).catch(() => {});
    },
    close() {},
  };
}

// ---------- hub ----------

export class McpHub {
  private conns = new Map<string, Promise<{ conn: Conn; tools: ToolInfo[] }>>();
  private failures = new Map<string, string>();

  constructor(
    private cwd: string,
    private config: Record<string, ServerConfig> = loadMcpConfig(cwd),
  ) {}

  servers() {
    return Object.keys(this.config);
  }

  private connect(server: string) {
    let p = this.conns.get(server);
    if (p) return p;
    p = (async () => {
      const cfg = this.config[server];
      if (!cfg) throw new Error(`unknown MCP server ${server}`);
      const conn = cfg.url && cfg.type !== "stdio" ? httpConn(server, cfg) : stdioConn(server, cfg, this.cwd);
      const go = async () => {
        await conn.request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: { roots: {} },
          clientInfo: { name: "codemode", version: "0.1.0" },
        });
        conn.notify("notifications/initialized");
        const tools: ToolInfo[] = [];
        let cursor: string | undefined;
        do {
          const r = await conn.request("tools/list", cursor ? { cursor } : {});
          for (const t of r.tools ?? []) {
            tools.push({ name: `mcp__${server}__${t.name}`, server, tool: t.name, description: t.description ?? "", inputSchema: t.inputSchema ?? {} });
          }
          cursor = r.nextCursor;
        } while (cursor);
        return { conn, tools };
      };
      let t: any;
      try {
        return await Promise.race([
          go(),
          new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error(`MCP server ${server}: no answer in ${CONNECT_TIMEOUT} ms`)), CONNECT_TIMEOUT))),
        ]);
      } catch (e) {
        conn.close();
        throw e;
      } finally {
        clearTimeout(t);
      }
    })();
    p.catch((e) => {
      this.failures.set(server, e.message);
      this.conns.delete(server);
    });
    this.conns.set(server, p);
    return p;
  }

  async allTools(): Promise<ToolInfo[]> {
    const rs = await Promise.allSettled(this.servers().map((s) => this.connect(s)));
    return rs.flatMap((r) => (r.status === "fulfilled" ? r.value.tools : []));
  }

  private async find(name: string) {
    const m = name.match(/^mcp__(.+?)__(.+)$/);
    if (!m) return null;
    // Server names may contain "__"; try every split.
    for (const server of this.servers()) {
      if (!name.startsWith(`mcp__${server}__`)) continue;
      const { conn, tools } = await this.connect(server);
      const info = tools.find((t) => t.name === name);
      if (info) return { conn, info };
    }
    return null;
  }

  async search(query: string, max = 5) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const all = await this.allTools();
    const scored = all
      .map((t) => {
        const name = t.name.toLowerCase();
        const desc = t.description.toLowerCase();
        let score = 0;
        for (const w of words) {
          if (name.includes(w)) score += 3;
          if (desc.includes(w)) score += 1;
        }
        return { t, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, max);
    const out: any[] = scored.map(({ t }) => {
      const more = t.description.length - ABOUT_LIMIT;
      return {
        name: t.name,
        about:
          more > 0
            ? `${t.description.slice(0, ABOUT_LIMIT)}… The description has ${more} more characters. Read them with describeTool(${JSON.stringify(t.name)}) before a call.`
            : t.description,
        input: schemaToTs(t.inputSchema),
      };
    });
    const failed = [...this.failures.entries()].map(([s, e]) => `${s}: ${e}`);
    if (failed.length) (out as any).unreachable = failed;
    return out;
  }

  async describe(name: string) {
    try {
      const f = await this.find(name);
      if (!f) return { error: `no MCP tool named ${name}` };
      return { name, description: f.info.description, input: schemaToTs(f.info.inputSchema), inputSchema: f.info.inputSchema };
    } catch (e: any) {
      return { error: e.message };
    }
  }

  /** MCP tools throw on error: e.message is the tool's error text, e.detail the parsed body. */
  async call(name: string, input: unknown) {
    const f = await this.find(name);
    if (!f) throw new Error(`no MCP tool named ${name}; use searchTools() to find one`);
    const r = await f.conn.request("tools/call", { name: f.info.tool, arguments: input ?? {} });
    const texts = (r.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text);
    const text = texts.join("\n");
    if (r.isError) {
      let detail: unknown;
      try {
        detail = JSON.parse(text);
      } catch {}
      throw Object.assign(new Error(text || `${name} failed`), { detail });
    }
    if (r.structuredContent !== undefined) return r.structuredContent;
    const other = (r.content ?? []).filter((c: any) => c.type !== "text");
    if (texts.length === 1 && !other.length) {
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    if (!other.length) return text;
    return { text, content: other.map((c: any) => (c.type === "image" ? { type: "image", mimeType: c.mimeType, bytes: c.data?.length } : c)) };
  }

  close() {
    for (const p of this.conns.values()) p.then((c) => c.conn.close()).catch(() => {});
    this.conns.clear();
  }
}
