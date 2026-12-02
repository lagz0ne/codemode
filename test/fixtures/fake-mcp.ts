// A tiny stdio MCP server for tests.
const long = "List mail in the inbox. " + "Details. ".repeat(80);
const tools = [
  {
    name: "list_mail",
    description: long,
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Folder name" },
        limit: { type: "integer" },
        flags: { type: "array", items: { enum: ["unread", "starred"] } },
      },
      required: ["folder"],
    },
  },
  { name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } },
];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d: string) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id == null) continue;
    let result: any;
    if (m.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
    else if (m.method === "tools/list") result = { tools };
    else if (m.method === "tools/call") {
      if (m.params.name === "fail") result = { isError: true, content: [{ type: "text", text: '{"code":"NOPE"}' }] };
      else result = { content: [{ type: "text", text: JSON.stringify({ folder: m.params.arguments.folder, count: 2 }) }] };
    } else result = {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }) + "\n");
  }
});
