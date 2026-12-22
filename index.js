/**
 * publish-pace: may this item go to this platform now?
 *
 * A fail-closed throttle for anything that publishes to a store or platform. A publisher calls check() before it touches a
 * browser or an API, and record() after the platform confirms. The limits live in a JSON policy, one entry per platform.
 *
 *   import { check, record, markLive, refuse } from 'publish-pace';
 *   const r = check('asset-store', 'forest-pack', { kind: 'new' });   // { ok, why, platform, mode, status }
 *   if (!r.ok) refuse(r);                                              // prints "REFUSED: asset-store: ..." and exits 2
 *   ... publish ...
 *   record('asset-store', 'forest-pack', { kind: 'new', tool: 'my-uploader' });
 *   markLive('asset-store', 'forest-pack');                            // when the platform approves it
 *
 * kind: 'new' (a new listing, album, app) or 'update' (a new version of an existing one). 'publish' is the event of a
 * record-only platform. `channel` splits the counts within a platform (an account, a channel id).
 *
 * The ledger is one JSON object a line:
 *   { at, platform, item, kind: 'new'|'update'|'publish', action: 'sent'|'live'|'rejected'|'cancelled', channel?, tool?, note? }
 *
 * A platform that is not in the policy is REFUSED. So is anything this module cannot read or understand.
 */
import fs from 'node:fs';
import path from 'node:path';

const H = 3600000;
const DAY = 24 * H;

/** The rolling windows a limit can name, shortest first. */
export const WINDOWS = [
  ['perHour', H, 'the last hour'],
  ['perDay', DAY, '24 h'],
  ['perWeek', 7 * DAY, '7 days'],
  ['perMonth', 30 * DAY, '30 days'],
];
const WINDOW_KEYS = WINDOWS.map(([k]) => k);
const NEW_KEYS = ['firstLiveBeforeNext', 'maxPending', 'minGapDays', 'noRepeatDays', ...WINDOW_KEYS];
export const ACTIONS = ['sent', 'live', 'rejected', 'cancelled'];
export const KINDS = ['new', 'update', 'publish'];
const DEFAULT_NO_REPEAT_DAYS = 30;

const own = (o, k) => o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const isObject = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

/**
 * Where everything is. Options win over environment variables, which win over the defaults.
 *   policyFile  PUBLISH_PACE_POLICY   <home or the working directory>/publish-pace.json
 *   home        PUBLISH_PACE_HOME     the policy file's folder (hold files are relative to it)
 *   ledgerFile  PUBLISH_PACE_LEDGER   <home>/publish-pace-ledger.jsonl
 *   extraLedgers  PUBLISH_PACE_EXTRA_LEDGERS  more ledgers to read (never written), each line counted once
 * Record-only platforms are written to <home>/.publish-pace/<platform>.jsonl.
 */
export function paths(o = {}) {
  const env = o.env || process.env;
  const homeGiven = o.home || env.PUBLISH_PACE_HOME;
  const policyFile = path.resolve(o.policyFile || env.PUBLISH_PACE_POLICY || path.join(homeGiven || '.', 'publish-pace.json'));
  const home = path.resolve(homeGiven || path.dirname(policyFile));
  const ledgerFile = path.resolve(o.ledgerFile || env.PUBLISH_PACE_LEDGER || path.join(home, 'publish-pace-ledger.jsonl'));
  const extra = o.extraLedgers || (env.PUBLISH_PACE_EXTRA_LEDGERS ? env.PUBLISH_PACE_EXTRA_LEDGERS.split(path.delimiter).filter(Boolean) : []);
  return { policyFile, home, ledgerFile, recordDir: path.join(home, '.publish-pace'), extraLedgers: extra.map((f) => path.resolve(f)) };
}

/** The file a record-only platform's events go to. */
export function recordFile(platform, o = {}) {
  return path.join(paths(o).recordDir, `${String(platform).replace(/[^\w.-]/g, '_')}.jsonl`);
}

/** Read and parse the policy. Throws when the file is missing, is not JSON, or has no "platforms" object. */
export function loadPolicy(o = {}) {
  const file = typeof o === 'string' ? path.resolve(o) : paths(o).policyFile;
  const policy = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isObject(policy) || !isObject(policy.platforms)) throw new Error(`${file} has no "platforms" object`);
  return policy;
}

/** Every parseable line of a JSON-lines file. A missing file is empty; any other read error is thrown. */
export function readLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return text.split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(isObject);
}

