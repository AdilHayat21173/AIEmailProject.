import { createLegacyMcpHandler } from "agents/mcp";
import { extractText, getDocumentProxy } from "unpdf";
import { createCodeServer } from "./mcp.js";
import { runChat } from "./agent.js";
import { buildProfile } from "./llm.js";
import * as G from "./lib.js";

const json = (data, status = 200) => Response.json(data, { status });
const cookie = (req, name) => req.headers.get("Cookie")?.match(new RegExp(`(?:^|; )${name}=([^;]+)`))?.[1];
const setCookie = (name, v, age) => `${name}=${v}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;
const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/mcp") { // Code Mode MCP endpoint
      if (request.headers.get("Authorization") !== `Bearer ${env.MCP_API_KEY}`) return new Response("Unauthorized", { status: 401 });
      return createLegacyMcpHandler(await createCodeServer(env), { route: "/mcp" })(request, env, ctx);
    }

    if (path === "/auth/login") {
      const state = crypto.randomUUID();
      return new Response(null, { status: 302, headers: { Location: G.authUrl(env, url.origin, state), "Set-Cookie": setCookie("oauth_state", state, 600) } });
    }
    if (path === "/auth/callback") {
      if (!url.searchParams.get("code") || url.searchParams.get("state") !== cookie(request, "oauth_state")) return new Response("Invalid OAuth state", { status: 400 });
      const tokens = await G.exchangeCode(env, url.origin, url.searchParams.get("code"));
      const claims = G.idTokenClaims(tokens.id_token);
      if (!claims.email_verified || claims.email.toLowerCase() !== env.OWNER_EMAIL.toLowerCase()) return new Response("This account is not allowed", { status: 403 });
      if (!tokens.scope?.split(" ").includes("https://www.googleapis.com/auth/spreadsheets")) return new Response("Google Sheets access was not granted. Connect again and approve the Sheets permission.", { status: 403 });
      if (!tokens.refresh_token) return new Response("No refresh token. Revoke app access in your Google account and retry.", { status: 400 });
      await Promise.all([
        env.TOKENS.put("refresh_token", tokens.refresh_token),
        env.TOKENS.put("sheets:connected", "1"),
      ]);
      G.clearTokenCache();
      const s = await G.seal(env.SESSION_SECRET, { email: claims.email }, 86400);
      return new Response(null, { status: 302, headers: { Location: "/", "Set-Cookie": setCookie("session", s, 86400) } });
    }

    if (path.startsWith("/api/")) {
      const sess = await G.unseal(env.SESSION_SECRET, cookie(request, "session"));
      if (path === "/api/session") return json({
        signedIn: !!sess,
        cv: sess ? await env.TOKENS.get("cv:name") : null,
        sheetsConfigured: !!env.GOOGLE_SHEETS_ID,
        sheetsConnected: !!sess && !!env.GOOGLE_SHEETS_ID && !!await env.TOKENS.get("sheets:connected"),
      });
      if (!sess || request.method !== "POST") return json({ error: "Sign in at /auth/login" }, 401);
      try {
        if (path === "/api/cv") { // raw PDF body
          const buf = await request.arrayBuffer();
          if (buf.byteLength > 5_000_000 || new TextDecoder().decode(buf.slice(0, 4)) !== "%PDF") return json({ error: "Upload a PDF under 5 MB." }, 400);
          const { text } = await extractText(await getDocumentProxy(new Uint8Array(buf.slice(0))), { mergePages: true });
          if (text.trim().length < 100) return json({ error: "No readable text in this PDF (scanned CVs are not supported)." }, 400);
          const name = str(request.headers.get("x-filename"), 80).replace(/[^\w. -]/g, "_") || "CV.pdf";
          const profile = await buildProfile(env, text);
          await Promise.all([env.TOKENS.put("cv:pdf", G.bytesToB64(buf)), env.TOKENS.put("cv:name", name),
            env.TOKENS.put("cv:profile", JSON.stringify(profile))]);
          return json({ cv: name, profile });
        }
        const body = await request.json().catch(() => ({}));
        if (path === "/api/chat") {
          const messages = (body.messages ?? []).slice(-10)
            .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
          if (messages.some((m) => m.role === "user" && m.content.length > 30000)) {
            return json({ error: "Please keep the complete job description under 30,000 characters." }, 413);
          }
          const history = messages.map((m) => ({
            role: m.role,
            content: m.role === "user" && m.content.length > 400 ? m.content : m.content.slice(0, 12000),
          }));
          const d = body.draft;
          const draft = d && { to: str(d.to, 200), subject: str(d.subject, 200), body: str(d.body, 10000), attachCv: !!d.attachCv, warnings: [], token: str(d.token, 2000) };
          return json(await runChat(env, { history, draft, image: typeof body.image === "string" ? body.image : null }));
        }
        if (path === "/api/send") { // the ONLY place an email is sent
          const t = await G.unseal(env.SESSION_SECRET, body.token);
          if (!t) return json({ error: "Draft expired. Generate it again." }, 400);
          const to = str(body.to, 200).trim(), subject = str(body.subject, 200).trim(), text = str(body.body, 10000);
          if (!G.EMAIL.test(to) || !subject || !text) return json({ error: "Check the recipient, subject and message." }, 400);
          if (await env.TOKENS.get(`sent:${t.id}`)) return json({ error: "This draft was already sent." }, 409);
          const role = str(t.role, 200).trim() || subject;
          const company = str(t.company, 200).trim();
          const applicationKey = await G.applicationKey(to, role);
          if (await env.TOKENS.get(applicationKey)) return json({ error: `An application for "${role}" to ${to} is already recorded. Check your Google Sheets tracker before sending again.` }, 409);
          if (!env.GOOGLE_SHEETS_ID) return json({ error: "Set up Google Sheets tracking before sending." }, 409);
          if (!await env.TOKENS.get("sheets:connected")) return json({ error: "Connect Google Sheets before sending so the application can be tracked." }, 409);
          try { await G.checkSheetsReady(env); }
          catch (e) { return json({ error: `Google Sheets is not ready; email was not sent. ${e.message}` }, 503); }
          const sentAt = new Date().toISOString();
          const application = { role, company, to, subject, sentAt, sheetsSynced: false };
          let attachment;
          if (t.attachCv) {
            const base64 = await env.TOKENS.get("cv:pdf");
            if (!base64) return json({ error: "Upload your CV first." }, 400);
            attachment = { filename: (await env.TOKENS.get("cv:name")) || "CV.pdf", base64 };
          }
          await env.TOKENS.put(applicationKey, JSON.stringify({ ...application, status: "sending" }));
          await env.TOKENS.put(`sent:${t.id}`, "1", { expirationTtl: 86400 }); // one-time use
          try { await G.sendEmail(env, { to, subject, body: text, attachment }); }
          catch (e) {
            await Promise.all([env.TOKENS.delete(`sent:${t.id}`), env.TOKENS.delete(applicationKey)]);
            throw e;
          }
          await env.TOKENS.put(applicationKey, JSON.stringify(application));
          const logKey = `application-log:${Date.now()}:${crypto.randomUUID()}`;
          await env.TOKENS.put(logKey, JSON.stringify(application));
          let trackingError = null;
          try {
            await G.appendApplication(env, application);
            application.sheetsSynced = true;
            await Promise.all([
              env.TOKENS.put(applicationKey, JSON.stringify(application)),
              env.TOKENS.put(logKey, JSON.stringify(application)),
            ]);
          } catch (e) {
            trackingError = e.message;
          }
          return json({ sent: true, to, sheetsSynced: application.sheetsSynced, trackingError });
        }
      } catch (e) { return json({ error: e.message }, 500); }
    }
    return new Response("Not found", { status: 404 });
  },
};
