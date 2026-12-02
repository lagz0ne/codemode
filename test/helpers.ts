import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runtime, type RuntimeOptions } from "../src/runtime.ts";
import type { Event } from "../src/events.ts";

export function tmpdir(prefix = "cm-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeRuntime(opts: Partial<RuntimeOptions> = {}) {
  const cwd = opts.cwd ?? tmpdir();
  const rt = new Runtime({ cwd, outDir: path.join(cwd, ".out"), ...opts });
  return { rt, cwd };
}

export type EvalEvent = Extract<Event, { kind: "repl-eval" }>;

/** Run one script to the end and return its repl-eval event. */
export async function run(rt: Runtime, code: string): Promise<EvalEvent> {
  const id = rt.submit(code);
  await rt.waitSettled(id);
  const evs = rt.drain();
  const e = evs.find((x) => x.kind === "repl-eval" && x.eval === id) as EvalEvent | undefined;
  if (!e) throw new Error(`no eval event for #${id}: ${JSON.stringify(evs)}`);
  return e;
}
