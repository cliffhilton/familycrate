// FamilyCrate reward-period job
//  - Auto-resets a family's reward period when it ends (period_start + period_days)
//  - Emails the parents 2 days before (and again-if-missed 1 day before) with standings
//
// Safe by design: every change is claimed with a compare-and-set, so a double run
// (two Railway instances, a restart) can't reset twice or email twice.
//
// Dry run (reads the database, writes and sends NOTHING):
//   PERIOD_JOB_NO_CRON=1 PERIOD_JOB_DRY_RUN=1 node --env-file=.env -e \
//     "import('./periodJob.js').then(m=>m.runPeriodJob()).then(()=>process.exit(0))"

import cron from "node-cron";
import { Resend } from "resend";
import supabase from "./lib/supabase.js";

const TZ = "America/New_York";
const DRY = !!process.env.PERIOD_JOB_DRY_RUN;
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

// ── date helpers (all YYYY-MM-DD strings) ─────────────────────────────────────
export function todayET() {
  return new Date().toLocaleDateString("en-CA", { timeZone: TZ });
}
function toUTC(ds) {
  const [y, m, d] = ds.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}
export function addDays(ds, n) {
  return new Date(toUTC(ds) + n * 86400000).toISOString().slice(0, 10);
}
export function diffDays(a, b) { // b - a, in days
  return Math.round((toUTC(b) - toUTC(a)) / 86400000);
}
function prettyDate(ds) {
  return new Date(ds + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
}
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// ── paged reads (Supabase returns at most 1000 rows per query) ────────────────
async function fetchAll(build) {
  const rows = [], size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await build().range(from, from + size - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < size) break;
  }
  return rows;
}

// ── standings for one family ──────────────────────────────────────────────────
export async function standingsFor(fam, today) {
  const fid = fam.id, start = fam.period_start;
  const [members, items, done, pendingReqs] = await Promise.all([
    fetchAll(() => supabase.from("members").select("id, name, email, role, sort_order").eq("family_id", fid).order("sort_order")),
    fetchAll(() => supabase.from("items").select("id, points").eq("family_id", fid).order("id")),
    fetchAll(() => supabase.from("done_log").select("key, done").eq("family_id", fid).order("key")),
    fetchAll(() => supabase.from("redeem_requests").select("id, member_id, reward_id, points, status").eq("family_id", fid).eq("status", "pending").order("id")),
  ]);
  const pts = new Map(items.map(i => [String(i.id), i.points || 0]));
  const earned = {}, chores = {};
  for (const row of done) {
    if (!row.done) continue;
    const [iid, mid, ds] = String(row.key).split("__");
    if (!iid || !mid || !ds || ds < start || ds > today) continue;
    const p = pts.get(iid) || 0;
    if (p <= 0) continue;
    earned[mid] = (earned[mid] || 0) + p;
    chores[mid] = (chores[mid] || 0) + 1;
  }
  const spent = fam.spent_points || {};
  const pending = {};
  for (const r of pendingReqs) pending[r.member_id] = (pending[r.member_id] || 0) + (r.points || 0);
  const rate = Number(fam.rate) || 0.25;
  const rows = members.map(m => {
    const net = (earned[m.id] || 0) - (spent[m.id] || 0) - (pending[m.id] || 0);
    return { name: m.name, chores: chores[m.id] || 0, net, dollars: Math.max(net, 0) * rate };
  }).sort((a, b) => b.net - a.net);
  return { members, rows, pendingCount: pendingReqs.length };
}

// ── email ─────────────────────────────────────────────────────────────────────
function recipientsFor(fam, members) {
  const out = new Set();
  const ok = e => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());
  if (ok(fam.owner_email)) out.add(fam.owner_email.trim().toLowerCase());
  if (ok(fam.family_email)) out.add(fam.family_email.trim().toLowerCase());
  for (const m of members) if (m.role === "admin" && ok(m.email)) out.add(m.email.trim().toLowerCase());
  return [...out].slice(0, 5);
}

