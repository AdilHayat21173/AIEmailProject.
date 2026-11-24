// Upstream Gmail MCP server + Code Mode wrapper.
import { DynamicWorkerExecutor } from "@cloudflare/codemode";
import { codeMcpServer } from "@cloudflare/codemode/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as G from "./lib.js";

const ok = (data) => ({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

function createGmailServer(env, pending) {
  const s = new McpServer({ name: "gmail", version: "1.0.0" });

  s.registerTool("search_emails", {
    description: "Search Gmail using Gmail query syntax (e.g. 'from:john', 'subject:invoice', 'is:unread'). Newest first.",
    inputSchema: { query: z.string().describe("Gmail search query"), maxResults: z.number().int().min(1).max(10).optional() },
  }, async ({ query, maxResults }) => ok({ emails: await G.searchEmails(env, query, maxResults ?? 5) }));

  s.registerTool("read_email", {
    description: "Read one email (headers and plain-text body) by message id from search_emails.",
    inputSchema: { id: z.string() },
  }, async ({ id }) => ok(await G.readEmail(env, id)));

  s.registerTool("get_cv_profile", {
    description: "Read the structured profile extracted from the user's CV.",
    inputSchema: {},
  }, async () => ok({ profile: JSON.parse((await env.TOKENS.get("cv:profile")) || "null") }));

  s.registerTool("list_applications", {
    description: "List job applications already sent through this app (to, company, role, date).",
    inputSchema: {},
  }, async () => {
    const l = await env.TOKENS.list({ prefix: "log:" });
    return ok({ applications: (await Promise.all(l.keys.map((k) => env.TOKENS.get(k.name)))).map((v) => JSON.parse(v)) });
  });

  // Approval lives HERE, not in the model: this tool never sends.
  // It only queues a draft; the UI sends it after the user reviews and clicks Send.
  s.registerTool("send_email", {
    description: "Prepare an email. This does NOT send it: the user must review and confirm in the UI.",
    inputSchema: {
      to: z.string().regex(EMAIL), subject: z.string().max(200).refine((v) => !/[\r\n]/.test(v)),
      body: z.string().max(10000),
    },
  }, async ({ to, subject, body }) => {
    pending.push({ to, subject, body });
    return ok({ status: "pending_user_confirmation", sent: false, to, subject });
  });

  return s;
}

// Wraps the Gmail tools into a single `code` tool.
export const createCodeServer = (env, pending = []) =>
  codeMcpServer({
    server: createGmailServer(env, pending),
    executor: new DynamicWorkerExecutor({ loader: env.LOADER }),
  });