/** Every entry for a platform: the ledger and any extra ledgers (or the platform's own file when it is record-only), each line once. */
export function readLedger(platform, o = {}) {
  const policy = o.policy || loadPolicy(o);
  const rule = own(policy.platforms, platform) ? policy.platforms[platform] : null;
  const p = paths(o);
  const files = rule && rule.mode === 'record' ? [recordFile(platform, o)] : [p.ledgerFile, ...p.extraLedgers];
  const seen = new Set();
  const out = [];
  for (const f of new Set(files)) {
    for (const e of readLines(f)) {
      const k = JSON.stringify(e);
      if (!seen.has(k)) { seen.add(k); out.push(e); }
    }
  }
  return out;
}

/** Every entry of every platform: the ledger, the extra ledgers and each record-only file. */
export function readAll(o = {}) {
  const policy = o.policy || loadPolicy(o);
  const p = paths(o);
  const files = [p.ledgerFile, ...p.extraLedgers];
  for (const [k, r] of Object.entries(policy.platforms)) if (isObject(r) && r.mode === 'record') files.push(recordFile(k, o));
  const seen = new Set();
  const out = [];
  for (const f of new Set(files)) {
    for (const e of readLines(f)) {
      const k = JSON.stringify(e);
      if (!seen.has(k)) { seen.add(k); out.push(e); }
    }
  }
  return out;
}

/**
 * The hold on a platform, or null. A rule's "hold" names a file, relative to home (or absolute). While the file exists
 * nothing goes to that platform. Its JSON may say { "since": "...", "why": "..." }; a file that cannot be parsed is still a hold.
 */
export function readHold(rule, o = {}) {
  if (!rule || !rule.hold) return null;
  const file = path.resolve(paths(o).home, rule.hold);
  if (!fs.existsSync(file)) return null;
  try {
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...(isObject(body) ? body : {}), file: rule.hold };
  } catch {
    return { file: rule.hold, why: 'unreadable hold file (still a hold)' };
  }
}

const ts = (e) => Date.parse(typeof e.at === 'string' && e.at.length > 10 ? e.at : `${e.at || e.date}T00:00:00Z`);
const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const hhmm = (t) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')}Z`;

function limitProblems(where, limits, allowed) {
  if (limits === undefined) return [];
  if (!isObject(limits)) return [`${where} must be an object`];
  const out = [];
  for (const [k, v] of Object.entries(limits)) {
    if (!allowed.includes(k)) out.push(`${where}.${k} is not a limit this version knows (${allowed.join(', ')})`);
    else if (k === 'firstLiveBeforeNext') { if (typeof v !== 'boolean') out.push(`${where}.${k} must be true or false`); }
    else if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) out.push(`${where}.${k} must be a number, 0 or more`);
  }
  return out;
}

/** What is wrong with one platform's rule, as a list of sentences (empty when it can be enforced as written). */
export function ruleProblems(rule) {
  if (!isObject(rule)) return ['the entry must be an object'];
  const out = [];
  if (rule.mode !== undefined && !['paced', 'record'].includes(rule.mode)) out.push(`mode must be "paced" or "record", not ${JSON.stringify(rule.mode)}`);
  if (rule.status !== undefined && !['set', 'proposed'].includes(rule.status)) out.push(`status must be "set" or "proposed", not ${JSON.stringify(rule.status)}`);
  if (rule.hold !== undefined && (typeof rule.hold !== 'string' || !rule.hold)) out.push('hold must be a file path');
  if (rule.totalPerMonth !== undefined && (typeof rule.totalPerMonth !== 'number' || !Number.isFinite(rule.totalPerMonth) || rule.totalPerMonth < 0)) out.push('totalPerMonth must be a number, 0 or more');
  out.push(...limitProblems('new', rule.new, NEW_KEYS), ...limitProblems('update', rule.update, WINDOW_KEYS));
  return out;
}

/**
 * What is wrong with a whole policy, as "platform: problem" sentences. Beyond ruleProblems(), every platform needs a reason,
 * and a paced platform needs at least one limit that can refuse a new item.
 */
export function validatePolicy(policy) {
  if (!isObject(policy) || !isObject(policy.platforms)) return ['the policy needs a "platforms" object'];
  const out = [];
  if (policy.defaults !== undefined && !isObject(policy.defaults)) out.push('defaults must be an object');
  else out.push(...limitProblems('defaults.update', policy.defaults?.update, WINDOW_KEYS));
  for (const [k, r] of Object.entries(policy.platforms)) {
    const problems = ruleProblems(r);
    if (isObject(r)) {
      if (typeof r.reason !== 'string' || !r.reason.trim()) problems.push('needs a reason: why these limits, in a sentence');
      if (r.sources !== undefined && !Array.isArray(r.sources)) problems.push('sources must be a list');
      const paced = r.mode !== 'record';
      const hasLimit = r.totalPerMonth !== undefined || (isObject(r.new) && Object.keys(r.new).some((x) => x !== 'noRepeatDays' && r.new[x] !== false));
      if (paced && !hasLimit) problems.push('a paced platform needs at least one limit on new items (or "mode": "record")');
    }
    out.push(...problems.map((p) => `${k}: ${p}`));
  }
  return out;
}

