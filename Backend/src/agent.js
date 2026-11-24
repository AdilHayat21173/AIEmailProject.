// Orchestrates: job post -> draft pipeline, and a Groq agent that uses the Code Mode `code` tool.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCodeServer } from "./mcp.js";
import * as L from "./llm.js";
import * as G from "./lib.js";

const SYSTEM = `You are a Gmail and job-application assistant. For Gmail and CV data use the "code" tool: write a JavaScript async arrow
function calling the codemode.* methods described there, e.g. async () => { const r = await codemode.search_emails({ query: "from:john", maxResults: 1 }); return r.emails; }
Return only small, relevant data. Chain calls in ONE code call. codemode.send_email only queues a draft the user reviews; never say an email was sent.
To change the current email draft (shorter, more formal, mention a project) call revise_draft. Be brief.`;

async function connect(env, pending) {
  const server = await createCodeServer(env, pending);
  const client = new Client({ name: "agent", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const codeTool = (await client.listTools()).tools.find((t) => t.name === "code");
  return { client, codeTool };
}

const seal = (env, extra) => G.seal(env.SESSION_SECRET, { id: crypto.randomUUID(), ...extra }, 1800);
const txt = (res) => res.content.map((c) => c.text ?? "").join("\n");

async function jobFlow(env, text, image, profile) {
  const jobDescription = image ? `${await L.transcribe(env, image)}\n${text}` : text;
  const job = await L.extractJob(env, jobDescription);
  const emails = (job.apply_emails ?? []).filter((e) => G.EMAIL.test(e));
  const to = emails[0] ?? "";
  const warnings = [];
  if (!to) warnings.push("No application email found in the post. Enter the recipient yourself.");
  if (emails.length > 1) warnings.push(`Other emails in the post: ${emails.slice(1).join(", ")}`);
  if (/@(gmail|yahoo|outlook|hotmail)\./i.test(to)) warnings.push("This is a free email provider. Check the address before sending.");
  if (to) { // duplicate check through Code Mode
    const { client } = await connect(env, []);
    const res = await client.callTool({ name: "code", arguments: {
      code: `async () => (await codemode.search_emails({ query: ${JSON.stringify("in:sent to:" + to)}, maxResults: 1 })).emails` } });
    try { if (JSON.parse(txt(res)).length) warnings.push("You already emailed this address before."); } catch {}
  }
  const mail = await L.writeEmail(env, { profile, job, jobDescription });
  return {
    reply: `Draft for ${job.role ?? "this role"}${job.company ? " at " + job.company : ""}. Edit anything, then send.`,
    draft: { to, subject: mail.subject, body: mail.body, attachCv: true, warnings,
      token: await seal(env, { attachCv: true, company: job.company, role: job.role }) },
  };
}

export async function runChat(env, { history, draft, image }) {
  const profile = JSON.parse((await env.TOKENS.get("cv:profile")) || "null");
  const last = history.at(-1)?.content ?? "";
  const jobDescription = history.slice(0, -1).reverse()
    .find((m) => m.role === "user" && m.content.length > 400)?.content;
  if (image || last.length > 400) {
    if (!profile) return { reply: "Upload your CV first (top right), then send the job post again." };
    return jobFlow(env, last, image, profile);
  }

  const pending = [];
  const { client, codeTool } = await connect(env, pending);
  const tools = [
    { type: "function", function: { name: "code", description: codeTool.description, parameters: codeTool.inputSchema } },
    { type: "function", function: { name: "revise_draft", description: "Rewrite the current email draft following the user's instruction.",
      parameters: { type: "object", properties: { instruction: { type: "string" } }, required: ["instruction"] } } },
  ];
  const messages = [{ role: "system", content: `${SYSTEM}\nCurrent draft exists: ${draft ? "yes" : "no"}.` }, ...history];
  let revised = null;

  for (let i = 0; i < 4; i++) {
    const msg = await L.chat(env, { model: env.GROQ_MODEL, messages, tools, tool_choice: "auto", temperature: 0.1 });
    messages.push(msg);
    if (!msg.tool_calls?.length) return { reply: msg.content };
    for (const call of msg.tool_calls) {
      let out;
      try {
        const args = JSON.parse(call.function.arguments);
        if (call.function.name === "revise_draft") {
          if (!draft || !profile) out = "No draft to revise.";
          else { const m = await L.writeEmail(env, { profile, draft, jobDescription, instruction: args.instruction }); revised = { ...draft, ...m }; out = "Draft updated."; }
        } else {
          const res = await client.callTool({ name: "code", arguments: { code: args.code } });
          out = (res.isError ? "Error: " : "") + txt(res);
        }
      } catch (e) { out = `Error: ${e.message}`; }
      messages.push({ role: "tool", tool_call_id: call.id, content: out.slice(0, 8000) });
    }
    if (revised) return { reply: "Updated. Review the draft.", draft: revised };
    if (pending.length) return { reply: "Draft ready. Review it, then send.",
      draft: { ...pending[0], attachCv: false, warnings: [], token: await seal(env, { attachCv: false }) } };
  }
  return { reply: "I could not finish that request. Try rephrasing it." };
}
