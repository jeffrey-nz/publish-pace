#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = `publish-pace: a fail-closed throttle for anything that publishes to a store or platform.

  publish-pace [table]                       the policy: one line per platform (mode, status, limits, hold)
  publish-pace status [--days 14]            the ledger: counts per platform/channel per day, and each hold
  publish-pace check <platform> <item> [--update] [--channel <c>] [--known-ok]
                                             PASSED or REFUSED. Run it before you publish.
                                             --known-ok: an item already sent there as new exits 3 ("not a new item")
  publish-pace record <platform> <item> [--update | --kind <new|update|publish>] [--channel <c>]
                      [--note "..."] [--tool <name>] [--at <iso>] [--live]
                                             after the platform confirms; --live also marks it live
  publish-pace live <platform> <item>        the platform approved it (lets the next one go)
  publish-pace rejected <platform> <item>    it will not go live (frees the pending count)
  publish-pace cancelled <platform> <item>   the same, when you withdrew it
  publish-pace validate                      check the policy file itself
  publish-pace init                          write a starter publish-pace.json (never overwrites)

Options for every command:
  --policy <file>   the policy            (PUBLISH_PACE_POLICY, default ./publish-pace.json)
  --home <dir>      hold files are relative to it; the ledger lives in it
                                          (PUBLISH_PACE_HOME, default the policy's folder)
  --ledger <file>   the ledger            (PUBLISH_PACE_LEDGER, default <home>/publish-pace-ledger.jsonl)
  -h, --help        this text, and nothing else
  --version

Exit codes: 0 allowed or done, 1 usage or configuration error, 2 REFUSED, 3 already published (check --known-ok).`;

const argv = process.argv.slice(2);

// Asking what a command does must never run it: help is answered before anything is read or imported.
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const fail = (msg) => { console.log(`FAILED: ${msg} (see --help)`); process.exit(1); };

if (argv.includes('--version')) {
  console.log(JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8')).version);
  process.exit(0);
}

const VALUE = new Set(['channel', 'note', 'at', 'days', 'tool', 'policy', 'home', 'ledger', 'kind']);
const BOOL = new Set(['update', 'live', 'known-ok']);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) { pos.push(a); continue; }
  const eq = a.indexOf('=');
  const name = a.slice(2, eq < 0 ? undefined : eq);
  if (BOOL.has(name) && eq < 0) flags[name] = true;
  else if (VALUE.has(name)) {
    const v = eq < 0 ? argv[++i] : a.slice(eq + 1);
    if (v === undefined) fail(`--${name} needs a value`);
    flags[name] = v;
  } else fail(`unknown option ${a}`);
}

const { check, record, known, loadPolicy, readAll, readHold, countsByDay, paths, validatePolicy, KINDS } = await import('../index.js');

const where = { policyFile: flags.policy, home: flags.home, ledgerFile: flags.ledger };
const p = paths(where);
const [cmd = 'table', platform, item] = pos;

if (cmd === 'init') {
  if (fs.existsSync(p.policyFile)) fail(`${p.policyFile} already exists: not overwritten`);
  fs.mkdirSync(path.dirname(p.policyFile), { recursive: true });
  fs.copyFileSync(path.join(HERE, '..', 'policy.example.json'), p.policyFile);
  console.log(`PASSED: wrote ${p.policyFile}. Replace the example platforms with your own, then run: publish-pace validate`);
  process.exit(0);
}

// check answers for itself when the policy cannot be read: that is a refusal, not a crash.
let policy = null;
try { policy = loadPolicy(where); } catch (e) {
  if (cmd === 'check' && platform && item) { console.log(`REFUSED: ${platform}: the policy cannot be read (${p.policyFile}): ${e.message}`); process.exit(2); }
  fail(`the policy cannot be read (${p.policyFile}): ${e.message}. Start one with: publish-pace init`);
}
const opts = { ...where, policy };
const rules = Object.entries(policy.platforms);
const isRule = (r) => r !== null && typeof r === 'object';

function limitsOf(r) {
  if (!isRule(r)) return 'not an entry';
  if (r.mode === 'record') return 'record-only';
  const n = r.new || {};
  const u = { ...(policy.defaults?.update || {}), ...(r.update || {}) };
  const spans = [['perHour', 'h'], ['perDay', 'day'], ['perWeek', 'week'], ['perMonth', '30d']];
  const bits = [];
  if (n.firstLiveBeforeNext) bits.push('first live before next');
  if (n.maxPending !== undefined) bits.push(`max ${n.maxPending} pending`);
  for (const [k, w] of spans) if (n[k] !== undefined) bits.push(`${n[k]}/${w}`);
  if (n.minGapDays) bits.push(`${n.minGapDays}d apart`);
  bits.push(`no re-upload ${n.noRepeatDays ?? 30}d`);
  if (r.totalPerMonth !== undefined) bits.push(`${r.totalPerMonth} submissions/30d in all`);
  const ups = spans.filter(([k]) => u[k] !== undefined).map(([k, w]) => `${u[k]}/${w}`);
  bits.push(ups.length ? `updates ${ups.join(' ')}` : 'updates not limited');
  return bits.join(', ');
}
const holdOf = (r) => { try { return isRule(r) ? readHold(r, opts) : null; } catch { return { why: 'the hold file cannot be checked' }; } };

if (cmd === 'table' || cmd === 'policy') {
  if (pos.length > 1) fail(`"${cmd}" takes no arguments`);
  for (const [k, r] of rules) {
    const hold = holdOf(r);
    console.log(`  ${k.padEnd(20)} ${String((isRule(r) && r.mode) || 'paced').padEnd(6)} ${String((isRule(r) && r.status) || 'set').padEnd(8)} ${limitsOf(r)}${hold ? `  HOLD since ${hold.since || '?'}` : ''}`);
  }
  const problems = validatePolicy(policy);
  for (const x of problems) console.log(`  PROBLEM ${x}`);
  if (problems.length) { console.log(`FAILED: ${problems.length} problem(s) in ${p.policyFile}`); process.exit(1); }
  console.log(`PASSED: ${rules.length} platform(s) in ${p.policyFile}; ledger ${p.ledgerFile}`);
  process.exit(0);
}

if (cmd === 'validate') {
  const problems = validatePolicy(policy);
  for (const x of problems) console.log(`  PROBLEM ${x}`);
  console.log(problems.length ? `FAILED: ${problems.length} problem(s) in ${p.policyFile}` : `PASSED: ${rules.length} platform(s) in ${p.policyFile}, each enforceable as written`);
  process.exit(problems.length ? 1 : 0);
}

if (cmd === 'status') {
  const days = Number(flags.days ?? 14);
  if (!Number.isFinite(days) || days <= 0) fail('--days needs a number above 0');
  let entries;
  try { entries = readAll(opts); } catch (e) { fail(`the ledger cannot be read: ${e.message}`); }
  const c = countsByDay(entries, { days });
  for (const k of Object.keys(c).sort()) console.log(`  ${k.padEnd(34)} ${Object.entries(c[k]).sort().map(([d, n]) => `${d.slice(5)}:${n}`).join(' ')}`);
  for (const [k, r] of rules) { const h = holdOf(r); if (h) console.log(`  HOLD ${k}: since ${h.since || '?'}: ${h.why || ''}`); }
  console.log(`PASSED: ${entries.length} ledger entries read (${p.ledgerFile}), last ${days} days shown`);
  process.exit(0);
}

const ACTION_OF = { record: 'sent', live: 'live', rejected: 'rejected', cancelled: 'cancelled' };
if (cmd !== 'check' && !ACTION_OF[cmd]) fail(`unknown command "${cmd}"`);
if (!platform || !item) fail('name a platform and an item');
if (pos.length > 3) fail(`unexpected argument "${pos[3]}"`);
if (flags.update && flags.kind && flags.kind !== 'update') fail('--update and --kind disagree');
const kind = flags.kind || (flags.update ? 'update' : 'new');
if (!KINDS.includes(kind)) fail(`unknown kind "${kind}" (${KINDS.join(', ')})`);

if (!Object.prototype.hasOwnProperty.call(policy.platforms, platform)) {
  console.log(`REFUSED: "${platform}" is not in ${p.policyFile} (${Object.keys(policy.platforms).join(', ')})`);
  process.exit(2);
}

if (cmd === 'check') {
  let seen = false;
  if (flags['known-ok']) {
    try { seen = known(platform, item, { ...opts, channel: flags.channel }); } catch (e) { console.log(`REFUSED: ${platform}: the ledger cannot be read: ${e.message}`); process.exit(2); }
  }
  if (seen) { console.log(`PASSED: ${item} is already published on ${platform}: not a new item`); process.exit(3); }
  const r = check(platform, item, { ...opts, kind, channel: flags.channel });
  console.log(r.ok ? `PASSED: ${item} may go to ${platform} (${kind}): ${r.why}` : `REFUSED: ${platform}: ${r.why}`);
  process.exit(r.ok ? 0 : 2);
}

const o = { ...opts, kind, channel: flags.channel, note: flags.note, tool: flags.tool || 'publish-pace cli', ...(flags.at ? { at: flags.at } : {}) };
const alsoLive = cmd === 'record' && flags.live;
try {
  const e = record(platform, item, { ...o, action: ACTION_OF[cmd] });
  if (alsoLive) record(platform, item, { ...o, action: 'live' });
  console.log(`PASSED: recorded ${JSON.stringify(e)}${alsoLive ? ' (and live)' : ''}`);
} catch (e) {
  fail(e.message);
}
