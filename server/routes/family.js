import express from "express";
import supabase from "../lib/supabase.js";

const router = express.Router();

// ── Auth middleware ───────────────────────────────────────────────────────────
async function requireAuth(req, res, next) {
  const token = req.headers.authorization?.replace("Bearer ", "");
  if (!token) return res.status(401).json({ error: "No token" });
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return res.status(401).json({ error: "Unauthorized" });
  req.user = user;
  req.familyId = user.id;
  next();
}

// ── Check subscription ────────────────────────────────────────────────────────
async function requireSubscription(req, res, next) {
  const { data: family } = await supabase
    .from("families").select("subscription_status, trial_ends_at, owner_email").eq("id", req.familyId).single();

  // Permanent free access for owner
  if (family?.owner_email === "cliffhilton@gmail.com") return next();

  const active = family?.subscription_status === "active";
  const trialing = family?.subscription_status === "trialing" &&
    new Date(family.trial_ends_at) > new Date();

  if (!active && !trialing) {
    return res.status(402).json({ error: "Subscription required", code: "SUBSCRIPTION_REQUIRED" });
  }
  next();
}

const auth = [requireAuth, requireSubscription];

// Supabase returns at most 1000 rows per query, so page through done_log.
async function fetchAllDoneLog(fid, like) {
  const rows = [], size = 1000;
  for (let from = 0; ; from += size) {
    let q = supabase.from("done_log").select("key, done").eq("family_id", fid).order("key").range(from, from + size - 1);
    if (like) q = q.ilike("key", like);
    const { data, error } = await q;
    if (error) return { data: null, error };
    rows.push(...data);
    if (data.length < size) break;
  }
  return { data: rows, error: null };
}

