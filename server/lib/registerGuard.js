const buckets = new Map();

// Simple in-memory limiter: max attempts per IP per window.
export function limit(name, max, windowMs) {
  return (req, res, next) => {
    const key = name + ":" + (req.ip || "unknown");
    const now = Date.now();
    const hits = (buckets.get(key) || []).filter(t => now - t < windowMs);
    if (hits.length >= max) {
      return res.status(429).json({ error: "Too many attempts. Please try again later." });
    }
    hits.push(now);
    buckets.set(key, hits);
    next();
  };
}

setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [k, hits] of buckets) {
    if (!hits.length || hits[hits.length - 1] < cutoff) buckets.delete(k);
  }
}, 10 * 60 * 1000).unref();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const LINK_RE = /(https?:|www\.|[a-z0-9-]+\.(com|net|org|ru|xyz|top|tk|info|biz)\b)/i;

function clean(v, max) {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001F\u007F]/g, "").trim();
  if (!s || s.length > max) return null;
  return s;
}

async function verifyTurnstile(token, ip) {
  const secret = process.env.TURNSTILE_SECRET;
  if (!secret) {
    console.error("registerGuard: TURNSTILE_SECRET is not set, blocking registration");
    return false;
  }
  if (!token) return false;
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
    const d = await r.json();
    return d.success === true;
  } catch (e) {
    console.error("registerGuard: Turnstile check failed:", e.message);
    return false;
  }
}

async function registerCheck(req, res, next) {
  console.log("register attempt from ip:", req.ip);
  const b = req.body || {};
  const bad = (msg) => res.status(400).json({ error: msg });

  const email = clean(b.email, 254);
  if (!email || !EMAIL_RE.test(email)) return bad("Enter a valid email address.");
  if (typeof b.password !== "string" || b.password.length < 8 || b.password.length > 128) {
    return bad("Password must be 8 to 128 characters.");
  }
  const familyName = clean(b.familyName, 60);
  const parentName = clean(b.parentName, 60);
  if (!familyName || !parentName) return bad("Family and parent names are required (60 characters max).");
  if (LINK_RE.test(familyName) || LINK_RE.test(parentName)) return bad("Names can't contain links.");

  let familyEmail;
  if (b.familyEmail) {
    familyEmail = clean(b.familyEmail, 254);
    if (!familyEmail || !EMAIL_RE.test(familyEmail)) return bad("Enter a valid family email, or leave it blank.");
  }

  let members = b.members;
  if (members !== undefined) {
    if (!Array.isArray(members) || members.length > 12) return bad("Up to 12 family members can be added at signup.");
    for (const m of members) {
      if (!m || typeof m !== "object") return bad("Invalid member.");
      const n = clean(m.name, 40);
      if (!n || LINK_RE.test(n)) return bad("Member names must be 40 characters or fewer and can't contain links.");
      m.name = n;
      if (m.email) {
        const e = clean(m.email, 254);
        if (!e || !EMAIL_RE.test(e)) return bad("A member email isn't valid.");
        m.email = e;
      }
    }
  }

  const ok = await verifyTurnstile(b.cfToken, req.ip);
  if (!ok) return bad("Verification failed. Reload the page and try again.");

  req.body = { ...b, email, familyName, parentName, familyEmail, members };
  next();
}

export const registerGuard = [limit("register", 8, 60 * 60 * 1000), registerCheck];
