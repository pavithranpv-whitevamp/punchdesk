// Punchdesk API: a Cloudflare Worker that handles logins and saves entries into a private GitHub repo.
// Settings it needs (added in the Cloudflare dashboard, not written here):
//   Secrets:   USERS, SESSION_SECRET, GITHUB_TOKEN
//   Variables: GITHUB_REPO (e.g. "yourname/punchly-data"), ALLOWED_ORIGIN (your site address)

const TYPES = ["Design work", "Video work", "Other work"];
const enc = new TextEncoder();

const b64 = s => btoa(unescape(encodeURIComponent(s)));
const unb64 = s => decodeURIComponent(escape(atob(s)));
const fail = (msg, status = 400) => { const e = new Error(msg); e.status = status; throw e; };

// ---------- Login tokens ----------
async function sign(data, secret) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}
async function makeToken(user, name, env) {
  const body = b64(JSON.stringify({ u: user, n: name, exp: Date.now() + 12 * 3600 * 1000 }));
  return body + "." + (await sign(body, env.SESSION_SECRET));
}
async function readToken(req, env) {
  const [body, sig] = (req.headers.get("Authorization") || "").replace("Bearer ", "").split(".");
  if (!body || !sig || sig !== (await sign(body, env.SESSION_SECRET))) return null;
  const p = JSON.parse(unb64(body));
  return p.exp > Date.now() ? p : null;
}

// ---------- GitHub storage ----------
function gh(env, path, method = "GET", body) {
  return fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/contents/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "User-Agent": "punchdesk",
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function readJson(env, path) {
  const r = await gh(env, path);
  if (r.status === 404) return null;
  if (!r.ok) fail("Storage error (" + r.status + "). Try again.", 502);
  const f = await r.json();
  return { data: JSON.parse(unb64(f.content)), sha: f.sha };
}
async function writeJson(env, path, data, sha, message) {
  const r = await gh(env, path, "PUT", { message, content: b64(JSON.stringify(data, null, 2)), sha });
  if (!r.ok) fail("Could not save (" + r.status + "). Try again.", 502);
}

// "Today" follows office time (default India, +5:30). Change TZ_OFFSET_MIN to use another zone.
const dayOf = (env, t = Date.now()) => new Date(t + Number(env.TZ_OFFSET_MIN || 330) * 60000).toISOString().slice(0, 10);

async function listMine(env, user, day) {
  const r = await gh(env, `entries/${day}`);
  if (r.status === 404) return [];
  if (!r.ok) fail("Storage error (" + r.status + "). Try again.", 502);
  const files = (await r.json()).filter(f => f.name.startsWith(user + "_"));
  const rows = await Promise.all(files.map(f => readJson(env, f.path)));
  return rows.filter(Boolean).map(x => x.data);
}

// ---------- Actions ----------
const actions = {
  async login(p, _me, env) {
    const users = JSON.parse(env.USERS || "{}");
    const u = String(p.username || "").trim().toLowerCase();
    const rec = users[u];
    if (!rec || rec.password !== p.password) fail("Wrong username or password.", 401);
    return { token: await makeToken(u, rec.name || u, env), name: rec.name || u };
  },

  async clients(_p, _me, env) {
    const f = await readJson(env, "clients.json");
    return f ? { priority: f.data.priority || [], others: f.data.others || [] } : { priority: [], others: [] };
  },

  async addClient(p, _me, env) {
    const name = String(p.name || "").trim().slice(0, 80);
    if (!name) fail("Type a client name.");
    const f = (await readJson(env, "clients.json")) || { data: { priority: [], others: [] } };
    const all = [...(f.data.priority || []), ...(f.data.others || [])].map(c => c.toLowerCase());
    if (!all.includes(name.toLowerCase())) {
      f.data.others = [...(f.data.others || []), name];
      await writeJson(env, "clients.json", f.data, f.sha, "Add client: " + name);
    }
    return { ok: true };
  },

  async today(_p, me, env) {
    return { entries: await listMine(env, me.u, dayOf(env)) };
  },

  async start(p, me, env) {
    if (!TYPES.includes(p.type)) fail("Choose a task type.");
    const client = String(p.client || "").trim().slice(0, 80);
    const work = String(p.work || "").trim().slice(0, 1000);
    if (!client || !work) fail("Client and work details are required.");
    const day = dayOf(env);
    if ((await listMine(env, me.u, day)).some(e => !e.end)) fail("Finish your running task first.");
    const ts = Date.now();
    const id = `${day}_${me.u}_${ts}`;
    const entry = { id, user: me.u, name: me.n, type: p.type, client, work, start: new Date(ts).toISOString(), end: null };
    await writeJson(env, `entries/${day}/${me.u}_${ts}.json`, entry, undefined, `Start: ${me.u}`);
    return { ok: true };
  },

  async finish(p, me, env) {
    const m = /^(\d{4}-\d{2}-\d{2})_([a-z0-9.-]+)_(\d+)$/.exec(String(p.id || ""));
    if (!m || m[2] !== me.u) fail("Task not found.", 404);
    const path = `entries/${m[1]}/${m[2]}_${m[3]}.json`;
    const f = await readJson(env, path);
    if (!f) fail("Task not found.", 404);
    if (!f.data.end) {
      f.data.end = new Date().toISOString();
      await writeJson(env, path, f.data, f.sha, `Finish: ${me.u}`);
    }
    return { ok: true };
  },
};

// ---------- Router ----------
export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    };
    const send = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { ...cors, "Content-Type": "application/json" } });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });

    try {
      const action = new URL(req.url).pathname.replace(/^\/api\//, "");
      const handler = actions[action];
      if (req.method !== "POST" || !handler) fail("Not found.", 404);
      const body = await req.json().catch(() => ({}));
      const me = action === "login" ? null : await readToken(req, env);
      if (action !== "login" && !me) fail("Please sign in again.", 401);
      return send(await handler(body, me, env));
    } catch (e) {
      return send({ error: e.message || "Something went wrong." }, e.status || 500);
    }
  },
};