// ── GET all family data ───────────────────────────────────────────────────────
router.get("/", requireAuth, async (req, res) => {
  try {
    const fid = req.familyId;
    const [members, items, events, rewards, doneLog, redeemReqs, settings] = await Promise.all([
      supabase.from("members").select("*").eq("family_id", fid).order("sort_order"),
      supabase.from("items").select("*").eq("family_id", fid),
      supabase.from("events").select("*").eq("family_id", fid),
      supabase.from("rewards").select("*").eq("family_id", fid),
      fetchAllDoneLog(fid),
      supabase.from("redeem_requests").select("*").eq("family_id", fid).neq("status", "declined"),
      supabase.from("families").select("rate, period_start, period_days, spent_points, categories, event_categories, family_name").eq("id", fid).single(),
    ]);

    for (const r of [members, items, events, rewards, doneLog, redeemReqs, settings]) { if (r.error) throw r.error; }
    res.json({
      family_name: settings.data?.family_name || "",
      members: members.data || [],
      items: items.data || [],
      events: events.data || [],
      rewards: rewards.data || [],
      doneLog: (doneLog.data || []).reduce((acc, r) => { acc[r.key] = r.done; return acc; }, {}),
      redeemReqs: redeemReqs.data || [],
      rate: settings.data?.rate || 0.25,
      periodStart: settings.data?.period_start,
      periodDays: settings.data?.period_days || 14,
      spentPoints: settings.data?.spent_points || {},
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Members ───────────────────────────────────────────────────────────────────
router.post("/members", auth, async (req, res) => {
  const { data, error } = await supabase.from("members")
    .insert({ ...req.body, family_id: req.familyId }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.put("/members/:id", auth, async (req, res) => {
  const { data, error } = await supabase.from("members")
    .update(req.body).eq("id", req.params.id).eq("family_id", req.familyId).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete("/members/:id", auth, async (req, res) => {
  await supabase.from("members").delete().eq("id", req.params.id).eq("family_id", req.familyId);
  res.json({ success: true });
});

// ── Items (chores/groceries/todos) ────────────────────────────────────────────
router.post("/items", auth, async (req, res) => {
  const { data, error } = await supabase.from("items")
    .insert({ ...req.body, family_id: req.familyId }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.put("/items/:id", auth, async (req, res) => {
  const { data, error } = await supabase.from("items")
    .update(req.body).eq("id", req.params.id).eq("family_id", req.familyId).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete("/items/:id", auth, async (req, res) => {
  await supabase.from("items").delete().eq("id", req.params.id).eq("family_id", req.familyId);
  res.json({ success: true });
});

// ── Events ────────────────────────────────────────────────────────────────────
router.post("/events", auth, async (req, res) => {
  const { data, error } = await supabase.from("events")
    .insert({ ...req.body, family_id: req.familyId }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.put("/events/:id", auth, async (req, res) => {
  const { data, error } = await supabase.from("events")
    .update(req.body).eq("id", req.params.id).eq("family_id", req.familyId).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete("/events/:id", auth, async (req, res) => {
  await supabase.from("events").delete().eq("id", req.params.id).eq("family_id", req.familyId);
  res.json({ success: true });
});

// ── Done log (checkmarks) ─────────────────────────────────────────────────────
router.post("/done", auth, async (req, res) => {
  const { key, done } = req.body;
  const { data, error } = await supabase.from("done_log")
    .upsert({ family_id: req.familyId, key, done }, { onConflict: "family_id,key" })
    .select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// ── Rewards ───────────────────────────────────────────────────────────────────
router.post("/rewards", auth, async (req, res) => {
  const { data, error } = await supabase.from("rewards")
    .insert({ ...req.body, family_id: req.familyId }).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.put("/rewards/:id", auth, async (req, res) => {
  const { data, error } = await supabase.from("rewards")
    .update(req.body).eq("id", req.params.id).eq("family_id", req.familyId).select().single();
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

router.delete("/rewards/:id", auth, async (req, res) => {
  await supabase.from("rewards").delete().eq("id", req.params.id).eq("family_id", req.familyId);
  res.json({ success: true });
});

// ── Redeem requests ───────────────────────────────────────────────────────────
router.post("/redeem", auth, async (req, res) => {
  try {
    const { reward_id, member_id } = req.body;
    const fid = req.familyId;

    const { data: reward } = await supabase.from("rewards").select("*").eq("id", reward_id).eq("family_id", fid).single();
    if (!reward) return res.status(404).json({ error: "Reward not found" });
    const { data: member } = await supabase.from("members").select("id").eq("id", member_id).eq("family_id", fid).single();
    if (!member) return res.status(404).json({ error: "Member not found" });
    const points = reward.points || 0;

    const [famQ, itemsQ, reqsQ, doneQ] = await Promise.all([
      supabase.from("families").select("period_start, spent_points").eq("id", fid).single(),
      supabase.from("items").select("id, points").eq("family_id", fid),
      supabase.from("redeem_requests").select("reward_id, status, points, created_at")
        .eq("family_id", fid).eq("member_id", member_id).in("status", ["pending", "approved"]),
      fetchAllDoneLog(fid, `%__${member_id}__%`),
    ]);
    for (const q of [famQ, itemsQ, reqsQ, doneQ]) { if (q.error) return res.status(500).json({ error: "Could not verify points, try again." }); }

    const start = String(famQ.data?.period_start || "0000-00-00").slice(0, 10);
    const spent = (famQ.data?.spent_points || {})[member_id] || 0;
    const itemPts = new Map(itemsQ.data.map(i => [String(i.id), i.points || 0]));
    const latest = new Date(Date.now() + 36 * 3600 * 1000).toISOString().slice(0, 10);

    let earned = 0;
    for (const row of doneQ.data) {
      if (!row.done) continue;
      const [iid, mid, ds] = String(row.key).split("__");
      if (mid !== String(member_id) || !ds || ds < start || ds > latest) continue;
      const p = itemPts.get(iid) || 0;
      if (p > 0) earned += p;
    }
    const pending = reqsQ.data.filter(r => r.status === "pending").reduce((s, r) => s + (r.points || 0), 0);

    // Points can never go negative
    if (earned - spent - pending < points) {
      return res.status(400).json({ error: "Not enough points for that reward.", code: "NOT_ENOUGH_POINTS" });
    }
    // Per-person limit per reward period
    const lim = parseInt(reward.use_limit) > 0 ? parseInt(reward.use_limit) : null;
    if (lim) {
      const used = reqsQ.data.filter(r => r.reward_id === reward_id && String(r.created_at).slice(0, 10) >= start).length;
      if (used >= lim) {
        return res.status(400).json({ error: `Limit reached: ${lim} per person each reward period.`, code: "LIMIT_REACHED" });
      }
    }

    const { data, error } = await supabase.from("redeem_requests")
      .insert({ reward_id, member_id, points, family_id: fid, status: "pending" }).select().single();
    if (error) return res.status(500).json({ error: error.message });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put("/redeem/:id/approve", auth, async (req, res) => {
  const { data: req_ } = await supabase.from("redeem_requests")
    .select("*, rewards(points)").eq("id", req.params.id).eq("family_id", req.familyId).single();
  if (!req_) return res.status(404).json({ error: "Request not found" });
  if (req_.status === "approved") return res.json({ success: true });

  // Update request status
  await supabase.from("redeem_requests").update({ status: "approved" }).eq("id", req.params.id).eq("family_id", req.familyId);

  // Deduct spent points from family settings
  const { data: family } = await supabase.from("families")
    .select("spent_points").eq("id", req.familyId).single();
  const spent = family?.spent_points || {};
  spent[req_.member_id] = (spent[req_.member_id] || 0) + (req_.rewards?.points || req_.points || 0);
  await supabase.from("families").update({ spent_points: spent }).eq("id", req.familyId);

  res.json({ success: true });
});

router.put("/redeem/:id/decline", auth, async (req, res) => {
  await supabase.from("redeem_requests").update({ status: "declined" }).eq("id", req.params.id).eq("family_id", req.familyId);
  res.json({ success: true });
});

// ── Family settings ───────────────────────────────────────────────────────────
router.put("/settings", auth, async (req, res) => {
  const allowed = ["rate", "period_start", "period_days", "spent_points", "categories", "event_categories"];
  const update = {};
  allowed.forEach(k => { if (req.body[k] !== undefined) update[k] = req.body[k]; });
  const { error } = await supabase.from("families").update(update).eq("id", req.familyId);
  if (error) return res.status(500).json({ error: error.message });
  res.json({ success: true });
});

export default router;