/**
 * { ok, why, platform, mode, status } for sending `item` to `platform` as `kind` at `now`.
 *
 * Pure when `policy`, `ledger` and `hold` are given (pass `hold: null` for "no hold"); otherwise it reads them from the
 * paths in paths(opts). It never throws for something it could not read: that is a refusal.
 */
export function check(platform, item, opts = {}) {
  const { kind = 'new', channel, now = Date.now() } = opts;
  let { policy, ledger, hold } = opts;
  let policyFile = null;
  if (!policy) {
    policyFile = paths(opts).policyFile;
    try { policy = loadPolicy(opts); } catch (e) { return { ok: false, platform, why: `the policy cannot be read (${policyFile}): ${e.message}` }; }
  }
  if (!isObject(policy) || !isObject(policy.platforms) || !own(policy.platforms, platform)) {
    return { ok: false, platform, why: `"${platform}" is not in the policy${policyFile ? ` (${policyFile})` : ''}: add it, with its limits and the reason for them, before publishing there` };
  }
  const rule = policy.platforms[platform];
  const name = (isObject(rule) && rule.name) || platform;
  const out = (ok, why) => ({ ok, why, platform, mode: rule.mode || 'paced', status: rule.status || 'set' });
  const problems = [...ruleProblems(rule), ...limitProblems('defaults.update', isObject(policy.defaults) ? policy.defaults.update : undefined, WINDOW_KEYS)];
  if (problems.length) return { ok: false, platform, why: `the policy entry for "${platform}" cannot be enforced as written: ${problems.join('; ')}` };

  if (rule.mode === 'record') return out(true, `record-only (${rule.note || rule.reason || 'counted, never refused'})`.slice(0, 160));
  if (hold === undefined) {
    try { hold = readHold(rule, opts); } catch (e) { return out(false, `the hold file for ${name} cannot be checked: ${e.message}`); }
  }
  if (hold) return out(false, `${name} is on HOLD${hold.since ? ` since ${hold.since}` : ''}: ${hold.why || 'no reason given'} (to lift it, delete ${hold.file || rule.hold || 'the hold file'})`);
  if (!item) return out(false, 'no item named');
  const t = typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(t)) return out(false, `the time of the check is not a date: ${JSON.stringify(now)}`);
  if (!ledger) {
    try { ledger = readLedger(platform, { ...opts, policy }); } catch (e) { return out(false, `the ledger cannot be read: ${e.message}`); }
  }
  ledger = ledger.filter((e) => e.platform === platform && (channel === undefined || e.channel === channel));

  const sent = (k) => ledger.filter((e) => e.action === 'sent' && (!k || e.kind === k) && ts(e) <= t);
  const within = (list, ms) => list.filter((e) => t - ts(e) < ms);
  const nextAt = (list, ms, n) => { const s = list.map(ts).sort((a, b) => a - b); return hhmm(s[s.length - n] + ms); };
  const limit = (list, n, ms, label) => {
    if (n === undefined) return null;
    const w = within(list, ms);
    if (w.length < n) return null;
    return n === 0 ? `the limit for ${label} is 0` : `${w.length} ${label} already (limit ${n}); the next after ${nextAt(w, ms, n)}`;
  };
  const windows = (list, limits, what) => {
    for (const [key, ms, span] of WINDOWS) {
      const why = limit(list, limits[key], ms, `${what} in ${span}`);
      if (why) return why;
    }
    return null;
  };

  if (rule.totalPerMonth !== undefined) {
    const why = limit(sent(), rule.totalPerMonth, 30 * DAY, `submissions (new and updates) to ${name} in 30 days`);
    if (why) return out(false, why);
  }
  if (kind === 'update') {
    const u = { ...(policy.defaults?.update || {}), ...(rule.update || {}) };
    const ups = sent('update');
    const why = windows(ups, u, `updates to ${name}`);
    return why ? out(false, `${why}: spread updates out`) : out(true, `an update (${within(ups, DAY).length} in 24 h)`);
  }
  if (kind !== 'new') return out(false, `unknown kind "${kind}" (new or update)`);

  const n = rule.new || {};
  const news = sent('new');
  const repeatDays = n.noRepeatDays ?? DEFAULT_NO_REPEAT_DAYS;
  const again = news.find((e) => e.item === item && t - ts(e) < repeatDays * DAY);
  if (again) return out(false, `${item} was sent to ${name} as new on ${ymd(ts(again))}: no re-upload within ${repeatDays} days (change it with the platform's own edit, as an update)`);
  const closed = new Set(ledger.filter((e) => ['live', 'rejected', 'cancelled'].includes(e.action)).map((e) => e.item));
  const live = ledger.some((e) => e.action === 'live');
  if (n.firstLiveBeforeNext && news.length && !live) {
    const first = news.slice().sort((a, b) => ts(a) - ts(b))[0];
    return out(false, `nothing on ${name} is live yet (first sent: ${first.item}, ${ymd(ts(first))}): one item until the first is live (mark it: publish-pace live ${platform} <item>)`);
  }
  const pending = news.filter((e) => !closed.has(e.item));
  if (n.maxPending !== undefined && pending.length >= n.maxPending) {
    return out(false, `${pending.length} item(s) on ${name} still pending review (limit ${n.maxPending}): ${pending.slice(0, 4).map((e) => e.item).join(', ')}${pending.length > 4 ? ', ...' : ''}`);
  }
  if (n.minGapDays !== undefined && news.length) {
    const last = Math.max(...news.map(ts));
    if (t - last < n.minGapDays * DAY) return out(false, `${name} had a new item on ${ymd(last)}: at least ${n.minGapDays} days apart (next on ${ymd(last + n.minGapDays * DAY)})`);
  }
  const why = windows(news, n, `new items on ${name}`);
  if (why) return out(false, why);
  return out(true, news.length ? `${within(news, 7 * DAY).length} new on ${name} in 7 days, inside the limits` : `${name}'s first item`);
}

