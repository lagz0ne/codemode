import { expect, test } from "bun:test";
import path from "node:path";
import { McpHub, schemaToTs } from "../src/mcp.ts";
import { makeRuntime, run } from "./helpers.ts";

const fake = path.join(import.meta.dir, "fixtures", "fake-mcp.ts");

function rtWithMcp() {
  const { cwd } = makeRuntime();
  const mcp = new McpHub(cwd, { mail: { command: process.execPath, args: [fake] } });
  return makeRuntime({ cwd, mcp });
}

test("14: searchTools returns TS-typed inputs; describeTool returns the whole text", async () => {
  const { rt } = rtWithMcp();
  const s = await run(rt, `const found = await searchTools("mail"); found[0]`);
  expect(s.result).toContain("mcp__mail__list_mail");
  expect(s.result).toContain("folder: string");
  expect(s.result).toContain("limit?: number");
  expect(s.result).toContain("describeTool(");
  const d = await run(rt, `(await describeTool("mcp__mail__list_mail")).description.length`);
  expect(Number(d.result)).toBeGreaterThan(600);
  // #7: the raw JSON Schema comes with it, as in the built-in REPL.
  const sch = await run(rt, `const d7 = await describeTool("mcp__mail__list_mail"); ({type: d7.inputSchema.type, props: Object.keys(d7.inputSchema.properties)})`);
  expect(sch.error).toBeUndefined();
  expect(sch.result).toContain('type: "object"');
  expect(sch.result).toContain('"folder"');
  rt.shutdown();
});

test("MCP tools are callable; they throw on error with detail", async () => {
  const { rt } = rtWithMcp();
  const ok = await run(rt, `(await tools.mcp__mail__list_mail({folder: "inbox"})).count`);
  expect(ok.result).toBe("2");
  const bad = await run(rt, `let r; try { await tools.mcp__mail__fail({}) } catch (e) { r = {m: e.message, code: e.detail.code} } r`);
  expect(bad.result).toContain(`code: "NOPE"`);
  const builtin = await run(rt, `(await tools.Agent({prompt: "x"})).error`);
  expect(builtin.result).toContain("not reachable");
  const empty = await run(rt, `(await searchTools("")).error`);
  expect(empty.result).toContain("non-empty");
  rt.shutdown();
});

test("schemaToTs renders unions, arrays and JSDoc", () => {
  const ts = schemaToTs({ type: "object", properties: { a: { type: ["string", "null"], description: "the a" }, b: { type: "array", items: { anyOf: [{ type: "number" }, { const: "x" }] } } }, required: ["a"] });
  expect(ts).toContain("/** the a */");
  expect(ts).toContain("a: string | null;");
  expect(ts).toContain('b?: (number | "x")[];');
});