function noticeHtml(fam, st, endDate, until) {
  const when = until === 1 ? "tomorrow" : "in 2 days";
  const dollar = n => (n % 1 === 0 ? `$${n}` : `$${n.toFixed(2)}`);
  const rows = st.rows.map(r => `
    <tr>
      <td style="padding:8px 0;border-bottom:1px solid #E5EAF0;color:#1A2A38;">${esc(r.name)}</td>
      <td style="padding:8px 0;border-bottom:1px solid #E5EAF0;color:#5A6B7B;text-align:center;">${r.chores}</td>
      <td style="padding:8px 0;border-bottom:1px solid #E5EAF0;color:#5A6B7B;text-align:center;">${r.net}</td>
      <td style="padding:8px 0;border-bottom:1px solid #E5EAF0;color:#1A2A38;text-align:right;font-weight:600;">${dollar(r.dollars)}</td>
    </tr>`).join("");
  const pendingNote = st.pendingCount > 0
    ? `<p style="color:#8A3A2A;"><strong>${st.pendingCount} reward request${st.pendingCount === 1 ? " is" : "s are"} still waiting for you.</strong> Approve or decline ${st.pendingCount === 1 ? "it" : "them"} in Settings before the period ends. Anything still pending at reset is cleared (no points are lost).</p>`
    : "";
  return `
  <div style="font-family:sans-serif;max-width:520px;margin:0 auto;padding:24px;">
    <img src="https://familycrate.co/logo.png" height="32" alt="FamilyCrate"/>
    <h2 style="color:#1A2A38;margin:20px 0 6px;">Your reward period ends ${when}</h2>
    <p style="color:#344F62;margin:0 0 16px;">${esc(fam.family_name || "Your family")}'s current reward period closes on <strong>${esc(prettyDate(endDate))}</strong>. A new period starts that morning, and everyone's points start fresh.</p>
    <table style="width:100%;border-collapse:collapse;font-size:14px;">
      <tr style="color:#8A9AAB;font-size:11px;text-transform:uppercase;letter-spacing:.05em;">
        <th style="text-align:left;padding-bottom:6px;">Name</th><th style="padding-bottom:6px;">Chores</th><th style="padding-bottom:6px;">Points</th><th style="text-align:right;padding-bottom:6px;">Worth</th>
      </tr>${rows}
    </table>
    ${pendingNote}
    <p style="color:#344F62;margin-top:16px;">Now is the time to pay out and approve rewards. Open the Leaderboard to see exactly which chores each person completed.</p>
    <p style="margin:20px 0;"><a href="https://www.familycrate.co" style="background:#3A6A88;color:#fff;padding:11px 18px;border-radius:8px;text-decoration:none;font-weight:600;">Open FamilyCrate</a></p>
    <p style="color:#8A9AAB;font-size:12px;">You are getting this because you manage ${esc(fam.family_name || "this family")} on FamilyCrate.</p>
  </div>`;
}

// ── main job ──────────────────────────────────────────────────────────────────
export async function runPeriodJob() {
  const today = todayET();
  console.log(`[periodJob] ${DRY ? "DRY RUN " : ""}start ${today}`);
  let families;
  try {
    families = await fetchAll(() => supabase.from("families").select("*").order("id"));
  } catch (e) {
    console.error("[periodJob] could not read families, doing nothing:", e.message);
    return;
  }

  for (const fam of families) {
    try {
      const start = fam.period_start && String(fam.period_start).slice(0, 10);
      const days = parseInt(fam.period_days) || 14;
      if (!start || fam.subscription_status === "cancelled") continue;
      if (fam.subscription_status === "trialing" && fam.trial_ends_at && new Date(fam.trial_ends_at) < new Date()) continue;

      const endDate = addDays(start, days);
      const until = diffDays(today, endDate);

      // ── 1. Period is over: reset ────────────────────────────────────────────
      if (until <= 0) {
        const newStart = addDays(start, days * Math.floor(diffDays(start, today) / days));
        console.log(`[periodJob] ${fam.family_name}: period ${start}+${days}d ended, reset to ${newStart}`);
        if (DRY) continue;
        const { data: upd, error } = await supabase.from("families")
          .update({ period_start: newStart, spent_points: {} })
          .eq("id", fam.id).eq("period_start", start).select("id");
        if (error || !upd?.length) { if (error) console.error("[periodJob] reset failed:", error.message); continue; }
        // Requests nobody answered belong to the closed period; points were only reserved, never spent.
        await supabase.from("redeem_requests").update({ status: "declined" }).eq("family_id", fam.id).eq("status", "pending");
        continue;
      }

      // ── 2. Two days (or one, if we missed it) before: email the parents ─────
      if ((until === 2 || until === 1) && days >= 3) {
        const st = await standingsFor(fam, today);
        const to = recipientsFor(fam, st.members);
        if (!to.length) continue;
        if (DRY) { console.log(`[periodJob] ${fam.family_name}: would email ${to.join(", ")} (${until} day(s) left)`); continue; }
        if (!resend) { console.error("[periodJob] RESEND_API_KEY missing, not sending"); continue; }

        // Claim first (fail closed: if this errors, e.g. column missing, we send nothing)
        const { data: claim, error: cErr } = await supabase.from("families")
          .update({ period_notice_for: start })
          .eq("id", fam.id)
          .or(`period_notice_for.is.null,period_notice_for.neq.${start}`)
          .select("id");
        if (cErr) { console.error("[periodJob] claim failed, not sending:", cErr.message); continue; }
        if (!claim?.length) continue; // already sent for this period

        try {
          await resend.emails.send({
            from: "FamilyCrate <hello@familycrate.co>",
            to,
            subject: `Reward period ends ${until === 1 ? "tomorrow" : "in 2 days"}: ${fam.family_name || "your family"}`,
            html: noticeHtml(fam, st, endDate, until),
          });
          console.log(`[periodJob] ${fam.family_name}: notice sent to ${to.length} address(es)`);
        } catch (e) {
          console.error("[periodJob] send failed, releasing claim:", e.message);
          await supabase.from("families").update({ period_notice_for: null }).eq("id", fam.id);
        }
      }
    } catch (e) {
      console.error(`[periodJob] ${fam?.family_name || fam?.id}:`, e.message);
    }
  }
  console.log("[periodJob] done");
}

if (!process.env.PERIOD_JOB_NO_CRON) {
  cron.schedule("0 8 * * *", () => { runPeriodJob().catch(e => console.error("[periodJob]", e)); }, { timezone: TZ });
  console.log("Period job scheduled (8:00 AM ET daily)");
}
