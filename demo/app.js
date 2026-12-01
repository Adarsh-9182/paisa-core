/**
 * Paisa — the request handler.
 *
 * Serves the dashboard (floating nav, a chat that starts as a landing hero
 * and becomes a docked thread, and a metrics rail)
 * and a JSON API over the deterministic paisa-core engines. Every number on
 * the page is computed by the core; the AI chat goes through the Orchestrator
 * so every figure in an answer is verified against tool outputs.
 *
 * One handler, two entry points: demo/server.js runs it on a local
 * node:http server, api/index.js runs it as a Vercel function. Routing
 * lives here only — two copies of a router drift the same way two copies
 * of a balance calculation do.
 * Chat uses the offline CfoPlanner by default; set ANTHROPIC_API_KEY to route
 * through Claude (with the planner as fallback).
 */

import { readFile } from "node:fs/promises";
import { erpApi, ERP_READS, CONTROLLER, CLOSE_PERIOD } from "./erp-console.js";
import { describeRun } from "../dist/src/erp/cfo-agent.js";
import { indiaBusinessDate, runScheduledCfo, CfoScheduleUnavailableError } from "../dist/src/erp/cfo-schedule.js";
import { parseStatementCsv } from "../dist/src/bank-import.js";
import { suggestReviewQueue } from "../dist/src/ai/suggest-accounts.js";
import { tallyLedgersXml, tallyVouchersXml } from "../dist/src/tally-export.js";
import { FAVICON_PNG, APPLE_TOUCH_PNG } from "./mark.js";
import { erpPage } from "./erp-page.js";
import { sitePage } from "./site.js";
import { productPage, solutionPage, comparePage, partnersPage, resourcesPage,
         aboutPage, customersPage, contactPage, continuousClosePage, docsPage } from "./site/pages.js";
import { canonicalRedirect, isCanonicalHost, robotsTxt, sitemapXml } from "./site/seo.js";
import { boot, sync, sharedStore, ORG_ID, ORG_NAME } from "./boot.js";
import { seedAll, AS_OF, PERIOD_FROM } from "./seed.js";
import { loginPage, safeNext } from "./login-page.js";
import { callbackPage } from "./auth-callback-page.js";
import { consolePage } from "./console.js";
import { demoRuntime, newDemoId, isDemoId, demoStats } from "./demo-sessions.js";
import { workspaceRuntime, newOrgId, financialYearStart, firstPeriodFor } from "./workspaces.js";
import { googleConfig, googleEnabled, authorizeUrl, originOf } from "./auth-google.js";
import {
  parseINR,
  formatINR,
  Orchestrator,
  CfoPlanner,
  AnthropicProvider,
  OpenAIProvider,
  FallbackProvider,
  hashPassword,
  verifyPassword,
  issueSession,
  readSession,
  sessionCookie,
  clearCookie,
  parseCookies,
  resolveSessionSecret,
  SESSION_COOKIE,
  fetchBillingRecords,
  toBankLines,
  suggestKeyword,
  DurableDirectory,
  prevPeriod,
  periodOf,
  AccessError,
  normalizeEmail,
  identityFromToken,
  SupabaseAuthError,
  SignInThrottle,
  MemoryThrottleStore,
} from "../dist/src/index.js";

const ACTOR = "adarsh";

/* ------------------------------------------------------------------ */
/* Auth: one demo user, env-configured, cookie-based sessions          */
/* ------------------------------------------------------------------ */

/**
 * Resolved on first use, not at import.
 *
 * The rule itself is not being relaxed: without a real secret this still
 * refuses to sign a session. But resolving at module scope meant an absent
 * secret threw while the module was loading, so the serverless function
 * never booted and every route died with it — the marketing page, the docs,
 * /api/health. A deployment that is merely unconfigured looked entirely
 * broken, and the logs said nothing about which of the two it was.
 *
 * Deferring the failure to the first caller that actually needs a session
 * keeps the blast radius on the routes that genuinely cannot work.
 */
let sessionSecret;
const requireSessionSecret = () => (sessionSecret ??= resolveSessionSecret());

/**
 * Null when no secret is configured. Without one no session can be verified,
 * so the honest answer to "who is this request from" is nobody — not a crash.
 */
const optionalSessionSecret = () => {
  try {
    return requireSessionSecret();
  } catch {
    return null;
  }
};

/**
 * Accounts and memberships.
 *
 * This replaces a single username and a single password in an environment
 * variable. People now have accounts; access to a set of books is a
 * membership with a role, checked on every request. A revoked member is
 * locked out on their next request rather than at their next login, because
 * the session only carries an identity — authority is looked up, never
 * carried in the cookie.
 */
/*
 * Durable, not a pair of Maps. These used to be rebuilt empty at every cold
 * start with only the founding owner re-registered, so on a serverless host
 * every sign-up, invitation and role change vanished the next time an
 * instance started. Changes now go through the directory, which writes them
 * to the action log first; `accounts` and `members` are its read side.
 */
let directory, accounts, members;
const directoryReady = sharedStore().then(async ({ store }) => {
  directory = await DurableDirectory.open(store);
  ({ accounts, members } = directory);
  return directory;
});

/**
 * Signup is closed by default.
 *
 * A B2B ledger is not a product strangers should be able to create an
 * account on. PAISA_OPEN_SIGNUP=1 turns it on deliberately; otherwise the
 * only accounts are the founding owner and people an owner invites.
 */
const openSignup = () => process.env.PAISA_OPEN_SIGNUP === "1";

/**
 * The founding owner, from the environment.
 *
 * The development password is committed, so it must never guard a
 * deployment: production refuses to boot without a real one rather than
 * quietly falling back — the same rule resolveSessionSecret() applies to
 * session signing.
 */
const resolvePassword = () => {
  const password = process.env.PAISA_PASSWORD;
  if (password && password.length >= 10) return password;
  // In production there is no fallback: the development password is
  // committed, so guarding a deployment with it would be the same as having
  // no password at all. Null means "found no owner", handled at boot.
  if (process.env.NODE_ENV === "production" || process.env.VERCEL) return null;
  return "paisa123456-dev";
};

const OWNER_EMAIL = normalizeEmail(process.env.PAISA_OWNER_EMAIL ?? "owner@paisa.local");

/**
 * A workspace's display name.
 *
 * There is no organization directory yet — memberships carry an orgId and
 * nothing else — so the one set of books this instance serves is named from
 * boot, and anything else falls back to its id rather than inventing a name
 * the user never chose.
 */
const workspaceName = (orgId) => {
  const recorded = directory?.workspaceName(orgId);
  if (recorded && recorded !== orgId) return recorded;
  return orgId === ORG_ID ? ORG_NAME : orgId;
};


const isSecure = (req) => req.headers["x-forwarded-proto"] === "https" || !!process.env.VERCEL;

/**
 * Who is asking, for rate-limiting purposes only.
 *
 * x-forwarded-for is caller-supplied on a bare socket, so this is trustworthy
 * exactly to the extent that the proxy in front rewrites it — which Vercel
 * does. It is never used for authority, only to decide whether one source has
 * guessed too many passwords.
 *
 * The leftmost entry is the client; the rest are proxies. An unknown address
 * falls back to one shared bucket rather than to a unique value per request:
 * over-counting throttles a few people together, while under-counting removes
 * the limit altogether, and only one of those is a security failure.
 */
const callerIp = (req) => {
  const forwarded = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
  return forwarded || String(req.headers["x-real-ip"] ?? "").trim() || req.socket?.remoteAddress || "unknown";
};

/**
 * Sign-in rate limiting. See src/auth/throttle.ts for the policy and for the
 * honest limits of counting in memory on serverless.
 */
const signInThrottle = new SignInThrottle(new MemoryThrottleStore());

/** One refusal shape, so a throttled caller learns nothing about the account. */
const tooManyAttempts = (res, send, retryAfterSeconds) => {
  res.setHeader("Retry-After", String(retryAfterSeconds));
  return send(429, {
    error: "Too many sign-in attempts. Try again in a moment.",
    retryAfterSeconds,
  });
};

/**
 * Where a visitor was headed before they were sent to Google.
 *
 * A breadcrumb for one round trip, not a session: it is unsigned, so nothing
 * is trusted from it beyond `safeNext`'s rule that a destination is a path on
 * this site. Ten minutes is long enough to pick a Google account and short
 * enough that a shared machine does not keep it.
 */
const NEXT_COOKIE = "paisa_next";

const currentSession = (req) => {
  const secret = optionalSessionSecret();
  if (!secret) return null;
  return readSession(parseCookies(req.headers.cookie)[SESSION_COOKIE], secret);
};

/* ------------------------------------------------------------------ */
/* Boot: one runtime, durable when a database is configured            */
/* ------------------------------------------------------------------ */

let org, erp, persistence, runtime;

const ready = boot(seedAll).then((b) => {
  ({ org, erp, persistence, runtime } = b);
  return b;
});

/**
 * Seeding the founding owner is part of booting, not of the first request.
 * An organization whose only owner does not exist yet is a set of books
 * nobody can open, and the window in which that is true should be zero.
 *
 * Defined after `ready` on purpose: reading it from above would work only
 * because of when the first await happens, which is not a property worth
 * depending on.
 */
const authReady = (async () => {
  const password = resolvePassword();

  // No configured password means no owner account — which is fail-closed, and
  // is not the same as failing to boot. This used to throw, and because it
  // throws at module scope the whole function died at cold start: a missing
  // owner credential took down the marketing site, the docs and every public
  // page with it, and the platform kept serving the last deployment that
  // booted, so weeks of merges silently never shipped. An outage is a worse
  // answer than a site whose owner cannot sign in yet.
  if (!password) {
    console.error(
      "PAISA_PASSWORD is not set (needs 10+ characters), so no owner account exists and owner sign-in is disabled. " +
        "Everything else serves normally. Set it and redeploy to enable sign-in.",
    );
    return null;
  }

  // Once across every instance and restart: the log keeps the first
  // registration and the rest adopt it, and a changed PAISA_PASSWORD rotates
  // the owner's login on the next boot.
  const booted = await ready;
  const dir = await directoryReady;
  return dir.ensureOwner({
    email: OWNER_EMAIL,
    password,
    displayName: process.env.PAISA_OWNER_NAME,
    orgId: booted.org.orgId,
    orgName: ORG_NAME,
    firstPeriod: "2026-01",
  });
})();

/* ------------------------------------------------------------------ */
/* AI CFO chat                                                          */
/* ------------------------------------------------------------------ */

/**
 * Provider chain, best available first, ending in something that always works.
 *
 * The planner is last and needs no key or network: it maps a question to
 * tools by keyword and reads the results back. It is not a model and cannot
 * follow a conversation, but it never invents a figure either, so an
 * unattended deploy degrades to something honest rather than to an error.
 *
 * The middle rung is any OpenAI-compatible endpoint — Groq, Gemini's
 * compatibility layer, an Ollama server on localhost — which is what makes
 * running this without paying for tokens possible. Set OPENAI_BASE_URL,
 * OPENAI_API_KEY and PAISA_OPENAI_MODEL to point it somewhere.
 */
/*
 * The model rungs are built once; the planner and the orchestrator are not.
 * Both take "today" by construction — the planner for its tool arguments, the
 * orchestrator for its system prompt — and today now depends on whose books
 * are being asked about: the seeded demo company lives in July 2026, a real
 * company lives in the present. So an agent is assembled per set of dates and
 * kept, since a company's date changes once a day.
 */
const modelRungs = [];
if (process.env.ANTHROPIC_API_KEY) modelRungs.push(new AnthropicProvider());
// A base URL on its own is enough: a server on localhost has no key to set,
// and requiring one here would leave the free path permanently unreachable.
if (process.env.OPENAI_API_KEY || process.env.OPENAI_BASE_URL) modelRungs.push(new OpenAIProvider());
// A second model on the same endpoint, tried when the first is rate-limited.
// On a free tier the binding constraint is quota, not capability: the newest
// model is the busiest, so the rung that matters is another model rather than
// another provider. Dropping to the planner should be the last resort, not
// the response to a 429.
if (process.env.PAISA_OPENAI_MODEL_FALLBACK)
  modelRungs.push(new OpenAIProvider({ model: process.env.PAISA_OPENAI_MODEL_FALLBACK }));

/*
 * Autobook step 3: a small model proposes accounts for review lines no rule
 * knows. The same rungs as the chat, used for one narrow question. What comes
 * back is recorded through the log as data and never books a line; a person
 * confirms each one. PAISA_MODEL_SUGGESTIONS=off turns it off.
 */
const suggestionModels =
  process.env.PAISA_MODEL_SUGGESTIONS === "off" ? [] : modelRungs.filter((m) => typeof m.complete === "function");

/** Never throws: a model being down must not fail the import it follows. */
const suggestForQueue = async (books) => {
  if (suggestionModels.length === 0) return { available: false, suggested: 0, unreached: 0, deferred: 0 };
  try {
    const r = await suggestReviewQueue(books.org.banking, books.org.chart, suggestionModels, { maxLines: 100, batchSize: 20 });
    if (r.suggestions.length) await books.exec("banking.recordSuggestions", { suggestions: r.suggestions }, "autobook-model");
    return {
      available: true,
      suggested: r.suggestions.filter((x) => x.accountId).length,
      unreached: r.unreached.length,
      deferred: r.deferred,
    };
  } catch (err) {
    console.error("[autobook] suggestions failed:", err.message);
    return { available: true, suggested: 0, unreached: 0, deferred: 0, error: "Suggestions are unavailable right now." };
  }
};

const agents = new Map();
const agentFor = (dates) => {
  const cacheKey = `${dates.asOf}|${dates.periodFrom}`;
  let agent = agents.get(cacheKey);
  if (!agent) {
    const planner = new CfoPlanner({ asOf: dates.asOf, periodFrom: dates.periodFrom });
    const chain = [...modelRungs, planner];
    const provider = chain.length > 1 ? new FallbackProvider(chain) : planner;
    agent = { provider, orchestrator: new Orchestrator(provider, 6, { asOf: dates.asOf, periodFrom: dates.periodFrom }) };
    // Yesterday's dates are never asked about again; keep the map from growing.
    if (agents.size >= 32) agents.delete(agents.keys().next().value);
    agents.set(cacheKey, agent);
  }
  return agent;
};
const aiUser = {
  userId: ACTOR,
  orgId: "org_nimbus",
  permissions: new Set(["access_ai_cfo", "view_reports"]),
};

/* ------------------------------------------------------------------ */
/* API                                                                  */
/* ------------------------------------------------------------------ */

