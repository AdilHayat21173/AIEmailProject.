// Crypto helpers, Google OAuth, and Gmail REST calls.
const enc = new TextEncoder();
const dec = new TextDecoder();

export const bytesToB64 = (b) => {
  b = new Uint8Array(b); let s = "";
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
};
export const b64u = (bytes) => bytesToB64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
export async function applicationKey(to, role) {
  const identity = `${to.trim().toLowerCase()}\n${role.trim().replace(/\s+/g, " ").toLowerCase()}`;
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(identity));
  return `application:${b64u(hash)}`;
}
export const unb64u = (s) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toB64 = (str) => bytesToB64(enc.encode(str));

const hmacKey = (secret) =>
  crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

// Signed, expiring tokens (session cookies and email drafts)
export async function seal(secret, obj, ttlSec) {
  const p = b64u(enc.encode(JSON.stringify({ ...obj, exp: Date.now() + ttlSec * 1000 })));
  return `${p}.${b64u(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(p)))}`;
}
export async function unseal(secret, token) {
  try {
    const [p, s] = String(token).split(".");
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(secret), unb64u(s), enc.encode(p)))) return null;
    const o = JSON.parse(dec.decode(unb64u(p)));
    return o.exp > Date.now() ? o : null;
  } catch { return null; }
}

// ---- Google OAuth 2.0 ----
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const SCOPES = `openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send ${SHEETS_SCOPE}`;

export function authUrl(env, origin, state) {
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${origin}/auth/callback`, response_type: "code",
    scope: SCOPES, access_type: "offline", prompt: "consent", state,
  });
  return u.href;
}

async function tokenRequest(params) {
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", body: new URLSearchParams(params) });
  if (!r.ok) throw new Error(`Google token error ${r.status}`);
  return r.json();
}

export const exchangeCode = (env, origin, code) =>
  tokenRequest({
    code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
    redirect_uri: `${origin}/auth/callback`, grant_type: "authorization_code",
  });

export const idTokenClaims = (idToken) => JSON.parse(dec.decode(unb64u(idToken.split(".")[1])));

let cache = { token: null, exp: 0 };
export const clearTokenCache = () => { cache = { token: null, exp: 0 }; };
async function accessToken(env) {
  if (cache.exp > Date.now() + 30_000) return cache.token;
  const refresh = await env.TOKENS.get("refresh_token");
  if (!refresh) throw new Error("Gmail is not connected. Open /auth/login first.");
  const t = await tokenRequest({
    refresh_token: refresh, client_id: env.GOOGLE_CLIENT_ID,
    client_secret: env.GOOGLE_CLIENT_SECRET, grant_type: "refresh_token",
  });
  cache = { token: t.access_token, exp: Date.now() + t.expires_in * 1000 };
  return cache.token;
}

export async function checkSheetsReady(env) {
  if (!env.GOOGLE_SHEETS_ID) throw new Error("Google Sheets tracking is not configured.");
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SHEETS_ID)}?fields=spreadsheetId,sheets.properties.title`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${await accessToken(env)}` } });
  if (!r.ok) throw new Error(`Google Sheets setup error ${r.status}`);
  const data = await r.json();
  const range = env.GOOGLE_SHEETS_RANGE || "Applications!A:E";
  const tab = range.split("!")[0].replace(/^'|'$/g, "").replace(/''/g, "'");
  if (!data.sheets?.some((sheet) => sheet.properties?.title === tab)) throw new Error(`Sheet tab "${tab}" was not found.`);
}

export async function appendApplication(env, { role, company, to, sentAt, subject }) {
  if (!env.GOOGLE_SHEETS_ID) throw new Error("Google Sheets tracking is not configured.");
  const range = encodeURIComponent(env.GOOGLE_SHEETS_RANGE || "Applications!A:E");
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(env.GOOGLE_SHEETS_ID)}/values/${range}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;
  const r = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${await accessToken(env)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ values: [[role, company || "", to, sentAt, subject]] }),
  });
  if (!r.ok) throw new Error(`Google Sheets tracking error ${r.status}`);
}

// ---- Gmail ----
async function gmail(env, path, init = {}) {
  const r = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${await accessToken(env)}`, "Content-Type": "application/json" },
  });
  if (!r.ok) throw new Error(`Gmail API error ${r.status}`);
  return r.json();
}
const header = (msg, name) => msg.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value ?? "";

export async function searchEmails(env, query, max) {
  const list = await gmail(env, `messages?${new URLSearchParams({ q: query, maxResults: String(max) })}`);
  return Promise.all((list.messages ?? []).map(async ({ id }) => {
    const m = await gmail(env, `messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`);
    return { id, from: header(m, "from"), subject: header(m, "subject"), date: header(m, "date"), snippet: m.snippet };
  }));
}

function findText(part) {
  if (part.mimeType === "text/plain" && part.body?.data) return dec.decode(unb64u(part.body.data));
  for (const p of part.parts ?? []) { const t = findText(p); if (t) return t; }
  return "";
}

export async function readEmail(env, id) {
  const m = await gmail(env, `messages/${encodeURIComponent(id)}?format=full`);
  return {
    id, from: header(m, "from"), to: header(m, "to"), subject: header(m, "subject"), date: header(m, "date"),
    body: (findText(m.payload) || m.snippet || "").slice(0, 4000),
  };
}

export function sendEmail(env, { to, subject, body, attachment }) {
  if (/[\r\n]/.test(to + subject)) throw new Error("Invalid header characters");
  const wrap = (b64) => b64.replace(/.{76}/g, "$&\r\n");
  const head = [`To: ${to}`, `Subject: =?UTF-8?B?${toB64(subject)}?=`, "MIME-Version: 1.0"];
  const text = ["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", wrap(toB64(body))];
  let lines = [...head, ...text];
  if (attachment) {
    const bd = "b_" + crypto.randomUUID();
    const name = attachment.filename.replace(/[^\w. -]/g, "_");
    lines = [...head, `Content-Type: multipart/mixed; boundary="${bd}"`, "", `--${bd}`, ...text, `--${bd}`,
      `Content-Type: application/pdf; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`,
      "Content-Transfer-Encoding: base64", "", wrap(attachment.base64), `--${bd}--`, ""];
  }
  return gmail(env, "messages/send", { method: "POST", body: JSON.stringify({ raw: b64u(enc.encode(lines.join("\r\n"))) }) });
}