/** Was `item` already sent to `platform` as new? For a tool that is run again on a page it made before. */
export function known(platform, item, opts = {}) {
  const { channel } = opts;
  return (opts.ledger || readLedger(platform, opts)).some((e) => e.platform === platform && e.item === item && e.kind === 'new' && e.action === 'sent' && (channel === undefined || e.channel === channel));
}

/** Append one event, after the platform confirms. Returns the entry. Throws for an unknown platform, kind or action. */
export function record(platform, item, opts = {}) {
  const { kind = 'new', action = 'sent', channel, tool, note, at = new Date().toISOString() } = opts;
  const policy = opts.policy || loadPolicy(opts);
  if (!own(policy.platforms, platform)) throw new Error(`"${platform}" is not in the policy (${paths(opts).policyFile})`);
  if (!item || typeof item !== 'string') throw new Error('record() needs an item name');
  if (!ACTIONS.includes(action)) throw new Error(`unknown action "${action}" (${ACTIONS.join(', ')})`);
  if (!KINDS.includes(kind)) throw new Error(`unknown kind "${kind}" (${KINDS.join(', ')})`);
  if (typeof at !== 'string' || !Number.isFinite(ts({ at }))) throw new Error(`"at" is not an ISO date: ${JSON.stringify(at)}`);
  const e = { at, platform, item, kind, action };
  if (channel !== undefined) e.channel = channel;
  if (tool) e.tool = tool;
  if (note) e.note = note;
  const rule = policy.platforms[platform];
  const file = isObject(rule) && rule.mode === 'record' ? recordFile(platform, opts) : paths(opts).ledgerFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(e)}\n`);
  return e;
}
/** The platform approved it: this is what lets the next one go under firstLiveBeforeNext and maxPending. */
export const markLive = (platform, item, o = {}) => record(platform, item, { ...o, action: 'live' });
/** It will not go live: frees the pending count, and is not "live". */
export const markRejected = (platform, item, o = {}) => record(platform, item, { ...o, action: 'rejected' });
export const markCancelled = (platform, item, o = {}) => record(platform, item, { ...o, action: 'cancelled' });

/** Print REFUSED with the reason and exit (2 by default). */
export function refuse(r, code = 2) {
  console.log(`REFUSED: ${r.platform}: ${r.why}`);
  process.exit(code);
}

/** check() and refuse() in one: exits 2 when refused; prints one line and returns the result when allowed. */
export function gate(platform, item, opts = {}) {
  const r = check(platform, item, opts);
  if (!r.ok) refuse(r);
  console.log(`  ok   publishing pace (${platform}): ${r.why}`);
  return r;
}

/** Counts of what was sent, per "platform[/channel] kind" per day, for a status view. */
export function countsByDay(entries, { days = 14, now = Date.now() } = {}) {
  const out = {};
  for (const e of entries) {
    if (e.action !== 'sent' || !Number.isFinite(ts(e)) || now - ts(e) > days * DAY) continue;
    const k = `${e.platform}${e.channel ? `/${e.channel}` : ''} ${e.kind}`;
    const d = ymd(ts(e));
    (out[k] ??= {})[d] = (out[k][d] || 0) + 1;
  }
  return out;
}