function addDays(iso, days) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const rupees = (p) => Number(p) / 100; // paise (bigint) → rupees (number) for charts
const inr = (p) => formatINR(p);
const inrCompact = (p) => {
  const r = Number(p) / 100;
  const abs = Math.abs(r);
  const sign = r < 0 ? "-" : "";
  if (abs >= 1e7) return `${sign}₹${(abs / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `${sign}₹${(abs / 1e5).toFixed(1)}L`;
  if (abs >= 1e3) return `${sign}₹${(abs / 1e3).toFixed(1)}k`;
  return `${sign}₹${abs.toFixed(0)}`;
};

const monthWindow = (asOf, offset) => {
  const [y, m] = asOf.split("-").map(Number);
  const total = y * 12 + (m - 1) + offset;
  const ty = Math.floor(total / 12);
  const tm = ((total % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  const mm = String(tm + 1).padStart(2, "0");
  return { from: `${ty}-${mm}-01`, to: `${ty}-${mm}-${String(lastDay).padStart(2, "0")}` };
};

const pct = (cur, prev) => (prev !== 0n ? Number(((cur - prev) * 1000n) / prev) / 10 : null);

/* ------------------------------------------------------------------ */
/* ERP suite — attached to the same org, its own routes and page       */
/* ------------------------------------------------------------------ */

// The ERP views are bound per request, against whichever books the caller is
// entitled to: the real ones when signed in, their own demo runtime when not.
// Binding them once at boot pointed every visitor at the real company.

const apiFor = (org, d) => ({
  brief() {
    org.recommendations.generate(d.asOf, d.periodFrom);
    const b = org.brief.compose(d.asOf, d.periodFrom);
    return {
      asOf: d.asOf,
      headline: b.headline,
      health: { score: b.health.score, grade: b.health.grade, components: b.health.components },
      cash: inr(b.cashOnHand),
      cashCompact: inrCompact(b.cashOnHand),
      runwayDays: b.runwayDays,
      overdueCount: b.overdueCount,
      overdueAmount: inr(b.overdueAmount),
      nextFiling: b.nextFiling,
      pendingRecommendations: b.pendingRecommendations.length,
    };
  },

  metrics() {
    const cur = monthWindow(d.asOf, -1); // the last full month
    const prev = monthWindow(d.asOf, -2);
    const plCur = org.statements.profitAndLoss(cur.from, cur.to);
    const plPrev = org.statements.profitAndLoss(prev.from, prev.to);
    const cm = org.cashflow.metrics(d.asOf);
    const marginPct = plCur.totalRevenue > 0n ? Number((plCur.netProfit * 100n) / plCur.totalRevenue) : null;
    return {
      monthLabel: cur.from.slice(0, 7),
      revenue: { value: inrCompact(plCur.totalRevenue), full: inr(plCur.totalRevenue), changePct: pct(plCur.totalRevenue, plPrev.totalRevenue) },
      expenses: { value: inrCompact(plCur.totalExpenses), full: inr(plCur.totalExpenses), changePct: pct(plCur.totalExpenses, plPrev.totalExpenses) },
      profit: { value: inrCompact(plCur.netProfit), full: inr(plCur.netProfit), marginPct },
      runway: {
        days: cm.runwayDays,
        burn: cm.monthlyNetBurn === null ? null : inrCompact(cm.monthlyNetBurn),
        positive: cm.monthlyNetBurn !== null && cm.monthlyNetBurn <= 0n,
        note: cm.note,
      },
    };
  },

  cashflow() {
    const f = org.forecast.cashForecast(d.asOf, 6, 3);
    return {
      assumption: f.assumption,
      depletionMonth: f.depletionMonth,
      points: f.points.map((p) => ({
        month: p.month,
        kind: p.kind,
        closing: rupees(p.closingCash),
        net: rupees(p.net),
        closingLabel: inrCompact(p.closingCash),
        netLabel: inrCompact(p.net),
      })),
    };
  },

  upcoming() {
    const filings = org.gst.upcomingFilings(d.asOf).filter((f) => f.daysLeft >= 0).slice(0, 2);
    const recurring = org.recurring
      .detect(d.asOf)
      .filter((r) => r.nextExpectedDate >= d.asOf)
      .slice(0, 3);
    return {
      items: [
        ...filings.map((f) => ({
          kind: "filing",
          title: `${f.form} · ${f.period}`,
          sub: f.note,
          date: f.dueDate,
          badge: f.daysLeft <= 7 ? `${f.daysLeft}d left` : null,
          amount: null,
        })),
        ...recurring.map((r) => {
          const title = r.name.replace(/\b\w/g, (c) => c.toUpperCase());
          return {
          kind: "recurring",
          title,
          sub: title.toLowerCase() === r.accountName.toLowerCase() ? "Recurring · monthly" : r.accountName,
          date: r.nextExpectedDate,
          badge: null,
          amount: inrCompact(r.monthlyAmount),
          };
        }),
      ].sort((a, b) => (a.date < b.date ? -1 : 1)),
    };
  },

  transactions() {
    const cashIds = new Set(org.chart.all().filter((a) => a.isCashEquivalent).map((a) => a.id));
    const rows = [...org.journal.all()]
      .reverse()
      .map((e) => {
        let cashDelta = 0n;
        let counterName = "";
        for (const l of e.lines) {
          if (cashIds.has(l.accountId)) cashDelta += l.side === "DEBIT" ? l.amount : -l.amount;
          else counterName = org.chart.get(l.accountId).name;
        }
        if (cashDelta === 0n) return null;
        return {
          date: e.date,
          narration: e.narration,
          category: counterName,
          amount: inr(cashDelta < 0n ? -cashDelta : cashDelta),
          direction: cashDelta < 0n ? "out" : "in",
        };
      })
      .filter(Boolean)
      .slice(0, 7);
    return { rows, needsReview: org.banking.pendingReview().length };
  },

  recommendations() {
    org.recommendations.generate(d.asOf, d.periodFrom);
    return {
      items: org.recommendations.all().map((r) => ({
        id: r.id,
        title: r.title,
        problem: r.problem,
        reason: r.reason,
        requiredAction: r.requiredAction,
        impact: r.impact ? inr(r.impact) : null,
        estimatedSavings: r.estimatedSavings ? inr(r.estimatedSavings) : null,
        confidence: r.confidence,
        risk: r.risk,
        requiresApproval: r.requiresApproval,
        status: r.status,
      })),
    };
  },

  invoices() {
    return {
      items: org.invoices.all().slice(-8).reverse().map((i) => ({
        number: i.number,
        customer: i.customer,
        issueDate: i.issueDate,
        dueDate: i.dueDate,
        total: inr(i.total),
        outstanding: inr(org.invoices.outstanding(i)),
        status: i.status,
      })),
      aging: org.invoices.aging(d.asOf).buckets.map((b) => ({ label: b.label, count: b.count, amount: inr(b.amount) })),
    };
  },
});

/* ------------------------------------------------------------------ */
/* HTML                                                                 */
/* ------------------------------------------------------------------ */

const page = (asOf = AS_OF) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Paisa — Your AI CFO</title>
<meta name="robots" content="noindex, nofollow">
<link rel="icon" type="image/png" sizes="180x180" href="/icon.png?v=4">
<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png?v=4">
<style>
  :root {
    --bg: #FFFFFF; --side: #F9F9F9; --side-hover: #ECECEC; --surface: #FFFFFF;
    --user-bub: #F4F4F4; --line: rgba(13,16,23,0.10); --line-2: rgba(13,16,23,0.06);
    --ink: #0D1017; --ink-2: #4A5162; --ink-3: #8A91A0;
    --accent: #2F6BFF; --accent-ink: #FFFFFF; --accent-soft: #EDF2FF;
    --green: #0E9C72; --green-soft: #E3F6EF; --amber: #B3770F; --amber-soft: #FDF3E2;
    --red: #DC3E5E; --red-soft: #FDEBEF;
    --code-bg: #0D1017; --code-ink: #E7EAF0;
    --radius: 14px; --shadow: 0 1px 2px rgba(13,16,23,.05), 0 8px 24px rgba(13,16,23,.07);
  }
  :root[data-theme="dark"] {
    --bg: #212121; --side: #171717; --side-hover: #2A2A2A; --surface: #2A2A2A;
    --user-bub: #303030; --line: rgba(255,255,255,0.13); --line-2: rgba(255,255,255,0.07);
    --ink: #ECECEC; --ink-2: #B4B4B4; --ink-3: #8E8E8E;
    --accent: #5B8CFF; --accent-ink: #0D1017; --accent-soft: #1E2A47;
    --green: #3FD3A3; --green-soft: #16302A; --amber: #E0A64B; --amber-soft: #33280F;
    --red: #FF7C93; --red-soft: #3A1C24;
    --code-bg: #0B0D12; --code-ink: #E7EAF0;
    --shadow: 0 1px 2px rgba(0,0,0,.3), 0 8px 24px rgba(0,0,0,.35);
  }
  * { box-sizing: border-box; margin: 0; }
  [hidden] { display: none !important; }
  html, body { height: 100%; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
    background: var(--bg); color: var(--ink); font-size: 15px; line-height: 1.6;
    -webkit-font-smoothing: antialiased;
  }
  button, input, textarea { font: inherit; color: inherit; }
  ::selection { background: var(--accent); color: #fff; }

  /* Every control here is restyled, which drops the browser's own focus ring.
     :focus-visible puts it back for keyboard use without ringing on click. */
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: 6px; }

  /* The thread scrolls smoothly and the waiting dots bounce. Both are motion
     a visitor may have asked their system not to show. */
  @media (prefers-reduced-motion: reduce) {
    * { animation-duration: .001ms !important; animation-iteration-count: 1 !important;
        transition-duration: .001ms !important; scroll-behavior: auto !important; }
  }

  /* ---------------- the sky ----------------
     Behind everything and inert. The chat has to stay readable on top of it,
     so the canvas is dimmed hard and the surfaces above it keep their own
     opaque backgrounds; this is atmosphere, not a layer to read through. */
  #space { position: fixed; inset: 0; width: 100%; height: 100%; z-index: 0;
           pointer-events: none; opacity: .55; transition: opacity .8s ease; }
  :root[data-theme="dark"] #space { opacity: 1; }
  #space.dimmed { opacity: .18; }
  :root[data-theme="dark"] #space.dimmed { opacity: .42; }

  /* ---------------- shell ---------------- */
  .shell { position: relative; z-index: 1; display: grid; grid-template-columns: 264px 1fr; height: 100vh; }
  .shell.collapsed { grid-template-columns: 0 1fr; }

  /* ---------------- sidebar ---------------- */
  .sidebar {
    background: var(--side); border-right: 1px solid var(--line-2);
    display: flex; flex-direction: column; overflow: hidden; transition: transform .22s ease;
  }
  .shell.collapsed .sidebar { transform: translateX(-100%); }
  .side-top { display: flex; align-items: center; gap: 6px; padding: 10px 10px 6px; }
  .brand { display: flex; align-items: center; gap: 8px; font-weight: 650; letter-spacing: -.2px; padding: 6px 8px; flex: 1; }
  /* The mark is a square bitmap whose own rounded corners were cropped off,
     so the radius here is what restores them — a proportion, not a fixed
     pixel value, or the two sizes it renders at would round differently. */
  .logo-mark { width: 26px; height: 26px; border-radius: 22%; display: block; flex: none; }
  .icon-btn {
    width: 32px; height: 32px; border-radius: 8px; border: 0; background: transparent;
    color: var(--ink-2); display: grid; place-items: center; cursor: pointer; flex: none;
  }
  .icon-btn:hover { background: var(--side-hover); color: var(--ink); }
  .icon-btn svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.7; }
  .newchat {
    margin: 4px 10px 10px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--line);
    background: var(--surface); color: var(--ink); font-weight: 550; font-size: 14px;
    display: flex; align-items: center; gap: 9px; cursor: pointer; text-align: left;
  }
  .newchat:hover { background: var(--side-hover); }
  .newchat svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 2; }

  .side-scroll { flex: 1; overflow-y: auto; padding: 0 8px 8px; }
  .side-label { font-size: 11px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase;
    color: var(--ink-3); padding: 12px 10px 6px; }
  .side-nav a {
    display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 9px;
    color: var(--ink-2); text-decoration: none; font-size: 14px;
  }
  .side-nav a:hover { background: var(--side-hover); color: var(--ink); }
  .side-nav svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 1.7; flex: none; }

  .convo {
    display: flex; align-items: center; gap: 6px; padding: 8px 10px; border-radius: 9px;
    color: var(--ink-2); font-size: 14px; cursor: pointer; position: relative;
  }
  .convo:hover { background: var(--side-hover); color: var(--ink); }
  .convo.active { background: var(--side-hover); color: var(--ink); font-weight: 550; }
  .convo .t { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .convo .x { opacity: 0; width: 24px; height: 24px; border-radius: 6px; border: 0; background: transparent;
    color: var(--ink-3); cursor: pointer; flex: none; display: grid; place-items: center; }
  .convo:hover .x { opacity: 1; }
  .convo .x:hover { background: var(--red-soft); color: var(--red); }
  .empty-convos { padding: 10px; font-size: 13px; color: var(--ink-3); }


  .profile { border-top: 1px solid var(--line-2); padding: 10px; }
  .profile a, .profile .who-row { display: flex; align-items: center; gap: 10px; padding: 7px 8px;
    border-radius: 9px; text-decoration: none; color: inherit; }
  .profile a:hover, .profile .who-row:hover { background: var(--side-hover); }
  .avatar { width: 30px; height: 30px; border-radius: 50%; background: var(--accent); color: #fff;
    display: grid; place-items: center; font-size: 12px; font-weight: 650; flex: none; }
  .avatar.guest { background: var(--ink-3); }
  .who { display: flex; flex-direction: column; min-width: 0; }
  .who b { font-size: 13.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .who span { font-size: 11.5px; color: var(--ink-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

  /* ---------------- main ---------------- */
  .main { display: flex; flex-direction: column; min-width: 0; position: relative; }
  .topbar {
    height: 52px; display: flex; align-items: center; gap: 8px; padding: 0 12px;
    border-bottom: 1px solid var(--line-2); background: var(--bg); position: sticky; top: 0; z-index: 20;
  }
  .topbar .title { font-weight: 600; font-size: 14.5px; flex: 1; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; }
  .auth-actions { display: flex; gap: 8px; }
  .auth-door { font-size: 13px; font-weight: 550; padding: 7px 14px; border-radius: 9px; text-decoration: none; }
  .auth-door.ghost { color: var(--ink-2); border: 1px solid var(--line); }
  .auth-door.ghost:hover { background: var(--side-hover); }
  .auth-door.solid { background: var(--accent); color: #fff; }
  .auth-btn { display: flex; align-items: center; gap: 7px; border: 1px solid var(--line);
    background: transparent; border-radius: 99px; padding: 4px 10px 4px 4px; cursor: pointer; font-size: 13px; }
  .auth-btn:hover { background: var(--side-hover); }
  .avatar-sm { width: 24px; height: 24px; border-radius: 50%; background: var(--accent); color: #fff;
    display: grid; place-items: center; font-size: 10.5px; font-weight: 650; }
  .auth-menu { position: absolute; right: 12px; top: 50px; width: 240px; background: var(--surface);
    border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow); padding: 6px; z-index: 60; }
  .auth-head { padding: 10px; border-bottom: 1px solid var(--line-2); margin-bottom: 4px; display: flex; flex-direction: column; }
  .auth-head b { font-size: 13.5px; } .auth-head span { font-size: 11.5px; color: var(--ink-3); }
  .auth-item { display: block; width: 100%; text-align: left; padding: 9px 10px; border-radius: 8px;
    border: 0; background: transparent; text-decoration: none; color: var(--ink); font-size: 13.5px; cursor: pointer; }
  .auth-item:hover { background: var(--side-hover); }
  .auth-item.danger { color: var(--red); }
  .auth-label { font-size: 10.5px; font-weight: 650; letter-spacing: .06em; text-transform: uppercase;
    color: var(--ink-3); padding: 8px 10px 4px; }
  .auth-item.current { font-weight: 600; background: var(--side-hover); }
  .auth-role { float: right; font-size: 11px; font-weight: 400; color: var(--ink-3); text-transform: capitalize; }
  .auth-sep { height: 1px; background: var(--line-2); margin: 4px 0; }

  .scroll { flex: 1; overflow-y: auto; scroll-behavior: smooth; }
  .col { max-width: 760px; margin-inline: auto; padding: 0 24px; }

  /* ---------------- bank review ----------------
     A worklist, not a conversation: scanned row by row and cleared in bulk,
     so it gets a wider column and an aligned grid. */
  .scroll.reviewing .col { max-width: 1080px; }
  .review { padding: 28px 0 64px; display: grid; gap: 14px; }
  .rv-head { display: flex; flex-wrap: wrap; gap: 14px 24px; align-items: flex-end; justify-content: space-between; }
  .rv-head h2 { font-size: 24px; line-height: 1.2; letter-spacing: -.3px; text-wrap: balance; }
  .rv-summary { color: var(--ink-2); margin-top: 4px; }
  .rv-summary b { color: var(--ink); font-variant-numeric: tabular-nums; }
  .rv-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .review .btn { display: inline-flex; align-items: center; text-decoration: none; }
  .review .btn:disabled, .review .btn[aria-disabled="true"] { opacity: .45; cursor: default; }
  .review select, .review input[type="text"] {
    border: 1px solid var(--line); background: var(--surface); color: var(--ink);
    border-radius: 8px; padding: 7px 9px; font-size: 13.5px; min-width: 0; width: 100%;
  }
  .rv-actions select { width: auto; }
  .rv-note { border-radius: 10px; padding: 10px 14px; background: var(--green-soft); font-size: 14px; }
  .rv-note.warn { background: var(--amber-soft); }
  .rv-bar {
    position: sticky; top: 8px; z-index: 2; display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center;
    justify-content: space-between; padding: 10px 14px; background: var(--surface);
    border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow);
  }
  .rv-bar label { display: flex; gap: 8px; align-items: center; font-size: 14px; color: var(--ink-2); }
  .rv-list { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
  .rv-row {
    display: grid; grid-template-columns: 18px minmax(0, 1fr) 118px 220px 168px; gap: 6px 14px;
    align-items: center; padding: 12px 14px; border-top: 1px solid var(--line-2);
  }
  .rv-row:first-child { border-top: 0; }
  .rv-desc { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; overflow-wrap: anywhere; }
  .rv-meta { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: center; font-size: 12.5px; color: var(--ink-3); margin-top: 3px; }
  .rv-tag { font-size: 11.5px; font-weight: 600; padding: 2px 8px; border-radius: 99px; background: var(--line-2); color: var(--ink-2); }
  .rv-tag.rule, .rv-tag.model { background: var(--accent-soft); color: var(--accent); }
  .rv-tag.warn { background: var(--amber-soft); color: var(--amber); }
  .rv-amt { text-align: right; font-variant-numeric: tabular-nums; font-weight: 600; white-space: nowrap; }
  .rv-amt.in { color: var(--green); }
  .rv-kw-wrap { display: grid; gap: 2px; font-size: 11px; color: var(--ink-3); }
  .rv-empty { padding: 36px 20px; text-align: center; color: var(--ink-2); }
  .turn .rv-open { margin-top: 10px; }
  .rv-metrics {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 1px;
    background: var(--line); border: 1px solid var(--line); border-radius: 12px; overflow: hidden;
  }
  .rv-metric { background: var(--surface); padding: 10px 14px; }
  .rv-metric b { display: block; font-size: 20px; line-height: 1.3; font-variant-numeric: tabular-nums; letter-spacing: -.3px; }
  .rv-metric span { font-size: 12.5px; color: var(--ink-3); }
  .rv-booked { border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
  .rv-booked summary { cursor: pointer; padding: 12px 14px; font-weight: 600; }
  .rv-booked .rv-list { border: 0; border-top: 1px solid var(--line-2); border-radius: 0; background: transparent; }
  .rv-hint { font-size: 13px; color: var(--ink-2); padding: 0 14px 12px; }
  .rv-hint.foot { padding-top: 12px; border-top: 1px solid var(--line-2); }
  .rv-brow {
    display: grid; grid-template-columns: 88px minmax(0, 1fr) 118px 180px auto; gap: 6px 14px;
    align-items: center; padding: 10px 14px; border-top: 1px solid var(--line-2); font-size: 13.5px;
  }
  .rv-brow:first-child { border-top: 0; }
  @media (max-width: 860px) { .rv-brow { grid-template-columns: minmax(0, 1fr) auto; } }
  @media (max-width: 860px) {
    .rv-row { grid-template-columns: 18px minmax(0, 1fr) auto; }
    .rv-row select, .rv-kw-wrap { grid-column: 2 / -1; }
  }

  /* ---------------- empty state ---------------- */
  .empty { min-height: 100%; display: flex; flex-direction: column; justify-content: center; padding: 48px 0 32px; }
  .hello { text-align: center; margin-bottom: 28px; }
  .hello .dateline { font-size: 12.5px; color: var(--ink-3); letter-spacing: .02em; margin-bottom: 10px; }
  .hello h1 { font-size: 30px; font-weight: 650; letter-spacing: -.7px; line-height: 1.25; }
  .hello p { color: var(--ink-2); margin-top: 6px; font-size: 15px; }
  .hello .mark { width: 46px; height: 46px; border-radius: 22%; display: block; margin: 0 auto 16px; }

  .hl-g { color: var(--green); font-weight: 650; } .hl-o { color: var(--accent); font-weight: 650; }
  .btn { border-radius: 9px; padding: 8px 13px; font-size: 13.5px; font-weight: 550; cursor: pointer; border: 1px solid transparent; }
  .btn-primary { background: var(--accent); color: #fff; }
  .btn-ghost { background: transparent; border-color: var(--line); color: var(--ink-2); }
  .btn-ghost:hover { background: var(--side-hover); }


  .importer { display: flex; align-items: center; gap: 13px; padding: 15px 17px; cursor: pointer;
    border: 1px dashed var(--line); border-radius: var(--radius); background: var(--surface); }
  .importer:hover { border-color: var(--accent); background: var(--accent-soft); }
  .importer.busy { opacity: .6; pointer-events: none; }
  .imp-icon { width: 36px; height: 36px; border-radius: 10px; flex: none; display: grid; place-items: center;
    background: var(--accent-soft); color: var(--accent); }
  .imp-icon svg { width: 19px; height: 19px; }
  .imp-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .imp-copy b { font-size: 14.5px; font-weight: 600; }
  .imp-copy span { font-size: 12.5px; color: var(--ink-2); }

  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; justify-content: center; }
  .chips button {
    border: 1px solid var(--line); background: var(--surface); border-radius: 99px;
    padding: 8px 14px; font-size: 13px; color: var(--ink-2); cursor: pointer;
  }
  .chips button:hover { background: var(--side-hover); color: var(--ink); border-color: var(--line-strong, var(--line)); }

  /* ---------------- thread ---------------- */
  .thread { padding: 24px 0 8px; }
  .turn { display: flex; gap: 14px; margin-bottom: 26px; }
  .turn.user { justify-content: flex-end; }
  .turn.user .body {
    background: var(--user-bub); border-radius: 18px; padding: 10px 15px; max-width: 78%;
    white-space: pre-wrap; overflow-wrap: anywhere;
  }
  .turn.ai .mark { width: 28px; height: 28px; border-radius: 22%; display: block; flex: none; margin-top: 1px; }
  .turn.ai .body { min-width: 0; flex: 1; }
  .body > *:first-child { margin-top: 0; } .body > *:last-child { margin-bottom: 0; }
  .body p { margin: 0 0 12px; overflow-wrap: anywhere; }
  .body h1, .body h2, .body h3 { line-height: 1.35; margin: 20px 0 8px; font-weight: 650; letter-spacing: -.3px; }
  .body h1 { font-size: 20px; } .body h2 { font-size: 17.5px; } .body h3 { font-size: 15.5px; }
  .body ul, .body ol { margin: 0 0 12px; padding-left: 22px; }
  .body li { margin-bottom: 5px; }
  .body a { color: var(--accent); }
  .body hr { border: 0; border-top: 1px solid var(--line); margin: 18px 0; }
  .body blockquote { border-left: 3px solid var(--line); padding-left: 12px; color: var(--ink-2); margin: 0 0 12px; }
  .body code.inline { background: var(--side-hover); padding: 1.5px 5px; border-radius: 5px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .88em; }
  .codeblock { position: relative; margin: 0 0 14px; border-radius: 12px; overflow: hidden; background: var(--code-bg); }
  .codeblock .cb-top { display: flex; align-items: center; justify-content: space-between;
    padding: 7px 12px; font-size: 11.5px; color: #9AA3B2; border-bottom: 1px solid rgba(255,255,255,.08); }
  .codeblock .cb-copy { border: 0; background: transparent; color: #9AA3B2; cursor: pointer; font-size: 11.5px; }
  .codeblock .cb-copy:hover { color: #fff; }
  .codeblock pre { margin: 0; padding: 13px; overflow-x: auto; }
  .codeblock code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.8px;
    color: var(--code-ink); line-height: 1.55; }
  .tablewrap { overflow-x: auto; margin: 0 0 14px; }
  .body table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
  .body th, .body td { border: 1px solid var(--line); padding: 7px 11px; text-align: left; }
  .body th { background: var(--side-hover); font-weight: 650; }

  .msgbar { display: flex; gap: 2px; margin-top: 8px; opacity: 0; transition: opacity .15s; }
  .turn.ai:hover .msgbar, .msgbar.stuck { opacity: 1; }
  .msgbar button { border: 0; background: transparent; color: var(--ink-3); cursor: pointer;
    padding: 5px 7px; border-radius: 7px; font-size: 12px; display: flex; align-items: center; gap: 5px; }
  .msgbar button:hover { background: var(--side-hover); color: var(--ink); }
  .msgbar svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.8; }
  .tools { display: block; margin-top: 10px; font-size: 11.5px; color: var(--ink-3); }
  .badge-unverified { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px;
    color: var(--amber); background: var(--amber-soft); padding: 3px 8px; border-radius: 6px; margin-top: 8px; }

  /* thinking */
  .thinking { display: flex; align-items: center; gap: 9px; color: var(--ink-3); font-size: 14px; }
  .dots { display: inline-flex; gap: 3px; }
  .dots i { width: 5px; height: 5px; border-radius: 50%; background: var(--ink-3); animation: bounce 1.3s infinite; }
  .dots i:nth-child(2) { animation-delay: .18s; } .dots i:nth-child(3) { animation-delay: .36s; }
  @keyframes bounce { 0%,60%,100% { opacity:.25; transform: translateY(0) } 30% { opacity:1; transform: translateY(-3px) } }

  /* action cards */
  .act { border: 1px solid var(--line); border-radius: 12px; padding: 13px; margin-top: 12px; background: var(--surface); }
  .act .kind { font-size: 10.5px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase; color: var(--accent); }
  .act .what { font-size: 14px; margin: 5px 0 10px; }
  .act .row { display: flex; gap: 8px; }
  .act .row button { border-radius: 9px; padding: 7px 13px; font-size: 13px; font-weight: 550; cursor: pointer; border: 1px solid transparent; }
  .act .row button[data-do="approve"] { background: var(--green); color: #fff; }
  .act .row button[data-do="dismiss"] { background: transparent; border-color: var(--line); color: var(--ink-2); }
  .act .done { font-size: 13px; color: var(--ink-2); background: var(--side-hover); padding: 8px 11px; border-radius: 9px; }

  /* ---------------- composer ---------------- */
  .composer-wrap { padding: 10px 0 14px; background: linear-gradient(to top, var(--bg) 62%, transparent); }
  .composer {
    display: flex; align-items: flex-end; gap: 8px; border: 1px solid var(--line);
    background: var(--surface); border-radius: 24px; padding: 8px 8px 8px 16px; box-shadow: var(--shadow);
  }
  .composer:focus-within { border-color: var(--accent); }
  .composer textarea {
    flex: 1; border: 0; outline: 0; background: transparent; resize: none; max-height: 200px;
    padding: 7px 0; font-size: 15px; line-height: 1.5;
  }
  .composer textarea::placeholder { color: var(--ink-3); }
  .send {
    width: 34px; height: 34px; border-radius: 50%; border: 0; background: var(--accent); color: #fff;
    cursor: pointer; display: grid; place-items: center; flex: none; transition: opacity .15s;
  }
  .send:disabled { opacity: .3; cursor: default; }
  .send svg { width: 17px; height: 17px; fill: none; stroke: currentColor; stroke-width: 2.2; }
  .send.stop { background: var(--ink); }
  .send.stop svg { fill: currentColor; }
  .disclaimer { text-align: center; font-size: 11.5px; color: var(--ink-3); margin-top: 8px; }

  .scrim { display: none; }
  @media (max-width: 860px) {
    .shell { grid-template-columns: 1fr; }
    .sidebar { position: fixed; inset: 0 auto 0 0; width: 272px; z-index: 70; transform: translateX(-100%); }
    .shell.mobile-open .sidebar { transform: translateX(0); }
    .shell.collapsed .sidebar { transform: translateX(-100%); }
    .shell.mobile-open .scrim { display: block; position: fixed; inset: 0; background: rgba(0,0,0,.4); z-index: 60; }
    .col { padding: 0 16px; }
    .hello h1 { font-size: 25px; }
    .turn.user .body { max-width: 88%; }
  }
</style>
</head>
<body>

<canvas id="space" aria-hidden="true"></canvas>

<div class="shell" id="shell">
  <div class="scrim" id="scrim"></div>

  <aside class="sidebar">
    <div class="side-top">
      <div class="brand"><img class="logo-mark" src="/logo.png" alt="" width="26" height="26">paisa</div>
      <button class="icon-btn" id="collapse" aria-label="Hide sidebar" title="Hide sidebar">
        <svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>
      </button>
    </div>
    <button class="newchat" id="newchat">
      <svg viewBox="0 0 24 24" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>New chat
    </button>
    <div class="side-scroll">
      <div class="side-label">Jump to</div>
      <nav class="side-nav" id="navmenu"></nav>
      <div class="side-label">Chats</div>
      <div id="convos"></div>
    </div>
    <div class="profile" id="profile"></div>
  </aside>

  <main class="main">
    <div class="topbar">
      <button class="icon-btn" id="menubtn" aria-label="Show sidebar">
        <svg viewBox="0 0 24 24" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>
      </button>
      <div class="title" id="threadtitle">New chat</div>
      <button class="icon-btn" id="themebtn" aria-label="Toggle theme" title="Toggle theme"></button>
      <div id="authpill"></div>
    </div>

    <div class="scroll" id="scroll">
      <div class="col">
        <div class="empty" id="empty">
          <div class="hello">
            <img class="mark" src="/logo.png" alt="" width="46" height="46">
            <div class="dateline" id="dateline"></div>
            <h1 id="greeting">Hi, I&#39;m Paisa</h1>
            <p>Your AI CFO. Ask me anything about your money.</p>
          </div>
          <label class="importer" id="importer">
            <input type="file" id="stmtfile" accept=".csv,text/csv" hidden>
            <span class="imp-icon" aria-hidden="true">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 16V4M8 8l4-4 4 4"/><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/>
              </svg>
            </span>
            <span class="imp-copy">
              <b>Import a bank statement</b>
              <span>Upload the CSV your bank exports. Nothing posts to the ledger without a rule you taught or a review.</span>
            </span>
          </label>

          <div class="chips" id="suggest"></div>
        </div>
        <div class="thread" id="thread" hidden></div>
        <section class="review" id="review" hidden aria-labelledby="rvtitle">
          <div class="rv-head">
            <div>
              <h2 id="rvtitle">Bank review</h2>
              <p class="rv-summary" id="rvsummary">Loading…</p>
            </div>
            <div class="rv-actions">
              <label class="btn btn-ghost" id="rvupload" tabindex="0"><input type="file" id="rvfile" accept=".csv,text/csv" hidden>Upload statement</label>
              <select id="rvmonth" aria-label="Month to export"></select>
              <a class="btn btn-ghost" id="rvvouchers">Tally vouchers</a>
              <a class="btn btn-ghost" id="rvledgers">Tally ledgers</a>
            </div>
          </div>
          <div class="rv-metrics" id="rvmetrics" hidden></div>
          <div class="rv-note" id="rvnote" role="status" hidden></div>
          <div class="rv-bar" id="rvbar" hidden>
            <label><input type="checkbox" id="rvall"> <span id="rvalllabel">Select all</span></label>
            <button class="btn btn-primary" id="rvconfirm" type="button" disabled>Confirm selected</button>
          </div>
          <div class="rv-list" id="rvlist"></div>
          <details class="rv-booked" id="rvbooked">
            <summary>Booked lines in <span id="rvbookedmonth">this month</span></summary>
            <p class="rv-hint">Booked to the wrong account? Put it back and it returns to the list above. If a learned keyword booked it, Paisa forgets that keyword.</p>
            <div class="rv-list" id="rvbookedlist"></div>
            <p class="rv-hint foot">For Paisa&#39;s accuracy tests you can <a id="rveval" href="/api/banking/export/eval">download your booked lines</a> as JSON. The file contains your narrations, including names and UPI IDs, so share it only if you are comfortable with that.</p>
          </details>
        </section>
      </div>
    </div>

    <div class="composer-wrap">
      <div class="col">
        <form class="composer" id="chatform">
          <textarea id="chatbox" rows="1" placeholder="Ask anything about your money…"></textarea>
          <button class="send" id="sendbtn" type="submit" aria-label="Send" disabled>
            <svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>
          </button>
        </form>
        <div class="disclaimer">Paisa verifies every figure against your ledger. Nothing is sent or posted without your approval.</div>
      </div>
    </div>
  </main>
</div>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const j = (url, opts) => fetch(url, opts).then((r) => r.json());

/* ---------------- the sky ----------------
   A star field, a currency solar system, and a CFO crossing it.

   Three things keep it from being a liability. It never intercepts a click,
   so it cannot swallow a press on the composer. It stops entirely when the
   tab is hidden and when the visitor has asked for reduced motion, so it is
   not burning a laptop battery behind a page nobody is looking at. And it
   dims once a conversation is open, because the answer is the point and
   moving pixels behind small text is how you make it unreadable. */
(function sky() {
  const cv = document.getElementById("space");
  const ctx = cv.getContext("2d");
  if (!ctx) return;

  // The money this thing is about, orbiting the thing it orbits.
  const BODIES = [
    { sym: "\u20B9", code: "INR", r: 0.17, size: 15, speed: 0.052, tone: "#F26B1D" },
    { sym: "$",       code: "USD", r: 0.26, size: 13, speed: -0.038, tone: "#3FA96B" },
    { sym: "\u20AC", code: "EUR", r: 0.34, size: 12, speed: 0.029, tone: "#5B8CFF" },
    { sym: "\u00A3", code: "GBP", r: 0.43, size: 12, speed: -0.023, tone: "#A78BFA" },
    { sym: "\u00A5", code: "JPY", r: 0.52, size: 11, speed: 0.018, tone: "#E8618C" },
    { sym: "\u20BF", code: "BTC", r: 0.62, size: 11, speed: -0.014, tone: "#F7931A" },
    { sym: "\u062F.\u0625", code: "AED", r: 0.72, size: 10, speed: 0.011, tone: "#37B6A9" },
  ];

  let w = 0, h = 0, cx = 0, cy = 0, unit = 0, stars = [], dpr = 1;

  function resize() {
    dpr = Math.min(devicePixelRatio || 1, 2);
    w = innerWidth; h = innerHeight;
    cv.width = Math.floor(w * dpr); cv.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // The sun sits off to the right so the orbits sweep behind the column of
    // text rather than colliding with it.
    cx = w * 0.78; cy = h * 0.42;
    unit = Math.max(w, h) * 0.52;
    const count = Math.round((w * h) / 14000);
    stars = [];
    for (let i = 0; i < count; i++) {
      stars.push({
        x: Math.random() * w, y: Math.random() * h,
        z: Math.random(),                    // depth: drives size, speed, twinkle
        p: Math.random() * Math.PI * 2,      // twinkle phase
      });
    }
  }

  const dark = () => document.documentElement.getAttribute("data-theme") === "dark";

  function draw(t) {
    const d = dark();
    ctx.clearRect(0, 0, w, h);

    // stars, drifting slowly leftward with depth parallax
    for (const s of stars) {
      s.x -= (0.03 + s.z * 0.16);
      if (s.x < -2) { s.x = w + 2; s.y = Math.random() * h; }
      const tw = 0.55 + 0.45 * Math.sin(t * 0.0013 + s.p);
      const a = (d ? 0.22 + s.z * 0.62 : 0.16 + s.z * 0.36) * tw;
      ctx.globalAlpha = a;
      ctx.fillStyle = d ? "#EAF0FF" : "#2F3A57";
      ctx.beginPath();
      ctx.arc(s.x, s.y, s.z * 1.5 + 0.35, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // the sun
    const pulse = 1 + 0.045 * Math.sin(t * 0.0009);
    const sr = unit * 0.085 * pulse;
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, sr * 5.5);
    glow.addColorStop(0, d ? "rgba(242,107,29,.42)" : "rgba(242,107,29,.24)");
    glow.addColorStop(0.45, d ? "rgba(242,107,29,.10)" : "rgba(242,107,29,.07)");
    glow.addColorStop(1, "rgba(242,107,29,0)");
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(cx, cy, sr * 5.5, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = d ? "#FFB169" : "#F0842F";
    ctx.beginPath(); ctx.arc(cx, cy, sr, 0, Math.PI * 2); ctx.fill();

    // orbits and the currencies riding them
    ctx.font = "600 11px -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";

    for (const b of BODIES) {
      const rx = unit * b.r, ry = unit * b.r * 0.42;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(-0.36);

      ctx.globalAlpha = d ? 0.16 : 0.11;
      ctx.strokeStyle = d ? "#9FB0D8" : "#4A5670";
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2); ctx.stroke();

      const ang = t * 0.0004 * b.speed * 12 + b.r * 9;
      const x = Math.cos(ang) * rx, y = Math.sin(ang) * ry;
      // Far side of the ellipse reads as further away.
      const depth = (Math.sin(ang) + 1) / 2;
      ctx.globalAlpha = (d ? 0.5 : 0.42) + depth * 0.5;

      ctx.beginPath();
      ctx.fillStyle = b.tone;
      ctx.arc(x, y, b.size * (0.62 + depth * 0.38) * 0.5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = d ? "#0B0E14" : "#FFFFFF";
      ctx.font = "700 " + Math.round(b.size * 0.62) + "px -apple-system, sans-serif";
      ctx.fillText(b.sym, x, y + 0.5);

      ctx.globalAlpha = (d ? 0.34 : 0.3) + depth * 0.34;
      ctx.fillStyle = d ? "#C7D2EA" : "#3C4761";
      ctx.font = "600 9.5px -apple-system, sans-serif";
      ctx.fillText(b.code, x, y + b.size * 0.72 + 6);

      ctx.restore();
    }

    // the CFO, crossing on a long ellipse of its own
    const ca = t * 0.00016;
    const crx = unit * 0.95, cry = unit * 0.5;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(0.22);
    const px = Math.cos(ca) * crx, py = Math.sin(ca) * cry;
    // heading, so the craft points where it is going
    const hx = -Math.sin(ca) * crx, hy = Math.cos(ca) * cry;
    ctx.translate(px, py);
    ctx.rotate(Math.atan2(hy, hx));

    ctx.globalAlpha = d ? 0.85 : 0.6;
    // trail
    const trail = ctx.createLinearGradient(-46, 0, 0, 0);
    trail.addColorStop(0, "rgba(47,107,255,0)");
    trail.addColorStop(1, d ? "rgba(120,160,255,.75)" : "rgba(47,107,255,.5)");
    ctx.strokeStyle = trail; ctx.lineWidth = 2; ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(-46, 0); ctx.lineTo(-6, 0); ctx.stroke();

    ctx.fillStyle = d ? "#DCE6FF" : "#2F6BFF";
    ctx.beginPath();
    ctx.moveTo(9, 0); ctx.lineTo(-6, 4.6); ctx.lineTo(-3, 0); ctx.lineTo(-6, -4.6);
    ctx.closePath(); ctx.fill();
    ctx.restore();
    ctx.globalAlpha = 1;
  }

  let raf = null;
  const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function frame(t) { draw(t); raf = requestAnimationFrame(frame); }
  function start() {
    if (raf !== null) return;
    if (still()) { draw(0); return; }   // one static frame, then nothing moves
    raf = requestAnimationFrame(frame);
  }
  function stop() { if (raf !== null) { cancelAnimationFrame(raf); raf = null; } }

  addEventListener("resize", () => { resize(); if (raf === null) draw(0); });
  // Nothing to animate behind a hidden tab.
  document.addEventListener("visibilitychange", () => (document.hidden ? stop() : start()));

  resize();
  start();

  // Exposed so opening a conversation can pull the sky back.
  window.dimSky = (on) => cv.classList.toggle("dimmed", on);
})();

/* ---------------- theme ----------------
   The choice is the visitor's and it belongs to this browser, so it lives in
   localStorage. With nothing stored we follow the OS rather than assuming. */
const SUN = '<svg viewBox="0 0 24 24" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4"/></svg>';
const MOON = '<svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/></svg>';
function applyTheme(t) {
  document.documentElement.setAttribute("data-theme", t);
  $("themebtn").innerHTML = t === "dark" ? SUN : MOON;
}
let theme = localStorage.getItem("paisa.theme")
  || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
applyTheme(theme);
$("themebtn").addEventListener("click", () => {
  theme = theme === "dark" ? "light" : "dark";
  localStorage.setItem("paisa.theme", theme);
  applyTheme(theme);
});

/* ---------------- markdown ----------------
   Escaped first, then marked up, so a model that emits raw HTML cannot
   inject it. Code fences are pulled out before anything else runs, or the
   inline rules would rewrite the code they contain. */
function md(src) {
  const blocks = [];
  let s = String(src == null ? "" : src).replace(/\\r\\n/g, "\\n");

  s = s.replace(/\`\`\`(\\w*)\\n?([\\s\\S]*?)\`\`\`/g, (_m, lang, code) => {
    blocks.push({ lang: lang || "text", code: code.replace(/\\n$/, "") });
    return "\\n\\n@@CB" + (blocks.length - 1) + "@@\\n\\n";
  });

  s = esc(s);

  const inline = (t) => t
    .replace(/\`([^\`]+)\`/g, '<code class="inline">$1</code>')
    .replace(/\\*\\*([^*]+)\\*\\*/g, "<b>$1</b>")
    .replace(/(^|[\\s(])\\*([^*\\n]+)\\*/g, "$1<i>$2</i>")
    .replace(/(^|[\\s(])_([^_\\n]+)_/g, "$1<i>$2</i>")
    .replace(/\\[([^\\]]+)\\]\\((https?:[^)\\s]+)\\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

  const lines = s.split("\\n");
  const out = [];
  let list = null, para = [], table = null;

  const flushPara = () => { if (para.length) { out.push("<p>" + inline(para.join(" ")) + "</p>"); para = []; } };
  const flushList = () => {
    if (list) {
      out.push("<" + list.tag + ">" + list.items.map((i) => "<li>" + inline(i) + "</li>").join("") + "</" + list.tag + ">");
      list = null;
    }
  };
  const flushTable = () => {
    if (!table) return;
    const cells = (r) => r.replace(/^\\||\\|$/g, "").split("|").map((c) => c.trim());
    const head = "<tr>" + cells(table[0]).map((c) => "<th>" + inline(c) + "</th>").join("") + "</tr>";
    const rows = table.slice(2).map((r) => "<tr>" + cells(r).map((c) => "<td>" + inline(c) + "</td>").join("") + "</tr>").join("");
    out.push('<div class="tablewrap"><table>' + head + rows + "</table></div>");
    table = null;
  };
  const flushAll = () => { flushPara(); flushList(); flushTable(); };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();

    if (/^@@CB\\d+@@$/.test(raw)) { flushAll(); out.push(raw); continue; }
    if (!raw) { flushAll(); continue; }

    // A table needs its separator row to be a table at all.
    if (/^\\|.*\\|$/.test(raw) && !table && /^\\|[\\s:|-]+\\|$/.test((lines[i + 1] || "").trim())) {
      flushPara(); flushList(); table = [raw]; continue;
    }
    if (table) {
      if (/^\\|.*\\|$/.test(raw)) { table.push(raw); continue; }
      flushTable();
    }

    const h = raw.match(/^(#{1,3})\\s+(.*)$/);
    if (h) { flushAll(); out.push("<h" + h[1].length + ">" + inline(h[2]) + "</h" + h[1].length + ">"); continue; }
    if (/^(---|\\*\\*\\*|___)$/.test(raw)) { flushAll(); out.push("<hr>"); continue; }
    if (/^&gt;\\s?/.test(raw)) { flushAll(); out.push("<blockquote>" + inline(raw.replace(/^&gt;\\s?/, "")) + "</blockquote>"); continue; }

    const ul = raw.match(/^[-*•]\\s+(.*)$/);
    const ol = raw.match(/^\\d+[.)]\\s+(.*)$/);
    if (ul || ol) {
      const tag = ul ? "ul" : "ol";
      flushPara();
      if (list && list.tag !== tag) flushList();
      if (!list) list = { tag, items: [] };
      list.items.push((ul || ol)[1]);
      continue;
    }
    flushList();
    para.push(raw);
  }
  flushAll();

  return out.join("").replace(/@@CB(\\d+)@@/g, (_m, n) => {
    const b = blocks[+n];
    return '<div class="codeblock"><div class="cb-top"><span>' + esc(b.lang) +
      '</span><button class="cb-copy" type="button">Copy</button></div><pre><code>' +
      esc(b.code) + "</code></pre></div>";
  });
}

/* ---------------- conversations ----------------
   The server is stateless, so the browser is the only place a past chat can
   live. Kept per-browser in localStorage; a signed-in member's history does
   not follow them to another device yet. */
const KEY = "paisa.chats.v1";
let chats = [];
let currentId = null;

function loadChats() {
  try { chats = JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { chats = []; }
  if (!Array.isArray(chats)) chats = [];
}
function saveChats() {
  try { localStorage.setItem(KEY, JSON.stringify(chats.slice(0, 60))); } catch {}
}
const current = () => chats.find((c) => c.id === currentId) || null;

function titleFrom(text) {
  const t = text.trim().replace(/\\s+/g, " ");
  return t.length > 42 ? t.slice(0, 42).trim() + "…" : t;
}

function renderConvos() {
  const box = $("convos");
  if (!chats.length) { box.innerHTML = '<div class="empty-convos">No chats yet.</div>'; return; }
  box.innerHTML = chats.map((c) =>
    '<div class="convo' + (c.id === currentId ? " active" : "") + '" data-id="' + esc(c.id) + '">' +
      '<span class="t">' + esc(c.title) + "</span>" +
      '<button class="x" data-del="' + esc(c.id) + '" aria-label="Delete chat">' +
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
      "</button></div>"
  ).join("");
}

$("convos").addEventListener("click", (e) => {
  const del = e.target.closest("button[data-del]");
  if (del) {
    e.stopPropagation();
    const id = del.dataset.del;
    chats = chats.filter((c) => c.id !== id);
    saveChats();
    if (currentId === id) startNew(); else renderConvos();
    return;
  }
  const row = e.target.closest(".convo");
  if (row) openChat(row.dataset.id);
});

function startNew() {
  hideReview();
  currentId = null;
  $("thread").innerHTML = "";
  $("thread").hidden = true;
  $("empty").hidden = false;
  $("threadtitle").textContent = "New chat";
  dimSky(false);
  renderConvos();
  closeMobile();
  $("chatbox").focus();
}
$("newchat").addEventListener("click", startNew);

function openChat(id) {
  const c = chats.find((x) => x.id === id);
  if (!c) return;
  hideReview();
  currentId = id;
  $("empty").hidden = true;
  $("thread").hidden = false;
  dimSky(true);
  $("thread").innerHTML = "";
  $("threadtitle").textContent = c.title;
  c.messages.forEach((m) => { if (m.role === "user") addUser(m.text); else addAI(m); });
  renderConvos();
  closeMobile();
  scrollDown(false);
}

/* ---------------- sidebar ---------------- */
const closeMobile = () => $("shell").classList.remove("mobile-open");
$("menubtn").addEventListener("click", () => {
  if (matchMedia("(max-width: 860px)").matches) $("shell").classList.toggle("mobile-open");
  else $("shell").classList.toggle("collapsed");
});
$("collapse").addEventListener("click", () => {
  if (matchMedia("(max-width: 860px)").matches) closeMobile();
  else $("shell").classList.add("collapsed");
});
$("scrim").addEventListener("click", closeMobile);

/* Every section is the same chat asked a different question - there is no
   separate Money/Invoices page, so a click sends its prompt. */
const NAV = [
  ["Bank review", "M4 6h16M4 12h9M4 18h6M15 17l2 2 4-4", null],
  ["Money", "M3 7h18v10H3zM7 12h.01M17 12h.01M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z", "Show my cash position, burn rate, and recent transactions"],
  ["Invoices", "M7 3h10a1 1 0 0 1 1 1v16l-3-2-3 2-3-2-3 2V4a1 1 0 0 1 1-1zM9 8h6M9 12h6", "Show unpaid invoices and receivables aging"],
  ["Taxes &amp; GST", "M4 5h16v14H4zM8 3v4m8-4v4M4 11h16", "What's my GST position and upcoming filings?"],
  ["Investments", "M4 17 10 11l4 4 6-7M20 8v4h-4", "Show my investment portfolio"],
  ["Reports", "M5 21V9m7 12V3m7 18v-8", "Give me the full morning brief"],
];
$("navmenu").innerHTML = NAV.map(([name, d]) =>
  '<a href="#"><svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><path d="' + d + '"/></svg>' + name + "</a>"
).join("");
[...$("navmenu").querySelectorAll("a")].forEach((a, i) => {
  a.addEventListener("click", (e) => { e.preventDefault(); closeMobile(); if (NAV[i][2]) sendChat(NAV[i][2]); else showReview(); });
});

/* ---------------- bank review ----------------
   The statement's worklist. A line a rule or the model already has an
   account for arrives ticked, so most of a month is one press of "Confirm
   selected". A line held back for an unusual amount arrives unticked,
   because that one is a question. Each confirmation still goes through the
   log line by line, and a keyword is learned only when two agree. */
const REASONS = {
  suggested: ["Suggested by a rule", "rule"],
  model: ["Suggested by AI", "model"],
  unusual_amount: ["Unusual amount", "warn"],
  ambiguous: ["Rules disagree", "warn"],
  direction: ["Rule points the other way", "warn"],
  movement: ["Looks like a transfer", "warn"],
  put_back: ["Put back", "warn"],
  no_rule: ["New payee", ""],
};
const ACCOUNT_GROUPS = [["EXPENSE", "Expenses"], ["REVENUE", "Income"], ["ASSET", "Assets"], ["LIABILITY", "Liabilities"], ["EQUITY", "Equity"]];
let rvData = null;

function showReview() {
  $("empty").hidden = true;
  $("thread").hidden = true;
  $("review").hidden = false;
  $("rvnote").hidden = true;
  document.querySelector(".composer-wrap").hidden = true;
  $("scroll").classList.add("reviewing");
  $("threadtitle").textContent = "Bank review";
  currentId = null;
  renderConvos();
  closeMobile();
  dimSky(true);
  if (rvTimer && rvTimer.since === null && !document.hidden) rvTimer.since = performance.now();
  loadReview();
}

function hideReview() {
  if ($("review").hidden) return;
  pauseTimer();
  $("review").hidden = true;
  document.querySelector(".composer-wrap").hidden = false;
  $("scroll").classList.remove("reviewing");
}

const monthName = (m) => new Date(m + "-01T00:00:00").toLocaleDateString("en-IN", { month: "long", year: "numeric" });
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

async function loadReview() {
  let data;
  try { data = await j("/api/banking/review"); } catch { data = null; }
  if (!data || !Array.isArray(data.items)) { $("rvsummary").textContent = "The review queue could not be loaded. Try again in a moment."; return; }
  rvData = data;
  const waiting = data.items.length;
  const posted = (data.stats && data.stats.posted) || 0;
  $("rvsummary").innerHTML = (waiting ? "<b>" + plural(waiting, "line") + "</b> need you" : "Nothing waiting") +
    " · <b>" + posted + "</b> booked by themselves so far";

  const sel = $("rvmonth");
  const previous = sel.value;
  const months = data.months || [];
  sel.innerHTML = months.length
    ? months.map((m) => '<option value="' + esc(m) + '">' + esc(monthName(m)) + "</option>").join("")
    : '<option value="">No booked months yet</option>';
  if (months.includes(previous)) sel.value = previous;
  exportLinks();

  renderMetrics(data.monthly || []);
  $("rvbar").hidden = waiting === 0;
  $("rvlist").innerHTML = waiting
    ? data.items.map(rowHtml).join("")
    : '<div class="rv-empty">Every line is booked. Upload next month&#39;s statement when it arrives.</div>';
  syncBar();
  timerCheck(data.items);
  loadBooked();
}

function renderMetrics(monthly) {
  const m = monthly[0];
  if (!m || !m.lines) { $("rvmetrics").hidden = true; return; }
  const pct = Math.round((m.bookedItself / m.lines) * 100);
  const cells = [
    [m.lines, "lines in " + monthName(m.month)],
    [pct + "%", "booked themselves"],
    [m.confirmed, "confirmed by you"],
    [m.putBack, "put back as wrong"],
    [m.medianReviewMinutes === null ? "–" : m.medianReviewMinutes + " min", "to clear the list"],
  ];
  $("rvmetrics").innerHTML = cells.map((c) => '<div class="rv-metric"><b>' + esc(c[0]) + "</b><span>" + esc(c[1]) + "</span></div>").join("");
  $("rvmetrics").hidden = false;
}

async function loadBooked() {
  const m = $("rvmonth").value;
  $("rvbookedmonth").textContent = m ? monthName(m) : "this month";
  if (!m) { $("rvbookedlist").innerHTML = '<div class="rv-empty">Nothing is booked yet.</div>'; return; }
  let data;
  try { data = await j("/api/banking/booked?month=" + encodeURIComponent(m)); } catch { data = null; }
  if (!data || !Array.isArray(data.lines)) { $("rvbookedlist").innerHTML = '<div class="rv-empty">Booked lines could not be loaded.</div>'; return; }
  $("rvbookedlist").innerHTML = data.lines.length
    ? data.lines.map((b) =>
        '<div class="rv-brow" data-entry="' + esc(b.entryId) + '">' +
          '<span class="rv-meta">' + esc(b.date) + "</span>" +
          '<div><div class="rv-desc">' + esc(b.description) + '</div><div class="rv-meta"><span class="rv-tag ' + (b.by === "rule" ? "rule" : "") + '">' +
            (b.by === "rule" ? "Booked itself" : "Confirmed") + "</span></div></div>" +
          '<div class="rv-amt ' + (b.direction === "in" ? "in" : "out") + '">' + esc(b.amount) + "</div>" +
          "<span>" + esc(b.account.name) + "</span>" +
          '<button type="button" class="btn btn-ghost rv-putback">Put back</button>' +
        "</div>").join("")
    : '<div class="rv-empty">No bank lines are booked in this month.</div>';
}

$("rvbookedlist").addEventListener("click", async (e) => {
  const btn = e.target.closest(".rv-putback");
  if (!btn) return;
  const row = btn.closest(".rv-brow");
  btn.disabled = true;
  btn.textContent = "Putting back…";
  let res;
  try {
    res = await j("/api/banking/put-back", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entryId: row.dataset.entry }) });
  } catch {
    res = { ok: false, error: "The request did not reach the server. Nothing changed." };
  }
  if (!res.ok) {
    btn.disabled = false;
    btn.textContent = "Put back";
    return showNote(res.error, true);
  }
  await loadReview();
  showNote("Put back: the booking was reversed and the line is in the list above." +
    (res.withdrawnRule ? ' Paisa also forgot the keyword "' + res.withdrawnRule + '".' : ""), false);
});

/* Pilot timing. Only seconds the screen was actually visible count, from
   first seeing a non-empty list to emptying it; a tab left open over lunch
   would otherwise make every month look slow. */
let rvTimer = null;
function pauseTimer() {
  if (rvTimer && rvTimer.since !== null) { rvTimer.visibleMs += performance.now() - rvTimer.since; rvTimer.since = null; }
}
function timerCheck(items) {
  if (items.length && !rvTimer) {
    const latest = items.map((i) => i.date).sort().pop();
    rvTimer = { visibleMs: 0, since: document.hidden ? null : performance.now(), lines: items.length, month: latest.slice(0, 7) };
  } else if (!items.length && rvTimer) {
    pauseTimer();
    const t = rvTimer;
    rvTimer = null;
    const seconds = Math.round(t.visibleMs / 1000);
    if (seconds >= 1)
      j("/api/banking/review-session", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seconds, lines: t.lines, month: t.month }) }).catch(() => {});
  }
}
document.addEventListener("visibilitychange", () => {
  if (!rvTimer) return;
  if (document.hidden || $("review").hidden) pauseTimer();
  else if (rvTimer.since === null) rvTimer.since = performance.now();
});

function exportLinks() {
  const m = $("rvmonth").value;
  for (const [id, kind] of [["rvvouchers", "vouchers"], ["rvledgers", "ledgers"]]) {
    const a = $(id);
    if (m) { a.href = "/api/banking/export/tally?month=" + encodeURIComponent(m) + "&kind=" + kind; a.removeAttribute("aria-disabled"); }
    else { a.removeAttribute("href"); a.setAttribute("aria-disabled", "true"); }
  }
}
$("rvmonth").addEventListener("change", () => { exportLinks(); loadBooked(); });

function rowHtml(it) {
  const r = REASONS[it.suggestedBy === "model" ? "model" : it.reason] || REASONS.no_rule;
  const tag = r[0] +
    (it.usualAmount ? " (usually " + it.usualAmount.min + " to " + it.usualAmount.max + ")" : "") +
    (it.previousAccount ? " (was " + it.previousAccount.name + ")" : "");
  const out = it.direction === "out";
  const chosen = it.suggestedAccount ? it.suggestedAccount.id : "";
  const usable = rvData.accounts.filter((a) => (out ? a.type !== "REVENUE" : a.type !== "EXPENSE"));
  const options = '<option value="">Choose account…</option>' + ACCOUNT_GROUPS.map(([type, label]) => {
    const list = usable.filter((a) => a.type === type);
    return list.length
      ? '<optgroup label="' + label + '">' + list.map((a) =>
          '<option value="' + esc(a.id) + '"' + (a.id === chosen ? " selected" : "") + ">" + esc(a.name) + "</option>").join("") + "</optgroup>"
      : "";
  }).join("");
  const ticked = chosen && it.reason !== "unusual_amount";
  return '<div class="rv-row" data-ref="' + esc(it.reference) + '">' +
    '<input type="checkbox" class="rv-pick" aria-label="Select this line"' + (ticked ? " checked" : "") + (chosen ? "" : " disabled") + ">" +
    '<div><div class="rv-desc">' + esc(it.description) + "</div>" +
      '<div class="rv-meta"><span>' + esc(it.date) + '</span><span class="rv-tag ' + r[1] + '">' + esc(tag) + "</span></div></div>" +
    '<div class="rv-amt ' + (out ? "out" : "in") + '">' + esc(it.amount) + "</div>" +
    '<select class="rv-acct" aria-label="Account">' + options + "</select>" +
    '<label class="rv-kw-wrap">Learn keyword<input type="text" class="rv-kw" value="' + esc(it.suggestedKeyword || "") + '" placeholder="Leave empty to not learn"></label>' +
    "</div>";
}

function syncBar() {
  const picks = [...document.querySelectorAll("#rvlist .rv-pick")];
  const on = picks.filter((p) => p.checked).length;
  const able = picks.filter((p) => !p.disabled);
  $("rvconfirm").disabled = on === 0;
  $("rvconfirm").textContent = on ? "Confirm " + on + " selected" : "Confirm selected";
  $("rvall").checked = able.length > 0 && able.every((p) => p.checked);
  $("rvall").disabled = able.length === 0;
  $("rvalllabel").textContent = "Select all " + able.length + " with an account";
}

function showNote(text, warn) {
  const n = $("rvnote");
  n.textContent = text;
  n.classList.toggle("warn", !!warn);
  n.hidden = false;
}

$("rvlist").addEventListener("change", (e) => {
  const row = e.target.closest(".rv-row");
  if (!row) return;
  if (e.target.classList.contains("rv-acct")) {
    const pick = row.querySelector(".rv-pick");
    pick.disabled = !e.target.value;
    pick.checked = !!e.target.value;
  }
  syncBar();
});

$("rvall").addEventListener("change", (e) => {
  document.querySelectorAll("#rvlist .rv-pick").forEach((p) => { if (!p.disabled) p.checked = e.target.checked; });
  syncBar();
});

$("rvconfirm").addEventListener("click", async () => {
  const rows = [...document.querySelectorAll("#rvlist .rv-row")].filter((row) => row.querySelector(".rv-pick").checked);
  if (!rows.length) return;
  const items = rows.map((row) => ({
    reference: row.dataset.ref,
    accountId: row.querySelector(".rv-acct").value,
    keyword: row.querySelector(".rv-kw").value.trim(),
  }));
  $("rvconfirm").disabled = true;
  $("rvconfirm").textContent = "Booking…";
  let res;
  try {
    res = await j("/api/banking/confirm-many", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ items }) });
  } catch {
    res = { error: "The request did not reach the server. Nothing was booked." };
  }
  await loadReview();
  if (res.error) return showNote(res.error, true);
  const failed = res.failed || [];
  let note = "Booked " + plural(res.booked || 0, "line") + ".";
  if (res.learned) note += " Learned " + plural(res.learned, "keyword") + ", so those payees book themselves next time.";
  if (failed.length) note += " " + plural(failed.length, "line") + " could not be booked: " + failed.map((f) => f.error).join("; ");
  showNote(note, failed.length > 0);
});

$("rvupload").addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("rvfile").click(); }
});
$("rvfile").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  e.target.value = "";
  showNote("Reading " + file.name + "…", false);
  let res;
  try {
    res = await j("/api/banking/import", { method: "POST", headers: { "Content-Type": "text/csv" }, body: await file.text() });
  } catch {
    return showNote("The upload did not reach the server. Nothing was imported.", true);
  }
  if (!res.ok) return showNote("Could not read " + file.name + ": " + res.error, true);
  await loadReview();
  const parts = [plural(res.read, "line") + " read", res.posted + " booked by themselves", res.needsReview + " need you"];
  if (res.duplicates) parts.push(res.duplicates + " already imported");
  if (res.modelSuggested) parts.push(res.modelSuggested + " with an AI suggestion");
  let msg = file.name + ": " + parts.join(" · ") + ".";
  const rejected = (res.rejected || []).length;
  if (!res.dateConventionProven) msg += " No date in this file settles day-first or month-first, so it was read day-first. Check one date.";
  if (rejected) msg += " " + plural(rejected, "row") + " could not be read and " + (rejected === 1 ? "was" : "were") + " not imported.";
  showNote(msg, !res.dateConventionProven || rejected > 0);
});

$("thread").addEventListener("click", (e) => { if (e.target.closest(".rv-open")) showReview(); });

$("dateline").textContent = new Date("${asOf}T00:00:00")
  .toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long" });

/* ---------------- identity ---------------- */
const initials = (name) => name.trim().split(/\\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";

async function loadIdentity() {
  const res = await fetch("/api/me");
  if (!res.ok) {
    $("profile").innerHTML =
      '<a href="/login?next=%2Fapp"><div class="avatar guest">→</div>' +
      '<div class="who"><b>Sign in</b><span>You are viewing demo books</span></div></a>';
    $("authpill").innerHTML =
      '<div class="auth-actions">' +
        '<a class="auth-door ghost" href="/login?next=%2Fapp">Sign in</a>' +
        '<a class="auth-door solid" href="/signup?next=%2Fapp">Sign up</a>' +
      "</div>";
    return;
  }
  const me = await res.json();
  const name = me.user.displayName || me.user.email;
  $("profile").innerHTML =
    '<div class="who-row"><div class="avatar">' + esc(initials(name)) + "</div>" +
    '<div class="who"><b>' + esc(name) + "</b><span>" + esc(me.workspace) + "</span></div></div>";
  $("authpill").innerHTML =
    '<button class="auth-btn" id="authBtn" type="button" aria-haspopup="menu" aria-expanded="false">' +
      '<span class="avatar-sm">' + esc(initials(name)) + "</span></button>" +
    '<div class="auth-menu" id="authMenu" hidden role="menu">' +
      '<div class="auth-head"><b>' + esc(name) + "</b><span>" + esc(me.user.email || me.workspace) + "</span></div>" +
      (me.workspaces.length > 1
        ? '<div class="auth-label">Companies</div>' +
          me.workspaces.map((w) =>
            '<button class="auth-item' + (w.orgId === me.orgId ? ' current" aria-current="true"' : '"') +
            ' role="menuitem" type="button" data-org="' + esc(w.orgId) + '">' + esc(w.name) +
            '<span class="auth-role">' + esc(w.role) + "</span></button>"
          ).join("") +
          '<div class="auth-sep"></div>'
        : "") +
      '<a class="auth-item" role="menuitem" href="/console">Console</a>' +
      '<button class="auth-item danger" role="menuitem" id="authOut" type="button">Sign out</button>' +
    "</div>";
  const menu = $("authMenu"), btn = $("authBtn");
  const setOpen = (open) => { menu.hidden = !open; btn.setAttribute("aria-expanded", open ? "true" : "false"); };
  btn.addEventListener("click", (e) => { e.stopPropagation(); setOpen(menu.hidden); });
  menu.addEventListener("click", (e) => e.stopPropagation());
  document.addEventListener("click", () => setOpen(false));
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") setOpen(false); });
  $("authOut").addEventListener("click", () => {
    fetch("/api/logout", { method: "POST" }).finally(() => { location.href = "/login"; });
  });
  // Switching re-issues the session for the other company, then reloads so
  // every screen reads that company's books rather than a mix of both.
  menu.querySelectorAll("button[data-org]").forEach((b) => {
    b.addEventListener("click", async () => {
      if (b.dataset.org === me.orgId) return setOpen(false);
      b.disabled = true;
      const res = await fetch("/api/workspace/switch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orgId: b.dataset.org }),
      });
      if (res.ok) location.reload();
      else b.disabled = false;
    });
  });
}

/* ---------------- suggestions ---------------- */
const SUGGESTIONS = [
  "How long can we survive?",
  "Show unpaid invoices",
  "Prepare GST",
  "What subscriptions should I cancel?",
  "Why did profit change last month?",
];
$("suggest").innerHTML = SUGGESTIONS.map((s) => "<button type='button'>" + esc(s) + "</button>").join("");
$("suggest").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") sendChat(e.target.textContent); });

/* ---------------- statement import ----------------
   The result is written into the thread rather than into a toast, because
   what came back is a set of facts about the person's books — how many lines
   were read, what could not be read and why — and those belong somewhere
   they can scroll back to and ask about. */
$("stmtfile").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  e.target.value = ""; // so choosing the same file twice still fires

  const label = $("importer");
  label.classList.add("busy");
  $("empty").hidden = true;
  $("thread").hidden = false;
  dimSky(true);

  let c = current();
  if (!c) {
    c = { id: String(Date.now()) + Math.random().toString(36).slice(2, 7), title: "Statement import", messages: [] };
    chats.unshift(c);
    currentId = c.id;
    $("threadtitle").textContent = c.title;
    renderConvos();
  }

  addUser("Import " + file.name);
  c.messages.push({ role: "user", text: "Import " + file.name });
  addThinking();
  scrollDown();

  try {
    const res = await fetch("/api/banking/import", {
      method: "POST",
      headers: { "Content-Type": "text/csv" },
      body: await file.text(),
    }).then((r) => r.json());

    let text;
    if (!res.ok) {
      text = "I could not read that file.\\n\\n" + res.error;
    } else {
      const lines = [];
      lines.push("**" + res.read + " transaction" + (res.read === 1 ? "" : "s") + " read** from " + file.name + ".");
      lines.push("");
      lines.push("- Posted automatically: " + res.posted + " (a rule you taught matched)");
      lines.push("- Waiting for your review: " + res.needsReview);
      lines.push("- Already seen, skipped: " + res.duplicates);
      // An assumption about dates is the one thing here worth interrupting for.
      if (!res.dateConventionProven)
        lines.push("\\n> No date in this file settles day-first or month-first, so I read it day-first, the Indian convention. Check one date before you rely on this.");
      if (res.rejected && res.rejected.length) {
        lines.push("\\n**" + res.rejected.length + " row" + (res.rejected.length === 1 ? "" : "s") + " I would not import**, rather than guess:");
        lines.push("");
        lines.push("| Line | Why |");
        lines.push("|---|---|");
        for (const r of res.rejected.slice(0, 12)) lines.push("| " + r.line + " | " + r.reason + " |");
        if (res.rejected.length > 12) lines.push("\\n…and " + (res.rejected.length - 12) + " more.");
      }
      text = lines.join("\\n");
    }
    const msg = { role: "assistant", text };
    $("pending").remove();
    addAI(msg);
    // The lines waiting are a worklist, not more chat, so the way to them is a button.
    if (res.ok && res.needsReview > 0)
      $("thread").lastElementChild.querySelector(".body").insertAdjacentHTML("beforeend",
        '<button type="button" class="btn btn-primary rv-open">Review ' + plural(res.needsReview, "line") + "</button>");
    c.messages.push(msg);
    saveChats();
  } catch {
    const p = $("pending");
    if (p) p.remove();
    addAI({ role: "assistant", text: "The upload did not reach the engine — nothing was imported." });
  }
  label.classList.remove("busy");
  scrollDown();
});

/* ---------------- thread rendering ---------------- */
// A CSS scroll-behavior rule cannot override an explicit behavior passed to
// scrollTo, so the reduced-motion preference is read here rather than assumed.
const noMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const scrollDown = (smooth = true) => {
  const el = $("scroll");
  el.scrollTo({ top: el.scrollHeight, behavior: smooth && !noMotion() ? "smooth" : "auto" });
};

function addUser(text) {
  $("thread").insertAdjacentHTML("beforeend",
    '<div class="turn user"><div class="body">' + esc(text) + "</div></div>");
}

const COPY_ICON = '<svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
const REDO_ICON = '<svg viewBox="0 0 24 24" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>';

function actionCards(actions) {
  if (!actions || !actions.length) return "";
  return actions.map((a) =>
    '<div class="act" data-id="' + esc(a.id) + '">' +
    '<span class="kind">' + esc(a.kind.replace(/_/g, " ")) + " · needs your approval</span>" +
    '<div class="what">' + esc(a.summary) + "</div>" +
    '<div class="row"><button data-do="approve">Approve</button><button data-do="dismiss">Dismiss</button></div></div>'
  ).join("");
}

function addAI(m) {
  const tools = m.tools && m.tools.length
    ? '<span class="tools">Verified against: ' + esc(m.tools.join(", ")) + "</span>" : "";
  const unverified = m.verified === false
    ? '<div class="badge-unverified">Not fully verified against the ledger</div>' : "";
  $("thread").insertAdjacentHTML("beforeend",
    '<div class="turn ai"><img class="mark" src="/logo.png" alt="Paisa"><div class="body">' +
      '<div class="answer">' + md(m.text) + "</div>" +
      actionCards(m.actions) + unverified + tools +
      '<div class="msgbar"><button data-copy type="button">' + COPY_ICON + "<span>Copy</span></button>" +
      '<button data-redo type="button">' + REDO_ICON + "<span>Try again</span></button></div>" +
    "</div></div>");
}

function addThinking() {
  $("thread").insertAdjacentHTML("beforeend",
    '<div class="turn ai" id="pending"><img class="mark" src="/logo.png" alt="Paisa"><div class="body">' +
    '<div class="thinking">Checking the ledger<span class="dots"><i></i><i></i><i></i></span></div></div></div>');
}

/* Copy, retry, and approvals are delegated so messages rendered later work. */
$("thread").addEventListener("click", async (e) => {
  const copyCode = e.target.closest(".cb-copy");
  if (copyCode) {
    const code = copyCode.closest(".codeblock").querySelector("code").textContent;
    navigator.clipboard.writeText(code).then(() => {
      copyCode.textContent = "Copied";
      setTimeout(() => { copyCode.textContent = "Copy"; }, 1400);
    });
    return;
  }

  const copy = e.target.closest("button[data-copy]");
  if (copy) {
    const label = copy.querySelector("span");
    navigator.clipboard.writeText(copy.closest(".body").querySelector(".answer").innerText).then(() => {
      const bar = copy.closest(".msgbar");
      bar.classList.add("stuck");
      label.textContent = "Copied";
      setTimeout(() => { label.textContent = "Copy"; bar.classList.remove("stuck"); }, 1400);
    });
    return;
  }

  const redo = e.target.closest("button[data-redo]");
  if (redo) {
    const c = current();
    if (!c) return;
    // Drop this answer and the question that produced it, then ask again.
    const turn = redo.closest(".turn");
    let lastUser = null;
    for (let i = c.messages.length - 1; i >= 0; i--) {
      if (c.messages[i].role === "user") { lastUser = c.messages[i].text; c.messages.splice(i); break; }
    }
    if (!lastUser) return;
    const prev = turn.previousElementSibling;
    turn.remove();
    if (prev && prev.classList.contains("user")) prev.remove();
    saveChats();
    sendChat(lastUser);
    return;
  }

  const btn = e.target.closest(".act button[data-do]");
  if (!btn) return;
  const card = btn.closest(".act");
  const row = card.querySelector(".row");
  card.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    const out = await j("/api/actions/" + encodeURIComponent(card.dataset.id) + "/" + btn.dataset.do, { method: "POST" });
    if (!out.ok) throw new Error(out.error || "refused");
    row.outerHTML = '<div class="done">' +
      (btn.dataset.do === "approve" ? "Approved — " + esc(out.result || "done") : "Dismissed. Nothing was posted.") + "</div>";
  } catch {
    row.outerHTML = '<div class="done">That did not go through — nothing was posted.</div>';
  }
});

/* ---------------- composer ---------------- */
const box = $("chatbox"), sendbtn = $("sendbtn");
const SEND_ICON = sendbtn.innerHTML;
const STOP_ICON = '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>';

function autosize() {
  box.style.height = "auto";
  box.style.height = Math.min(box.scrollHeight, 200) + "px";
}
box.addEventListener("input", () => { autosize(); if (!busy) sendbtn.disabled = !box.value.trim(); });
box.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("chatform").requestSubmit(); }
});
$("chatform").addEventListener("submit", (e) => {
  e.preventDefault();
  if (busy) { if (controller) controller.abort(); return; }
  const v = box.value.trim();
  if (!v) return;
  box.value = ""; autosize(); sendbtn.disabled = true;
  sendChat(v);
});

/* ---------------- asking ---------------- */
const HISTORY_TURNS = 12;
let busy = false, controller = null;

function setBusy(on) {
  busy = on;
  sendbtn.disabled = on ? false : !box.value.trim();
  sendbtn.classList.toggle("stop", on);
  sendbtn.innerHTML = on ? STOP_ICON : SEND_ICON;
  sendbtn.setAttribute("aria-label", on ? "Stop" : "Send");
}

async function sendChat(text) {
  if (busy) return;
  hideReview();

  let c = current();
  if (!c) {
    c = { id: String(Date.now()) + Math.random().toString(36).slice(2, 7), title: titleFrom(text), messages: [] };
    chats.unshift(c);
    currentId = c.id;
    $("threadtitle").textContent = c.title;
  }
  $("empty").hidden = true;
  $("thread").hidden = false;
  dimSky(true);
  renderConvos();

  addUser(text);
  c.messages.push({ role: "user", text });
  saveChats();
  addThinking();
  scrollDown();
  setBusy(true);

  controller = new AbortController();
  try {
    // Only completed turns become context: a failed request would otherwise
    // feed the model its own error message back as history. The turn just
    // pushed is dropped, because it is sent as the message field.
    const history = c.messages
      .slice(-HISTORY_TURNS - 1)
      .slice(0, -1)
      .map((m) => ({ role: m.role, text: m.text }));

    const res = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: text, history }),
      signal: controller.signal,
    }).then((r) => r.json());

    const msg = { role: "assistant", text: res.answer, tools: res.tools, actions: res.actions, verified: res.verified };
    $("pending").remove();
    addAI(msg);
    c.messages.push(msg);
    saveChats();
  } catch (err) {
    const p = $("pending");
    if (p) p.remove();
    const stopped = err && err.name === "AbortError";
    addAI({ role: "assistant", text: stopped ? "_Stopped._" : "Something went wrong reaching the engine — try again." });
  }
  setBusy(false);
  controller = null;
  scrollDown();
}

loadChats(); renderConvos(); autosize();
loadIdentity();
</script>
</body>
</html>`;

/* ------------------------------------------------------------------ */
/* HTTP server                                                          */
/* ------------------------------------------------------------------ */

const jsonSafe = (v) => JSON.parse(JSON.stringify(v, (_k, val) => (typeof val === "bigint" ? val.toString() : val)));

/* ------------------------------------------------------------------ */
/* Conversation memory                                                  */
/* ------------------------------------------------------------------ */

/** Turns kept per request — enough to follow a thread, bounded for cost. */
const HISTORY_TURNS = 12;
/** Per-turn character cap, so one request cannot arrive enormous. */
const HISTORY_CHARS = 4000;
/** Leaves room inside the 60s function limit to still send a reply. */
const CHAT_DEADLINE_MS = 48_000;

/**
 * The browser holds the conversation and returns it each turn, because the
 * handler is stateless. That means the history is caller-supplied and cannot
 * be trusted, so it is bounded here rather than taken as given.
 *
 * It does not need to be trusted for correctness: verifyNarration only
 * accepts figures traceable to tool outputs from the current turn, so a
 * fabricated history still cannot put a number into an answer. What it can
 * do is waste context and cost, which is what these caps are for.
 */
/**
 * Which books this request is about.
 *
 * A signed-in caller gets the real, shared runtime. Anyone else gets a demo
 * runtime of their own, keyed by a cookie, so a visitor can approve, edit and
 * categorise without changing what the next visitor sees. The cookie is set
 * on first contact and is not a credential — it names a sandbox, nothing more.
 */
const DEMO_COOKIE = "paisa_demo";

const setDemoCookie = (req, res, id) => {
  res.setHeader("Set-Cookie",
    `${DEMO_COOKIE}=${id}; Path=/; Max-Age=1800; SameSite=Lax; HttpOnly${isSecure(req) ? "; Secure" : ""}`);
};

/**
 * Name the visitor's sandbox on the page response, before the page's own
 * fetches go out.
 *
 * A dashboard paints from half a dozen parallel requests. If the cookie is
 * only set on whichever of them is served first, the others arrive without
 * one and each mint a runtime of their own — six sets of books per visitor,
 * five of them orphaned, and a write that may not land in the one the next
 * read comes from.
 */
const RAW_VIEWS = new Set(["/journal", "/trial-balance", "/balance-sheet", "/profit-and-loss", "/audit"]);

/**
 * The dashboards are for customers, and for visitors who asked to see them.
 *
 * A finance product that shows a ledger to whoever types the URL has to
 * explain that to every buyer who asks how their books are protected, and
 * "those were fake books" is a worse answer than not having shown them. So
 * typing `/console` still lands on the sign-in page: the console is not what
 * this site hands a stranger who guessed a path.
 *
 * `/try` is the door instead. It mints the visitor a sandbox and sends them
 * in carrying its cookie, so the console opens for someone who asked for the
 * demo and stays shut for someone who did not. What they then see is their
 * own runtime, never the real books — that separation is `resolveBooks`, and
 * it is unchanged by opening this door.
 */
const requireSession = (req, res, path) => {
  if (currentSession(req)) return false;
  // Came through /try: not signed in, and `resolveBooks` will hand them a
  // sandbox rather than the real books, but they did ask for the demo.
  if (isDemoId(parseCookies(req.headers.cookie)[DEMO_COOKIE])) return false;
  res.statusCode = 302;
  // Come back to where they were headed once they are signed in, rather than
  // dropping them on a dashboard they did not ask for.
  res.setHeader("Location", `/login?next=${encodeURIComponent(path)}`);
  res.end();
  return true;
};

/**
 * Who is calling, with their authority looked up rather than trusted.
 *
 * The session cookie says who you are and which workspace you are looking
 * at; the role comes from the directory on every request. One answer, used
 * by the read routes and by the write gate, so the two cannot disagree about
 * what a caller is allowed to do.
 */
const authorizeRequest = (req) => {
  const claims = currentSession(req);
  if (!claims) return null;
  const account = accounts.get(claims.userId);
  if (!account) return null;
  try {
    return { account, access: members.authorize(claims.userId, claims.orgId) };
  } catch {
    return null;
  }
};

/**
 * The dates a set of books is read at.
 *
 * The seeded demo company — a visitor's sandbox, and the founding workspace
 * this deployment boots with — lives in the seed's July 2026 and closes June.
 * A real company lives today, reports from the start of its financial year,
 * and closes its last completed month.
 */
const DEMO_DATES = { asOf: AS_OF, periodFrom: PERIOD_FROM, closePeriod: CLOSE_PERIOD };

const datesFor = (today) => ({
  asOf: today,
  periodFrom: financialYearStart(today),
  closePeriod: prevPeriod(periodOf(today)),
});

const resolveBooks = async (req, res) => {
  const me = authorizeRequest(req);
  if (me) {
    // Everything a signed-in person does is recorded under their own address.
    // It used to be recorded under "adarsh" and approved under "priya" — the
    // demo's two personas — for every user of every company, so the audit
    // trail could not say who approved anything, and segregation of duties
    // was satisfied by two names that were never two people.
    const actor = me.account.email;
    if (me.access.orgId === org.orgId) {
      const exec = async (type, payload, as = actor) => (await runtime.execute(type, payload, as)).result;
      return { org, erp, exec, actor, access: me.access, demo: false, dates: DEMO_DATES };
    }

    // Any other workspace is a company's own books, rebuilt from its own
    // stream of the log. Every signed-in member used to be handed the
    // founding company's ledger here, whichever company they belonged to.
    const meta = directory.workspace(me.access.orgId);
    const today = indiaBusinessDate();
    const books = await workspaceRuntime(me.access.orgId, {
      name: meta?.name ?? me.access.orgId,
      firstPeriod: meta?.firstPeriod ?? firstPeriodFor(today),
    });
    const exec = async (type, payload, as = actor) => (await books.execute(type, payload, as)).result;
    return { org: books.org, erp: books.erp, exec, actor, access: me.access, demo: false, dates: datesFor(today) };
  }

  const cookies = parseCookies(req.headers.cookie);
  let id = cookies[DEMO_COOKIE];
  if (!isDemoId(id)) {
    id = newDemoId();
    setDemoCookie(req, res, id);
  }
  const session = await demoRuntime(id);
  // A visitor's sandbox travels the same command path as the real books, so
  // a route cannot accidentally work one way signed in and another way out.
  // Synced before every write, so an action taken on another instance is
  // applied here first and the two land in the log in the order they happened.
  const exec = async (type, payload, actor = ACTOR) => {
    await session.runtime.sync();
    return (await session.runtime.execute(type, payload, actor)).result;
  };
  // A visitor's sandbox keeps the demo's personas: its seeded bills were
  // recorded by one of them and are approved by the other.
  return { org: session.org, erp: session.erp, exec, actor: CONTROLLER, access: null, demo: true, dates: DEMO_DATES };
};

/**
 * The books a mutating route may write to, or the refusal it must send.
 *
 * Anonymous callers are not turned away — they get their own demo runtime, so
 * the product stays fully clickable without an account — but nothing they do
 * reaches the real books. A signed-in caller must actually hold the
 * permission the route needs; holding a session is not authority.
 */
const booksForWrite = async (req, res, permission) => {
  const books = await resolveBooks(req, res);
  if (!books.demo && !books.access.permissions.has(permission))
    return {
      refusal: {
        code: 403,
        body: { ok: false, error: `Your role (${books.access.role}) cannot ${permission.replace(/_/g, " ")}` },
      },
    };
  return { books };
};

const sanitizeHistory = (raw) => {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t) => t && (t.role === "user" || t.role === "assistant") && typeof t.text === "string")
    .slice(-HISTORY_TURNS)
    .map((t) => ({ role: t.role, text: t.text.slice(0, HISTORY_CHARS) }));
};

/** A statement is the largest thing anyone posts here; JSON bodies are tiny. */
const MAX_STATEMENT_BYTES = 2 * 1024 * 1024;

/**
 * Read a request body, bounded and decoded once.
 *
 * Chunks are kept as buffers and joined before decoding. Appending each chunk
 * to a string decodes it on its own, which splits any multi-byte character
 * that straddles a chunk boundary — a rupee sign or a Devanagari name in an
 * uploaded statement would arrive corrupted, and only for large files.
 *
 * The cap is enforced while reading rather than after: a route that checks
 * the length afterwards has already held the whole body in memory.
 */
const readBody = (req, limit = MAX_STATEMENT_BYTES) =>
  new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    req.on("data", (c) => {
      // A stream may hand over strings rather than buffers, and Buffer.concat
      // takes only buffers. Normalising here also makes `size` a byte count
      // rather than a character count, which is what the cap means.
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      // null, not "": the caller must be able to tell a body that was too
      // large from one that was empty, and say so.
      if (size > limit) { req.destroy(); return finish(null); }
      chunks.push(buf);
    });
    req.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => finish(""));
  });

export const handle = async (req, res) => {
  await ready;
  await directoryReady;
  await authReady;
  // Who may do what, as of at most a second ago on this instance.
  await directory.freshen();
  const path = (req.url ?? "/").split("?")[0];
  const send = (code, body, type = "application/json") => {
    res.statusCode = code;
    res.setHeader("Content-Type", `${type}; charset=utf-8`);
    res.end(type === "application/json" ? JSON.stringify(jsonSafe(body), null, 2) : body);
  };

  /*
   * One host, before anything else runs.
   *
   * The site answers on the apex, on www and on a vercel.app subdomain, all
   * 200, all identical. Three copies of a page compete in an index and the
   * canonical tag only suggests a winner; a 301 decides it. Path and query
   * are preserved, because a redirect that drops them sends every deep link
   * to the home page and discards the ranking it was meant to consolidate.
   *
   * Safe methods only: 301-ing a POST would turn a form submission into a
   * GET and lose the body.
   */
  const host = req.headers["x-forwarded-host"] ?? req.headers.host;
  if (req.method === "GET" || req.method === "HEAD") {
    const target = canonicalRedirect(host, req.url);
    if (target) {
      res.statusCode = 301;
      res.setHeader("Location", target);
      res.setHeader("Cache-Control", "public, max-age=3600");
      return res.end();
    }
  }
  // Belt as well as braces: a preview deployment or a host that has not been
  // recrawled yet must not be indexed while the 301 propagates.
  if (!isCanonicalHost(host)) res.setHeader("X-Robots-Tag", "noindex");

  try {
    if (req.method === "GET") {
      if (path === "/mobile") {
        res.writeHead(302, { Location: "/mobile/" });
        return res.end();
      }
      if (path.startsWith("/mobile/")) {
        const file = path.slice("/mobile/".length) || "index.html";
        const assets = {
          "index.html": "text/html", "books.html": "text/html", "sw.js": "text/javascript",
          "desk.js": "text/javascript", "desk-worker.js": "text/javascript", "desk-tools.js": "text/javascript", "desk.css": "text/css",
          "agent.js": "text/javascript", "language-model.js": "text/javascript",
          "model-worker.js": "text/javascript", "intent-match.js": "text/javascript", "intent-vectors.json": "application/json",
          "ml/transformers.min.js": "text/javascript",
          "ml/ort-wasm-simd-threaded.jsep.mjs": "text/javascript",
          "ml/ort-wasm-simd-threaded.jsep.wasm": "application/wasm",
          "mobile.js": "text/javascript", "workspace.js": "text/javascript",
          "InstrumentSerif-Regular.ttf": "font/ttf", "InstrumentSerif-Italic.ttf": "font/ttf", "OFL.txt": "text/plain",
          "money.js": "text/javascript", "finance.js": "text/javascript",
          "bank-import.js": "text/javascript", "mobile.css": "text/css",
          "workspace.css": "text/css", "manifest.webmanifest": "application/manifest+json",
          "icon-192.png": "image/png", "icon-512.png": "image/png",
        };
        if (!Object.hasOwn(assets, file)) return send(404, { error: "Unknown mobile asset" });
        const body = await readFile(new URL("../public/mobile/" + file, import.meta.url));
        res.setHeader("Content-Type", assets[file]);
        res.setHeader("Cache-Control", "no-cache");
        return res.end(body);
      }
      if (path === "/personal" || path === "/personal/") {
        const page = await readFile(new URL("../public/personal/index.html", import.meta.url), "utf8");
        res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
        return send(200, page, "text/html");
      }
      const personalAssets = {
        "/personal/agent.js": [new URL("../public/personal/agent.js", import.meta.url), "text/javascript"],
        "/personal/language-model.js": [new URL("../public/personal/language-model.js", import.meta.url), "text/javascript"],
        "/personal/workspace.css": [new URL("../public/personal/workspace.css", import.meta.url), "text/css"],
        "/personal/workspace.js": [new URL("../public/personal/workspace.js", import.meta.url), "text/javascript"],
        "/personal/finance.js": [new URL("../public/personal/finance.js", import.meta.url), "text/javascript"],
        "/personal/money.js": [new URL("../dist/src/money.js", import.meta.url), "text/javascript"],
        "/personal/bank-import.js": [new URL("../dist/src/bank-import.js", import.meta.url), "text/javascript"],
      };
      if (Object.hasOwn(personalAssets, path)) {
        const [file, type] = personalAssets[path];
        return send(200, await readFile(file, "utf8"), type);
      }
    }

    /* Two doors, one page. /signup is not a second implementation of the
       form — it is the same page in its other mode, so the two halves cannot
       drift apart and a visitor can swap between them without losing where
       they were headed. */
    if (path === "/login" || path === "/signup") {
      const query = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const next = safeNext(query.get("next"));
      if (currentSession(req)) {
        res.statusCode = 302;
        // Already signed in: go where they were headed, not to the marketing
        // page they have plainly already read.
        res.setHeader("Location", next);
        return res.end();
      }
      const mode = path === "/signup" ? "signup" : "signin";
      return send(
        200,
        loginPage(query.get("error"), next, { google: googleEnabled(), signup: openSignup(), mode }),
        "text/html"
      );
    }

    if (path === "/api/login" && req.method === "POST") {
      const { email, password } = JSON.parse((await readBody(req)) || "{}");
      const address = String(email ?? "");
      const ip = callerIp(req);

      // Asked before the password is verified, so a locked-out caller does not
      // even spend the server's scrypt work. An address with no account is
      // throttled exactly like one with an account — a 429 that appeared only
      // for real users would be the membership check the next comment exists
      // to prevent.
      const gate = await signInThrottle.check(address, ip);
      if (!gate.allowed) return tooManyAttempts(res, send, gate.retryAfterSeconds);

      let account = await accounts.authenticate(address, String(password ?? ""));
      // They may have signed up on another instance a moment ago. Looking
      // again costs a second password check on every failure alike, wrong
      // password or unknown address, so the retry does not become a timing
      // difference that reveals which addresses have accounts.
      if (!account) {
        await directory.sync();
        account = await accounts.authenticate(address, String(password ?? ""));
      }
      // One message for both halves. "No account with that email" is a free
      // membership check for anyone holding a list of addresses, which for a
      // finance product is a list of who banks with you.
      if (!account) {
        await signInThrottle.fail(address, ip);
        return send(401, { error: "Invalid email or password" });
      }

      const workspaces = members.listUser(account.userId);
      // Not a failed guess — the password was right — so this does not count
      // against them. Throttling it would lock a correctly-typed password out
      // over a membership problem only an owner can fix.
      if (!workspaces.length) return send(403, { error: "Your account is not a member of any workspace." });

      await signInThrottle.succeed(address, ip);
      const token = issueSession(account.userId, workspaces[0].orgId, requireSessionSecret());
      res.setHeader("Set-Cookie", sessionCookie(token, isSecure(req)));
      return send(200, { ok: true, orgId: workspaces[0].orgId });
    }

    /* ---- Google sign-in, via Supabase ----

       Three steps, because an OAuth redirect cannot carry a server secret
       and a URL fragment never reaches the server:

         /auth/google      → remember where they were headed, hand them to
                             Supabase
         /auth/callback    → the fragment lands in the browser; a script
                             posts the token back
         /api/auth/google  → verify the token, become a Paisa session       */

    if (path === "/auth/google") {
      const config = googleConfig();
      if (!config) return send(404, { error: "Google sign-in is not configured" });
      // Where they were going travels in a cookie, not in redirect_to —
      // Supabase matches that against an allow-list. Short-lived: it is a
      // breadcrumb for one round trip, not a session.
      const next = safeNext(new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("next"));
      res.setHeader("Set-Cookie",
        `${NEXT_COOKIE}=${encodeURIComponent(next)}; Path=/; Max-Age=600; SameSite=Lax; HttpOnly${isSecure(req) ? "; Secure" : ""}`);
      res.statusCode = 302;
      res.setHeader("Location", authorizeUrl(config, originOf(req, isSecure(req))));
      res.end();
      return;
    }

    if (path === "/auth/callback") return send(200, callbackPage(), "text/html");

    if (path === "/api/auth/google" && req.method === "POST") {
      const config = googleConfig();
      if (!config) return send(404, { error: "Google sign-in is not configured" });

      const ip = callerIp(req);
      // Verifying a token is an HMAC, not scrypt, so this is cheap to attempt
      // — but a forged token is still a guess, and a source that keeps sending
      // them should slow down. Counted under a fixed name rather than a real
      // address: nobody's email is known until the token verifies, and
      // charging a stranger's failures to a real account is how the counter
      // would become a way to lock someone out.
      const GOOGLE_BUCKET = "oauth:google";
      const gate = await signInThrottle.check(GOOGLE_BUCKET, ip);
      if (!gate.allowed) return tooManyAttempts(res, send, gate.retryAfterSeconds);

      const { token } = JSON.parse((await readBody(req)) || "{}");
      let identity;
      try {
        identity = identityFromToken(String(token ?? ""), {
          jwtSecret: config.jwtSecret,
          issuer: config.issuer,
        });
      } catch (err) {
        // Every rejection reason here is a forged or stale token, and none of
        // them is the visitor's to fix. One message, logged server-side.
        if (err instanceof SupabaseAuthError) console.error(`[paisa] google sign-in rejected: ${err.message}`);
        await signInThrottle.fail(GOOGLE_BUCKET, ip);
        return send(401, { error: "That Google sign-in could not be verified. Try again." });
      }

      let account = accounts.findByEmail(identity.email);
      if (!account) {
        await directory.sync();
        account = accounts.findByEmail(identity.email);
      }
      // Unlike the password route, this one may say the address is unknown.
      // Supabase has already proved the caller controls it, so naming it
      // leaks nothing they could not learn by reading their own inbox — and
      // "no account" is the one thing that tells them what to do next.
      if (!account)
        return send(403, { error: `No Paisa account for ${identity.email}. Ask an owner to invite you.` });

      const workspaces = members.listUser(account.userId);
      if (!workspaces.length) return send(403, { error: "Your account is not a member of any workspace." });

      await signInThrottle.succeed(GOOGLE_BUCKET, ip);
      const cookies = parseCookies(req.headers.cookie);
      const next = safeNext(decodeURIComponent(cookies[NEXT_COOKIE] ?? ""));
      const session = issueSession(account.userId, workspaces[0].orgId, requireSessionSecret());
      res.setHeader("Set-Cookie", [
        sessionCookie(session, isSecure(req)),
        `${NEXT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly${isSecure(req) ? "; Secure" : ""}`,
      ]);
      return send(200, { ok: true, orgId: workspaces[0].orgId, next });
    }

    if (path === "/api/register" && req.method === "POST") {
      // Closed unless deliberately opened: a B2B ledger is not something
      // strangers should be able to create an account on.
      if (!openSignup()) return send(404, { error: "Not found" });
      const { email, password, name, company } = JSON.parse((await readBody(req)) || "{}");
      try {
        const account = await directory.register(String(email ?? ""), String(password ?? ""), name);

        /* Every new account founds its own company, with its own empty books,
           and owns it — an account with no workspace is one /api/login
           refuses, so this happens in the same request.

           It used to seat the newcomer as a viewer on the founding workspace,
           which gave anyone who signed up read access to that company's
           ledger and no way to keep books of their own. */
        const today = indiaBusinessDate();
        const orgId = newOrgId();
        const companyName = String(company ?? "").trim().slice(0, 80) || `${account.displayName}'s company`;
        await directory.found(orgId, companyName, account.userId, firstPeriodFor(today));

        return send(201, { ok: true, userId: account.userId, email: account.email, orgId });
      } catch (err) {
        return send(400, { error: err.message });
      }
    }

    if (path === "/api/logout" && req.method === "POST") {
      res.setHeader("Set-Cookie", clearCookie(isSecure(req)));
      return send(200, { ok: true });
    }

    /* ---- authenticated: identity and workspaces ---- */

    /**
     * Authority is looked up, never read out of the cookie.
     *
     * The session carries only who you are and which workspace you are
     * looking at. The role comes from the directory on every request, so a
     * revoked member is locked out on their next call rather than at their
     * next login, and a role change takes effect immediately.
     */
    const authed = () => authorizeRequest(req);

    if (path === "/api/me") {
      const me = authed();
      if (!me) return send(401, { error: "Not signed in" });
      return send(200, {
        user: me.account,
        orgId: me.access.orgId,
        workspace: workspaceName(me.access.orgId),
        role: me.access.role,
        permissions: [...me.access.permissions].sort(),
        workspaces: members
          .listUser(me.account.userId)
          .map((m) => ({ orgId: m.orgId, name: workspaceName(m.orgId), role: m.role })),
      });
    }

    if (path === "/api/workspace/switch" && req.method === "POST") {
      const me = authed();
      if (!me) return send(401, { error: "Not signed in" });
      const { orgId } = JSON.parse((await readBody(req)) || "{}");
      try {
        // Re-authorising here is the point: a cookie naming a workspace is
        // not evidence of belonging to it.
        members.authorize(me.account.userId, String(orgId ?? ""));
      } catch {
        return send(403, { error: `No access to organization ${orgId}` });
      }
      const token = issueSession(me.account.userId, String(orgId), requireSessionSecret());
      res.setHeader("Set-Cookie", sessionCookie(token, isSecure(req)));
      return send(200, { ok: true, orgId });
    }

    /* ---- members ---- */

    if (path === "/api/members") {
      const me = authed();
      if (!me) return send(401, { error: "Not signed in" });

      if (req.method === "GET") {
        return send(200, {
          items: members.listOrg(me.access.orgId).map((m) => ({
            ...m,
            email: accounts.get(m.userId)?.email ?? null,
            name: accounts.get(m.userId)?.displayName ?? null,
          })),
        });
      }

      if (req.method === "POST") {
        const { email, role } = JSON.parse((await readBody(req)) || "{}");
        const invitee = accounts.findByEmail(String(email ?? ""));
        // Deliberately checked *after* the permission check below would have
        // run — see the try/catch: a caller who cannot manage members must
        // not be able to use this endpoint to discover who has an account.
        try {
          members.require(me.access, "manage_members");
          if (!invitee) return send(404, { error: "No account with that email. Ask them to sign up first." });
          const added = await directory.add(me.access, invitee.userId, role);
          return send(201, { ok: true, member: { ...added, email: invitee.email } });
        } catch (err) {
          return send(err instanceof AccessError ? 403 : 400, { error: err.message });
        }
      }
    }

    if (path.startsWith("/api/members/")) {
      const me = authed();
      if (!me) return send(401, { error: "Not signed in" });
      const userId = decodeURIComponent(path.slice("/api/members/".length));
      try {
        if (req.method === "PATCH") {
          const { role } = JSON.parse((await readBody(req)) || "{}");
          return send(200, { ok: true, member: await directory.changeRole(me.access, userId, role) });
        }
        if (req.method === "DELETE") {
          await directory.remove(me.access, userId);
          return send(200, { ok: true });
        }
      } catch (err) {
        return send(err instanceof AccessError ? 403 : 400, { error: err.message });
      }
    }

    // The finance workbench opens without selecting a company or demo.
    // Business-only production hosts retain their existing landing route.
    if (path === "/") {
      const businessHost = process.env.VERCEL_ENV === "production"
        && !(["askpaisaai.com", "www.askpaisaai.com"].includes(String(host).toLowerCase()));
      const visitor = businessHost ? authorizeRequest(req) : null;
      if (businessHost && !visitor) {
        if (!isDemoId(parseCookies(req.headers.cookie)[DEMO_COOKIE])) setDemoCookie(req, res, newDemoId());
        return send(200, page(DEMO_DATES.asOf), "text/html");
      }
      if (visitor && businessHost) {
        const { dates } = await resolveBooks(req, res);
        return send(200, page(dates.asOf), "text/html");
      }
      res.statusCode = 302;
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Location", "/mobile/index.html");
      return res.end();
    }

    /* The demo's front door.
     *
     * The sandbox is named here, in one response, rather than by whichever
     * of the console's parallel fetches happens to arrive first — the same
     * reason RAW_VIEWS exists. A visitor who already has a sandbox keeps it,
     * so returning to /try resumes their books instead of resetting them. */
    if (path === "/try") {
      if (!isDemoId(parseCookies(req.headers.cookie)[DEMO_COOKIE]))
        setDemoCookie(req, res, newDemoId());
      res.statusCode = 302;
      res.setHeader("Location", "/app");
      res.end();
      return;
    }

    if (path === "/app") {
      if (requireSession(req, res, path)) return;
      const { dates } = await resolveBooks(req, res);
      return send(200, page(dates.asOf), "text/html");
    }

    if (path === "/robots.txt") return send(200, robotsTxt(), "text/plain");
    if (path === "/sitemap.xml") return send(200, sitemapXml(), "application/xml");

    // Belt as well as braces: every page already carries this mark as a
    // <link rel="icon">, but a browser's implicit favicon probe — the one it
    // makes for a bookmark, or before it has even parsed the page's <head> —
    // asks for this exact path. Without a route here that probe fell through
    // to the catch-all 404, and what a visitor saw in the tab was whatever
    // their browser shows for a missing icon, never Paisa's.
    if (path === "/favicon.ico") {
      // A real PNG. This route once returned SVG bytes under image/svg+xml,
      // which Safari cannot decode at a path that promises an icon format,
      // so the tab showed its placeholder rather than the mark.
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      // Revalidated on every use. Before Paisa, this domain served a Next.js
      // app whose favicon.ico was the Vercel triangle, and browsers that
      // stored it kept showing it. no-cache makes them check again, and get
      // the mark.
      res.setHeader("Cache-Control", "no-cache");
      return res.end(FAVICON_PNG);
    }

    // Home-screen and bookmark icon. Same mark, sized for it.
    // The tab icon every page links to. A separate path from /favicon.ico on
    // purpose: a browser that cached something else for that well-known path
    // keeps serving it from its icon cache, which does not revalidate the way
    // a page does. This path has never held anything else.
    if (path === "/icon.png") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.end(APPLE_TOUCH_PNG);
    }

    if (path === "/apple-touch-icon.png" || path === "/apple-touch-icon-precomposed.png") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.end(APPLE_TOUCH_PNG);
    }

    // vercel.json rewrites every path into this function, so the social card
    // is served from here rather than trusted to static hosting.
    // The brand mark, served from here for the same reason as the social
    // card: vercel.json rewrites every path into this function, so nothing
    // reaches static hosting on its own.
    if (path === "/logo.png") {
      const png = await readFile(new URL("../public/logo.png", import.meta.url));
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.end(png);
    }

    if (path === "/og.png") {
      const png = await readFile(new URL("../public/og.png", import.meta.url));
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.end(png);
    }

    if (path === "/api/chat" && req.method === "POST") {
      const { message, history } = JSON.parse((await readBody(req)) || "{}");
      if (!message) return send(400, { error: "message required" });
      try {
        const books = await resolveBooks(req, res);
        const agent = agentFor(books.dates);

        // Which actions existed before this turn, so the reply can carry only
        // the ones this turn drafted. The queue also holds anything left
        // undecided from earlier questions, and offering those again under a
        // new answer would attach a button to text that never proposed it.
        const before = new Set(books.org.actions.pending().map((a) => a.id));

        // A rejected answer costs a second full agent loop, and two of them
        // can outlive the function. Racing a deadline turns that into an
        // honest reply instead of a 504 with nothing in it.
        const record = await Promise.race([
          agent.orchestrator.ask(
            { ...aiUser, orgId: books.org.orgId },
            books.org,
            message,
            sanitizeHistory(history),
          ),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("agent deadline exceeded")), CHAT_DEADLINE_MS),
          ),
        ]);
        // Logged even when the answer succeeded, because a good answer from a
        // lower rung is exactly the case that otherwise leaves no trace.
        if (agent.provider instanceof FallbackProvider)
          for (const f of agent.provider.lastFailures) console.warn(`[paisa] ${f.name} declined: ${f.error}`);
        const drafted = books.org.actions
          .pending()
          .filter((a) => !before.has(a.id))
          .map((a) => ({ id: a.id, kind: a.kind, summary: a.summary }));
        return send(200, {
          answer: record.finalAnswer,
          tools: record.toolsInvoked.map((t) => t.tool),
          verified: record.verified,
          actions: drafted,
          // Which rung of the chain actually answered. Without this a model
          // outage reads as "the AI got worse today" — the planner's answer
          // is correct but plainer, and nothing on the page said why.
          answeredBy: agent.provider instanceof FallbackProvider ? agent.provider.lastUsedName : agent.provider.name,
        });
      } catch (err) {
        const timedOut = err.message === "agent deadline exceeded";
        return send(200, {
          answer: timedOut
            ? "That took longer than I'm allowed to spend on one question. Try asking for one thing at a time."
            : "I couldn't verify every figure in my draft answer against the ledger, so I'm not sending it. Try rephrasing the question.",
          tools: [],
          verified: false,
          detail: err.message,
        });
      }
    }

    if (path === "/api/demo") {
      const books = await resolveBooks(req, res);
      return send(200, { demo: books.demo, orgId: books.org.orgId, ...demoStats() });
    }

    /**
     * The scheduled sweep.
     *
     * Vercel's cron calls this once a day with the project's CRON_SECRET as
     * a bearer token; nothing else may reach it, because it writes to the
     * real company's books rather than a visitor's sandbox. With no secret
     * configured the endpoint refuses rather than defaulting to open — an
     * unauthenticated URL that settles findings is worse than no schedule.
     *
     * It runs against the shared runtime, and it syncs first: another
     * instance may have approved something since this one cold started, and
     * sweeping stale books would chase an invoice that is already paid.
     */
    if (path === "/api/cron/sweep") {
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET");
        return send(405, { ok: false, error: "Use GET for the scheduled sweep." });
      }
      const secret = process.env.CRON_SECRET;
      if (!secret) return send(503, { ok: false, error: "No CRON_SECRET is configured, so the schedule is off." });
      if (req.headers.authorization !== `Bearer ${secret}`) return send(401, { ok: false, error: "Not authorised." });

      try {
        const founding = await runScheduledCfo(runtime, persistence.mode);
        // Every other company gets its own sweep, and one company's failure is
        // reported against that company rather than stopping everyone else's.
        const companies = [];
        for (const orgId of directory.workspaceIds()) {
          if (orgId === org.orgId) continue;
          const meta = directory.workspace(orgId);
          try {
            const books = await workspaceRuntime(orgId, {
              name: meta?.name ?? orgId,
              firstPeriod: meta?.firstPeriod ?? firstPeriodFor(indiaBusinessDate()),
            });
            companies.push({ orgId, ...(await runScheduledCfo(books, persistence.mode)) });
          } catch (err) {
            companies.push({ orgId, ok: false, error: err.message });
          }
        }
        return send(200, { ...founding, companies });
      } catch (err) {
        return send(err instanceof CfoScheduleUnavailableError ? 503 : 500, { ok: false, error: err.message });
      }
    }

    if (path === "/api/status") {
      const s = await sync(); // pick up anything another instance wrote
      return send(200, {
        persistence: persistence.mode,
        detail: persistence.detail,
        seededThisInstance: persistence.seeded,
        actionsApplied: persistence.appliedThrough,
        syncedNow: s.applied,
        journalEntries: org.journal.all().length,
        trialBalanceBalanced: org.ledger.trialBalance(AS_OF).balanced,
      });
    }

    // "/" is the assistant now, so the marketing page has one home: /site.
    if (path === "/site") return send(200, sitePage(), "text/html");

    const siteRoute = /^\/site\/(product|solution|compare)\/([a-z0-9-]+)$/.exec(path);
    if (siteRoute) {
      const [, kind, slug] = siteRoute;
      const render = kind === "product" ? productPage : kind === "solution" ? solutionPage : comparePage;
      const html = render(slug);
      if (html) return send(200, html, "text/html");
      return send(404, { error: `Unknown ${kind} "${slug}"` });
    }
    const staticSite = {
      "/site/partners": partnersPage,
      "/site/resources": resourcesPage,
      "/site/about": aboutPage,
      "/site/customers": customersPage,
      "/site/contact": contactPage,
      "/site/continuous-close": continuousClosePage,
      "/site/docs": docsPage,
    };
    if (staticSite[path]) return send(200, staticSite[path](), "text/html");
    if (path === "/erp") {
      if (requireSession(req, res, path)) return;
      return send(200, erpPage(), "text/html");
    }

    /* The application console. Reads only — every panel fetches the
       endpoint that owns its numbers, so this page cannot show a figure
       the books do not agree with. */
    if (path === "/console") {
      if (requireSession(req, res, path)) return;
      return send(200, consolePage(), "text/html");
    }

    const erpName = path.replace("/api/erp/", "");
    if (path.startsWith("/api/erp/") && req.method === "GET" && ERP_READS.has(erpName)) {
      const { org: books, erp: suite, dates } = await resolveBooks(req, res);
      return send(200, erpApi(books, suite, dates.closePeriod)[erpName]());
    }

    const propAction = /^\/api\/erp\/proposals\/(prop_[\w]+)\/(approve|dismiss)$/.exec(path);
    if (propAction && req.method === "POST") {
      const [, id, action] = propAction;
      // Approving a proposal posts a journal entry, so it takes the same
      // permission as posting one by hand.
      const { books, refusal } = await booksForWrite(req, res, "post_journal");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const p = action === "approve"
          ? await books.exec("agents.approve", { proposalId: id }, books.actor)
          : await books.exec("agents.dismiss", { proposalId: id, reason: "reviewed" }, books.actor);
        return send(200, { ok: true, id: p.id, status: p.status, entryId: p.resultingEntryId ?? null });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }
    /*
     * Standing authority.
     *
     * Granting one takes `manage_members`, not `post_journal`, and the
     * difference is the point: a grant is not a posting, it is a
     * non-human actor being given the standing power to make them. That
     * is a membership-shaped decision, so it sits with the permission
     * that governs who may act in this organisation at all.
     *
     * Settling takes `post_journal` — the same permission as approving a
     * proposal by hand, because that is exactly what it does.
     */
    if (path === "/api/erp/authority/grant" && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "manage_members");
      if (refusal) return send(refusal.code, refusal.body);
      const body = JSON.parse((await readBody(req)) || "{}");
      try {
        /*
         * The ceilings arrive as rupee strings, not numbers.
         *
         * Money is bigint paise everywhere inside, and JSON cannot carry a
         * bigint — `JSON.stringify(50000n)` throws and a client that sent a
         * float would be handing an amount limit to floating point. So the
         * wire format is the same string a person would type ("50,000") and
         * `parseINR` is the only thing that turns it into money.
         */
        const a = await books.exec(
          "authority.grant",
          {
            ...body,
            maxAmount: parseINR(String(body.maxAmount ?? "")),
            maxPerSweep: parseINR(String(body.maxPerSweep ?? "")),
          },
          books.actor,
        );
        return send(200, { ok: true, id: a.id, kind: a.kind, grantedBy: a.grantedBy });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    const revoke = /^\/api\/erp\/authority\/([\w]+)\/revoke$/.exec(path);
    if (revoke && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "manage_members");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const a = await books.exec("authority.revoke", { id: revoke[1] }, books.actor);
        return send(200, { ok: true, id: a.id, revokedAt: a.revokedAt });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    if (path === "/api/erp/authority/settle" && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "post_journal");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        // The command names its proposals rather than saying "settle what is
        // open", so replaying the log a year later settles the same queue
        // instead of whatever happens to be open then.
        const open = books.erp.agents.open().map((p) => p.id);
        const result = await books.exec("authority.settle", { proposalIds: open }, books.actor);
        return send(200, {
          ok: true,
          approved: result.approved.length,
          refused: result.refused,
        });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    /* Stripe → billing queue. The key lives only in the environment; it is
       never accepted from the request, so a sync cannot be triggered against
       someone else's account by posting a key at this route. */
    if (path === "/api/connectors/stripe/sync" && req.method === "POST") {
      // A sync spends Stripe rate limit and writes to the review queue, so it
      // needs a signed-in caller who runs the connectors. The key is
      // server-side either way, but an open endpoint lets anyone trigger the
      // work — and a viewer is not someone who should be able to.
      const me = authorizeRequest(req);
      if (!me) return send(401, { ok: false, error: "Sign in required" });
      if (!me.access.permissions.has("manage_connectors"))
        return send(403, { ok: false, error: `Your role (${me.access.role}) cannot manage connectors` });

      const secretKey = process.env.STRIPE_SECRET_KEY;
      if (!secretKey)
        return send(400, {
          ok: false,
          error: "STRIPE_SECRET_KEY is not set. Add a test key (sk_test_…) to .env and restart.",
        });
      // The caller's own company, not the one this deployment booted with.
      const books = await resolveBooks(req, res);
      try {
        if (!books.erp.connectors.all().some((c) => c.source === "stripe"))
          books.erp.connectors.register("stripe", "BILLING");

        const { since } = JSON.parse((await readBody(req)) || "{}");
        const { records, rejected: unmapped } = await fetchBillingRecords({
          secretKey,
          ...(since ? { since } : {}),
        });
        const outcome = books.erp.connectors.syncBilling("stripe", records, books.actor);

        // syncBilling only dedupes and hands the records back — it stores
        // nothing. Settled charges become bank lines so they land where the
        // AI CFO can actually see them: auto-posted when a categorisation
        // rule matches, otherwise queued for review.
        const { lines, withheld } = toBankLines(outcome.created);
        // Through the log, like an uploaded statement: applied directly, the
        // lines would be gone the next time these books are rebuilt.
        const imported = lines.length
          ? await books.exec("banking.importStatement", { lines })
          : { posted: [], needsReview: [] };

        return send(200, {
          ok: true,
          fetched: records.length + unmapped.length,
          ingested: outcome.created.length,
          duplicates: outcome.duplicates.length,
          posted: imported.posted.length,
          needsReview: imported.needsReview.length,
          // Charges Stripe returned that could not be booked, with the reason.
          unmapped,
          // Ingested, but deliberately kept out of the bank feed.
          withheld,
          status: books.erp.connectors.status("stripe"),
        });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    /* ---- bank feed review: the queue, and the way out of it ---- */

    /**
     * What the categorizer could not book, and the rate at which it books.
     *
     * The suggestion is the keyword a rule would be taught from, offered so a
     * reviewer confirms a word rather than composing one — but it is only ever
     * a default in a field, never applied on its own.
     */
    if (path === "/api/banking/review") {
      const { org: books } = await resolveBooks(req, res);
      return send(200, {
        stats: books.banking.stats(),
        // The pilot numbers: per month, what booked itself, what was fixed, how long review took.
        monthly: books.banking.monthly().slice(0, 6),
        // Every account a bank line can land in, not only income and expense:
        // a GST challan settles a liability, an ATM withdrawal moves money to
        // cash, a customer's payment clears a receivable. The review screen
        // narrows the list by each line's direction.
        accounts: books.chart
          .all()
          .filter((a) => a.active && !(a.isCashEquivalent && a.id !== "acc_cash") && a.id !== "acc_retained")
          .map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type })),
        // Months with booked bank lines, newest first, for the Tally export.
        months: [
          ...new Set(
            books.journal
              .all()
              .filter((e) => e.sourceModule === "banking" || e.sourceModule === "banking_review")
              .map((e) => e.date.slice(0, 7)),
          ),
        ].sort().reverse(),
        items: books.banking.reviewQueueWithReasons().map(({ line: l, reason, modelSuggestion }) => ({
          reference: l.reference,
          date: l.date,
          description: l.description,
          amount: formatINR(l.amount),
          direction: l.amount < 0n ? "out" : "in",
          reason: reason.kind,
          // Under suggest-only a rule Paisa ships proposes the account rather
          // than booking it, so the reviewer confirms instead of choosing.
          // A rule's proposal first, then a model's — a rule someone can read
          // beats a guess. Either way the reviewer confirms; nothing booked it.
          suggestedAccount:
            reason.kind === "suggested" || reason.kind === "unusual_amount"
              ? { id: reason.accountId, name: books.chart.get(reason.accountId).name }
              : modelSuggestion?.accountId
                ? { id: modelSuggestion.accountId, name: books.chart.get(modelSuggestion.accountId).name }
                : null,
          suggestedBy:
            reason.kind === "suggested" || reason.kind === "unusual_amount" ? "rule" : modelSuggestion?.accountId ? "model" : null,
          suggestedKeyword:
            reason.kind === "suggested" || reason.kind === "unusual_amount" ? reason.keyword : suggestKeyword(l.description),
          // A learned rule held this line back because the amount is unlike
          // the ones it was confirmed on; the reviewer should see why.
          ...(reason.kind === "unusual_amount"
            ? { usualAmount: { min: formatINR(reason.usualMin), max: formatINR(reason.usualMax) } }
            : {}),
          ...(reason.kind === "put_back"
            ? { previousAccount: { id: reason.previousAccountId, name: books.chart.get(reason.previousAccountId).name } }
            : {}),
        })),
      });
    }

    /**
     * Upload a bank statement.
     *
     * The first door a real company's money comes through. The CSV is parsed
     * here and the lines go in through the same command the Stripe sync uses,
     * so an uploaded statement and a synced one are the same thing to the
     * ledger, to replay, and to a visitor's sandbox.
     *
     * Rows the parser could not read unambiguously are returned rather than
     * imported. It also reports which date convention it used, because a file
     * where every date is ambiguous is read day-first by assumption, and an
     * assumption about dates belongs on screen rather than in a comment.
     */
    if (path === "/api/banking/import" && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "post_journal");
      if (refusal) return send(refusal.code, refusal.body);

      const csv = await readBody(req);
      if (csv === null)
        return send(413, { ok: false, error: "That statement is larger than 2 MB. Export a shorter date range." });
      if (!csv.trim()) return send(400, { ok: false, error: "No file contents were received." });

      let parsed;
      try {
        parsed = parseStatementCsv(csv);
      } catch (err) {
        // A file we cannot read at all is a 200 with a reason, not a stack
        // trace: the person needs to know what to re-export, not that we threw.
        return send(200, { ok: false, error: err.message });
      }

      try {
        const imported = parsed.lines.length
          // Amounts stay bigint: the action log tags and restores them, and a
          // string here would be compared and added as a string.
          ? await books.exec("banking.importStatement", { lines: parsed.lines })
          : { posted: [], duplicates: [], needsReview: [] };
        const suggestion = imported.needsReview.length ? await suggestForQueue(books) : null;
        return send(200, {
          ok: true,
          read: parsed.lines.length,
          ...(suggestion ? { modelSuggested: suggestion.suggested, modelUnreached: suggestion.unreached } : {}),
          posted: imported.posted.length,
          duplicates: imported.duplicates.length,
          needsReview: imported.needsReview.length,
          rejected: parsed.rejected,
          dateConvention: parsed.dateConvention,
          dateConventionProven: parsed.dateConventionProven,
          columns: parsed.columns,
        });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    /**
     * Ask the model about review lines nothing has proposed an account for.
     *
     * Imports already do this; this is for lines an outage or a rate limit
     * left unanswered, or past the per-request cap. It records proposals and
     * never books, but it spends model quota, so it sits behind the same
     * permission as categorising.
     */
    if (path === "/api/banking/suggest" && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "categorize_transactions");
      if (refusal) return send(refusal.code, refusal.body);
      const r = await suggestForQueue(books);
      return send(200, { ok: !r.error && r.available, ...r });
    }

    /**
     * Confirm a line in one tap.
     *
     * Books it to the chosen account and counts the choice towards a rule for
     * the keyword. The keyword becomes a rule only once a second confirmation
     * agrees, so one tap on a payee whose purpose changes teaches nothing
     * wrong. /api/banking/categorize stays for "always book this" on purpose.
     */
    /** Bank lines that stand booked in a month (?month=YYYY-MM), so a wrong one can be put back. */
    if (path === "/api/banking/booked") {
      const month = new URLSearchParams((req.url ?? "").split("?")[1] ?? "").get("month") ?? "";
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return send(400, { ok: false, error: "Choose a month as YYYY-MM." });
      const { org: books } = await resolveBooks(req, res);
      return send(200, {
        ok: true,
        lines: books.banking
          .bookedLines()
          .filter((b) => b.line.date.startsWith(month))
          .map((b) => ({
            entryId: b.entryId,
            reference: b.line.reference,
            date: b.line.date,
            description: b.line.description,
            amount: formatINR(b.line.amount),
            direction: b.line.amount < 0n ? "out" : "in",
            account: { id: b.accountId, name: books.chart.get(b.accountId).name },
            by: b.by,
          })),
      });
    }

    /**
     * Put a wrong booking back for review.
     *
     * Reverses the entry rather than editing it, and withdraws the keyword
     * that booked it, if one did. The same permission as categorising: it is
     * the undo of that action.
     */
    if (path === "/api/banking/put-back" && req.method === "POST") {
      const { entryId, reason } = JSON.parse((await readBody(req)) || "{}");
      const { books, refusal } = await booksForWrite(req, res, "categorize_transactions");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const result = await books.exec("banking.putBack", {
          entryId: String(entryId ?? ""),
          ...(reason ? { reason: String(reason).slice(0, 200) } : {}),
        });
        return send(200, { ok: true, withdrawnRule: result.withdrawnRule, stats: books.org.banking.stats() });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    /** The review screen reports how long emptying the queue took, for the pilot gate. */
    if (path === "/api/banking/review-session" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const { books, refusal } = await booksForWrite(req, res, "categorize_transactions");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        await books.exec("banking.recordReviewSession", {
          seconds: Math.round(Number(body.seconds)),
          lines: Math.round(Number(body.lines)),
          month: String(body.month ?? ""),
        });
        return send(200, { ok: true });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    /**
     * Booked bank lines as an accuracy dataset, in the shape the three-month
     * teaching simulation reads (CompanyMonths), one array per month.
     *
     * A download the business makes and chooses whether to share: the
     * narrations carry names and UPI IDs, and no automatic scrubbing is
     * reliable enough to promise otherwise, so the screen says so.
     */
    if (path === "/api/banking/export/eval") {
      const { org: books } = await resolveBooks(req, res);
      const plain = (p) => {
        const a = p < 0n ? -p : p;
        return (p < 0n ? "-" : "") + (a / 100n) + "." + String(a % 100n).padStart(2, "0");
      };
      const byMonth = new Map();
      for (const b of books.banking.bookedLines()) {
        const month = b.line.date.slice(0, 7);
        if (!byMonth.has(month)) byMonth.set(month, []);
        byMonth.get(month).push({
          payee: suggestKeyword(b.line.description) ?? b.line.reference,
          day: Number(b.line.date.slice(8, 10)),
          description: b.line.description,
          amount: plain(b.line.amount),
          account: b.accountId,
          by: b.by,
        });
      }
      const periods = [...byMonth.keys()].sort();
      const body = JSON.stringify({ name: books.name, bank: "unknown", periods, months: periods.map((m) => byMonth.get(m)) }, null, 2);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="paisa-accuracy-lines.json"');
      return res.end(body);
    }

    /**
     * Confirm many lines at once: the review screen's "Confirm selected".
     *
     * Each line is still its own command in the log, so replay, learning and
     * the audit trail match what one tap per line would have produced. A line
     * that fails (someone else cleared it, a keyword not in its text) is
     * reported, and the rest still go through.
     */
    if (path === "/api/banking/confirm-many" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const { books, refusal } = await booksForWrite(req, res, "categorize_transactions");
      if (refusal) return send(refusal.code, refusal.body);
      const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
      let booked = 0;
      let learned = 0;
      const failed = [];
      for (const item of items) {
        const reference = String(item?.reference ?? "");
        try {
          const result = await books.exec("banking.confirm", {
            reference,
            accountId: String(item?.accountId ?? ""),
            ...(item?.keyword ? { keyword: String(item.keyword) } : {}),
          });
          booked++;
          if (result.learned) learned++;
        } catch (err) {
          failed.push({ reference, error: err.message });
        }
      }
      return send(200, { ok: failed.length === 0, booked, learned, failed, stats: books.org.banking.stats() });
    }

    /**
     * A booked month for the CA's Tally: ?month=YYYY-MM&kind=vouchers|ledgers.
     *
     * Sent as a file, because what happens next is an import in Tally. The
     * bank side of each voucher is any cash-equivalent account other than
     * cash itself, which is what statements are imported against.
     */
    if (path === "/api/banking/export/tally") {
      const q = new URLSearchParams((req.url ?? "").split("?")[1] ?? "");
      const month = q.get("month") ?? "";
      const kind = q.get("kind") === "ledgers" ? "ledgers" : "vouchers";
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return send(400, { ok: false, error: "Choose a month as YYYY-MM." });
      const { org: books } = await resolveBooks(req, res);
      const input = {
        chart: books.chart,
        entries: books.journal.between(`${month}-01`, `${month}-31`),
        bankAccountIds: new Set(books.chart.all().filter((a) => a.isCashEquivalent && a.id !== "acc_cash").map((a) => a.id)),
      };
      const out = kind === "ledgers" ? tallyLedgersXml(input) : tallyVouchersXml(input);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/xml; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="paisa-tally-${kind}-${month}.xml"`);
      return res.end(out.xml);
    }

    if (path === "/api/banking/confirm" && req.method === "POST") {
      const { reference, accountId, keyword } = JSON.parse((await readBody(req)) || "{}");
      const { books, refusal } = await booksForWrite(req, res, "categorize_transactions");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const result = await books.exec("banking.confirm", {
          reference: String(reference ?? ""),
          accountId: String(accountId ?? ""),
          ...(keyword ? { keyword: String(keyword) } : {}),
        });
        return send(200, { ok: true, learned: result.learned, withdrawn: result.withdrawn, stats: books.org.banking.stats() });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    if (path === "/api/banking/categorize" && req.method === "POST") {
      const { reference, accountId, learn } = JSON.parse((await readBody(req)) || "{}");
      const { books, refusal } = await booksForWrite(req, res, "categorize_transactions");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        // Both sets of books go through the action log, so a taught rule
        // survives a restart of the real instance and behaves identically in
        // a visitor's sandbox.
        await books.exec("banking.categorize", {
          reference: String(reference ?? ""),
          accountId: String(accountId ?? ""),
          ...(learn ? { learn } : {}),
        });
        return send(200, { ok: true, stats: books.org.banking.stats() });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    /**
     * Run the standing agent now.
     *
     * The same permission as working the close, because a sweep contains
     * one — plus drafting, which is harmless, and settling, which is not.
     */
    if (path === "/api/erp/cfo/run" && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "post_journal");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const body = JSON.parse((await readBody(req)) || "{}");
        await books.exec("cfo.run", { asOf: body.asOf || (books.demo ? AS_OF : indiaBusinessDate()), version: 2 }, "cfo-agent");
        return send(200, { ok: true, cfo: erpApi(books.org, books.org.erp, books.dates.closePeriod).cfo() });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    /**
     * Setting the plan the agents measure against.
     *
     * Through `books.exec` like every other write, so a budget survives a
     * restart — and behind `set_budget`, which admins and owners hold but
     * accountants do not: whoever can move the budget line can silence the
     * variance that fires on it.
     */
    if (path === "/api/erp/budgets" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const { books, refusal } = await booksForWrite(req, res, "set_budget");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const lines = (Array.isArray(body.lines) ? body.lines : []).map((l) => ({
          accountId: String(l.accountId ?? ""),
          amount: parseINR(String(l.amount ?? "0")),
        }));
        await books.exec("budget.set", { period: body.period || books.dates.closePeriod, lines }, books.actor);
        return send(200, { ok: true, budgets: erpApi(books.org, books.org.erp, books.dates.closePeriod).budgets() });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    if (path === "/api/erp/close/run" && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "close_period");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const run = await books.exec("close.run", { period: books.dates.closePeriod }, books.actor);
        return send(200, { ok: true, passed: run.passed, blocked: run.blocked, readyToClose: run.readyToClose });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }
    if (path === "/api/erp/close/lock" && req.method === "POST") {
      const { books, refusal } = await booksForWrite(req, res, "close_period");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const run = await books.exec("close.lock", { period: books.dates.closePeriod }, books.actor);
        return send(200, { ok: true, locked: run.locked, completedAt: run.completedAt });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    if (path === "/api/actions") {
      const { org: books } = await resolveBooks(req, res);
      return send(200, { items: books.actions.pending() });
    }

    const actAction = /^\/api\/actions\/(prop_[\w]+)\/(approve|dismiss)$/.exec(path);
    if (actAction && req.method === "POST") {
      const [, id, decision] = actAction;
      // A drafted action runs a real effect on approval — an invoice, a
      // posting, a payment — so it takes a deciding permission, not a
      // recording one.
      const { books: resolved, refusal } = await booksForWrite(req, res, "approve_payments");
      if (refusal) return send(refusal.code, refusal.body);
      const books = resolved.org;
      try {
        const settled = decision === "approve"
          ? books.actions.approve(id, resolved.actor)
          : books.actions.dismiss(id, resolved.actor);
        return send(200, { ok: true, id: settled.id, status: settled.status, result: settled.result ?? null });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    const recAction = /^\/api\/recommendations\/(rec_[\w]+)\/(approve|dismiss)$/.exec(path);
    if (recAction && req.method === "POST") {
      const [, id, action] = recAction;
      const { books, refusal } = await booksForWrite(req, res, "approve_payments");
      if (refusal) return send(refusal.code, refusal.body);
      try {
        const rec = await books.exec(`recommendations.${action}`, { id });
        return send(200, { ok: true, id: rec.id, status: rec.status });
      } catch (err) {
        return send(200, { ok: false, error: err.message });
      }
    }

    const apiName = path.replace("/api/", "");
    if (path.startsWith("/api/")) {
      const books = await resolveBooks(req, res);
      const routes = apiFor(books.org, books.dates);
      if (routes[apiName]) return send(200, routes[apiName]());
    }

    /* ---- raw engine views ----
     *
     * These are the drill-down behind the dashboard, and they print the whole
     * ledger: every entry, the trial balance, the audit trail. They used to
     * read the module-level `org`, which meant the real company's books were
     * one unauthenticated GET away. They now answer from whichever books the
     * caller is entitled to, like every other read.
     */
    if (RAW_VIEWS.has(path)) {
      const { org: books, dates } = await resolveBooks(req, res);
      if (path === "/journal")
        return send(200, books.journal.all().map((e) => ({
          id: e.id, date: e.date, narration: e.narration, source: e.sourceModule,
          lines: e.lines.map((l) => ({ account: books.chart.get(l.accountId).name, side: l.side, amount: formatINR(l.amount) })),
        })));
      if (path === "/trial-balance") return send(200, books.ledger.trialBalance(dates.asOf));
      if (path === "/balance-sheet") return send(200, books.statements.balanceSheet(dates.asOf));
      if (path === "/profit-and-loss") return send(200, books.statements.profitAndLoss(dates.periodFrom, dates.asOf));
      if (path === "/audit") return send(200, books.bus.audit(books.orgId));
    }

    return send(404, { error: `Unknown route ${path}` });
  } catch (err) {
    return send(500, { error: err.message });
  }
};
