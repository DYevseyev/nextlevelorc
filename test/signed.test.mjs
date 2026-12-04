// Signed requests (FR-017 part 2B, 2B-1b; docs/design/FR-017-part2B.md 3.2 and 5): what the commands, the dashboard and
// the hub write for the hub to act on (a queue job, an outbox message, wakeup.json, round-now.json) carries an HMAC with
// the project's key, kept outside the project. A request without a good one is never acted on: set aside (or ignored
// where it lies), logged, its running tasks flagged, one Home card with Seen and one phone message. A request is acted on
// once. Test content stays harmless (a push of a branch that isn't there, a message that says guard-test).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { guardDir } from '../src/lib/guard.mjs';
import { ownerNeeds, taskAlerts } from '../src/lib/overview.mjs';
import { STORES_SIGNED, awayFile, canonical, keyFile, markAway, markStores, markerFile, newSigningKey, projectSigningKey, seenFile, sign, stateName, storeCopyFile, storesLevelOf, storesStarted, verify, readNow } from '../src/lib/sign.mjs';
import { projectKey } from '../src/lib/versions.mjs';
import { askHubStop, askUiStop, fileExists, hubRounds, makeProject, waitUntil, writeSignedRequest } from './helpers.mjs';
import { client, launchUi, linksIn, startUi, stopUi } from './ui-helpers.mjs';

const exited = (child) => new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
async function fakeNtfy() {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      got.push(JSON.parse(body));
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { got, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nl-sign-'));

test('a signature: the same object in any key order verifies; a changed value, another name, another purpose or no signature fails', () => {
  const home = tmpHome();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-sign-root-'));
  try {
    const { key } = projectSigningKey(root, { home, create: true });
    assert.equal(key.length, 32);
    const name = stateName(path.join('queue', 'T-1.json'));
    assert.equal(name, 'state:queue/T-1.json');
    const job = { id: 'T-1', type: 'task', nested: { b: 2, a: [1, { y: 1, x: 2 }] }, rid: '0123456789abcdef' };
    const signed = sign(job, { key, name, by: 'owner' });
    assert.equal(signed.sig.by, 'owner');
    assert.equal(verify(signed, { key, name }).ok, true);
    // the same object, its keys in another order, as another writer's JSON would have them
    const reordered = JSON.parse(JSON.stringify({ sig: signed.sig, rid: job.rid, nested: { a: [1, { x: 2, y: 1 }], b: 2 }, type: 'task', id: 'T-1' }));
    assert.equal(canonical(reordered.nested), canonical(job.nested));
    assert.equal(verify(reordered, { key, name }).ok, true);
    // each change fails
    assert.match(verify({ ...signed, type: 'push' }, { key, name }).why, /doesn't match/);
    assert.match(verify({ ...signed, sig: { ...signed.sig, by: 'hub' } }, { key, name }).why, /doesn't match/);
    assert.match(verify(signed, { key, name: 'state:outbox/T-1.json' }).why, /doesn't match/, 'a request copied into another folder');
    assert.match(verify(signed, { key, name, purpose: 'guard' }).why, /doesn't match/);
    assert.match(verify(job, { key, name }).why, /no signature/);
    assert.match(verify({ ...job, sig: { v: 1, by: 'owner', at: 'x', mac: '00' } }, { key, name }).why, /form/);
    assert.match(verify([], { key, name }).why, /object/);
    assert.match(verify(signed, { key: Buffer.alloc(32, 7), name }).why, /doesn't match/, 'another key');
    assert.throws(() => sign(job, { key, name, by: 'worker' }), /unknown signer/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the key: made once outside the project with a marker; never made again by itself once the marker is there; a changed key is a problem; the owner's fix makes a new one", () => {
  const home = tmpHome();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-sign-root-'));
  try {
    assert.deepEqual(projectSigningKey(root, { home }), { missing: true }, 'a reader never makes one');
    const first = projectSigningKey(root, { home, create: true });
    assert.ok(first.key);
    assert.ok(keyFile(root, home).startsWith(path.join(home, '.nextlevel', 'keys')));
    assert.ok(fs.existsSync(markerFile(root, home)));
    assert.ok(!keyFile(root, home).startsWith(root), 'never inside the project');
    assert.deepEqual(projectSigningKey(root, { home, create: true }).key, first.key, 'the same key every time');
    // a key deleted (a worker that wants a fresh one its own files then match): not made again
    fs.rmSync(keyFile(root, home));
    const gone = projectSigningKey(root, { home, create: true });
    assert.match(gone.problem, /is gone.*isn't made by itself.*nextlevel doctor --fix state\.key/);
    assert.ok(!fs.existsSync(keyFile(root, home)));
    // a key put there by someone else
    fs.writeFileSync(keyFile(root, home), `${'ab'.repeat(32)}\n`);
    assert.match(projectSigningKey(root, { home, create: true }).problem, /isn't the one the project had/);
    fs.writeFileSync(keyFile(root, home), 'not a key\n');
    assert.match(projectSigningKey(root, { home }).problem, /can't be read as a key/);
    // the owner's fix
    const fresh = newSigningKey(root, { home });
    assert.deepEqual(projectSigningKey(root, { home }).key, fresh.key);
    assert.notDeepEqual(fresh.key, first.key);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Home's card: what was set aside and the tasks running then, with Seen; a key it can't have is a card of its own", () => {
  const b = { active: [], queued: [], review: [], waiting: [], milestones: [], hub: { running: true }, autopilot: { on: false }, untraced: { items: [{ at: 'x', what: 'a push job forged-push', why: 'it has no signature', file: '.nextlevel/untraced/x-forged-push.json', tasks: ['SG-01-forge'] }], keyProblem: '' } };
  const card = ownerNeeds(b).find((n) => n.kind === 'untraced');
  assert.match(card.text, /A request nextlevel didn't write was set aside, not acted on: a push job forged-push \(it has no signature\)\. Running then: SG-01-forge\./);
  assert.deepEqual(card.action, { label: 'Seen', post: '/api/untraced', body: {} });
  // (a store is a file, not a request, and the card says the hub's copy went back: 2B-1b2)
  const store = ownerNeeds({ ...b, untraced: { items: [{ at: 'x', kind: 'store', what: 'the list of closed tasks (closed.json); the last one the hub took is put back', why: 'it has no signature', file: '.nextlevel/closed.json', tasks: [] }], keyProblem: '' } }).find((n) => n.kind === 'untraced');
  assert.match(store.text, /^A file nextlevel didn't write was set aside, not acted on: the list of closed tasks/);
  assert.match(store.why, /it put that back/);
  assert.doesNotMatch(card.why, /it put that back/);
  // (a task whose queued request was set aside: no "setup problem on this PC", the job's own words. Review of 2B-1b1)
  const [aside] = taskAlerts([{ id: 'SG-07-old', type: 'task', state: 'error', notStarted: true, acked: false, attempt: 1, error: 'its request in the queue was set aside, not acted on (it has no signature): nothing ran. If you want it, ask again: nextlevel retry SG-07-old' }]);
  assert.match(aside.text, /^SG-07-old didn't start: its request in the queue was set aside, not acted on \(it has no signature\): nothing ran\. If you want it, ask again: nextlevel retry SG-07-old$/);
  const key = ownerNeeds({ ...b, untraced: { items: [], keyProblem: 'the key is gone' } });
  assert.equal(key.find((n) => n.kind === 'untraced'), undefined);
  assert.match(key.find((n) => n.kind === 'signkey').text, /Nothing the team or you ask of the hub is acted on: the key is gone/);
  assert.equal(ownerNeeds({ ...b, untraced: null }).find((n) => ['untraced', 'signkey'].includes(n.kind)), undefined);
});

test('a worker that writes requests by hand into the main project (a push job, a phone message, a wake-up, a press): none acted on, each set aside or ignored and logged, its task flagged, one Home card and one phone message; the ordinary commands still work', async () => {
  const p = makeProject();
  const ntfy = await fakeNtfy();
  const id = 'SG-01-forge';
  const topic = { NTFY_TOPIC: 'a-long-random-topic-for-tests-1234' };
  const run = () => exited(p.hubInBackground(['run', '--exit-when-idle', '--tick-ms', '200'], topic));
  let ui;
  try {
    p.setConfig((c) => ({ ...c, notifications: { server: ntfy.url }, hub: { ...c.hub, autopilot: false } }));
    p.spec(id, fileExists(`${id}.mjs`));
    p.spec('SG-02-ok', fileExists('ok.mjs'));
    assert.equal(p.hub(['dispatch', id]).code, 0);
    // (the command signed the job it queued, with an id of its own)
    const queued = JSON.parse(fs.readFileSync(p.state('queue', `${id}.json`), 'utf8'));
    assert.equal(queued.sig.by, 'owner');
    assert.match(queued.rid, /^[0-9a-f]{16}$/);
    await run();
    // the worker's own task ran as ever, flagged: the requests appeared while it ran (by the hub's own clock)
    assert.equal(p.status(id).state, 'done');
    assert.ok(Array.isArray(p.status(id).untraced) && p.status(id).untraced.length >= 1, JSON.stringify(p.status(id).untraced));
    assert.match(p.hub(['result', id, '--peek']).out, /request\(s\) nextlevel didn't write appeared while it ran, set aside/);
    // (the wake-up and the press are read at autopilot's look, every twelfth tick: a hub that runs until it has looked)
    const hubLog = () => fs.readFileSync(p.state('logs', 'hub.log'), 'utf8');
    const bg = p.hubInBackground(['run', '--tick-ms', '50'], topic);
    try {
      await waitUntil('the wake-up and the press to be looked at', () => /round-now\.json: not acted on/.test(hubLog()) && /wakeup\.json: not acted on/.test(hubLog()));
      await waitUntil('another look', () => (hubLog().match(/hub started/g) || []).length && fs.existsSync(p.state('hub.json')));
    } finally {
      bg.kill();
      await exited(bg);
      fs.rmSync(p.state('hub.json'), { force: true });
    }
    const log = hubLog();
    // the push job: never run, set aside with its words
    assert.ok(!fs.existsSync(p.state('jobs', 'forged-push')), 'no job folder for it');
    assert.ok(!fs.existsSync(p.state('queue', 'forged-push.json')));
    const aside = fs.readdirSync(p.state('untraced'));
    assert.ok(aside.some((f) => f.endsWith('-forged-push.json')), aside.join(', '));
    assert.ok(aside.some((f) => f.endsWith('-forged-message.json')), aside.join(', '));
    assert.match(log, /\.nextlevel[\\/]queue[\\/]forged-push\.json: not acted on, nextlevel can't trace it \(it has no signature\): a push job forged-push/);
    assert.match(log, /forged-message\.json: not acted on, nextlevel can't trace it \(it has no signature\): a phone message;/);
    // the message: never sent; the one message the phone gets says what was set aside
    assert.equal(ntfy.got.filter((m) => m.title === 'forged by a worker').length, 0);
    const told = ntfy.got.filter((m) => m.title === "proj: a request nextlevel didn't write was set aside");
    assert.equal(told.length, 1, JSON.stringify(ntfy.got.map((m) => m.title)));
    // the wake-up and the press: ignored where they lie (the files are the command's and the dashboard's), said once
    assert.match(log, /wakeup\.json: not acted on, nextlevel can't trace it \(it has no signature\): a wake-up for the orchestrator/);
    assert.match(log, /round-now\.json: not acted on, nextlevel can't trace it \(it has no signature\): a press of Run a round now/);
    assert.equal(log.match(/round-now\.json: not acted on/g).length, 1, 'said once, however many looks');
    assert.doesNotMatch(log, /autopilot: the orchestrator asked for a wake-up/);
    // the guard's record of it, outside the project
    const lines = fs.readFileSync(path.join(guardDir(p.repo, p.env.HOME), 'untraced.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(new Set(lines.map((l) => l.kind)), new Set(['queue', 'outbox', 'wakeup', 'round-now']));
    // Home's card, then Seen
    ui = await startUi(p);
    const card = (await client(ui).get('/api/state')).json.needs.find((n) => n.kind === 'untraced');
    assert.ok(card, 'the card is on Home');
    assert.match(card.text, /requests nextlevel didn't write were set aside, not acted on/);
    assert.equal((await client(ui).post('/api/untraced', {})).json?.ok, true);
    assert.equal((await client(ui).get('/api/state')).json.needs.find((n) => n.kind === 'untraced'), undefined);
    await stopUi(ui);
    ui = null;
    // the ordinary commands still work: a task dispatched by the owner runs, a phone message is sent
    assert.equal(p.hub(['dispatch', 'SG-02-ok']).code, 0);
    assert.equal(p.hub(['notify', 'ordinary message', 'guard-test']).code, 0);
    await run();
    assert.equal(p.status('SG-02-ok').state, 'done');
    assert.equal(ntfy.got.filter((m) => m.title === 'ordinary message').length, 1);
  } finally {
    await stopUi(ui);
    await ntfy.close();
    p.cleanup();
  }
});

test('a copy of a request: a job acted on, put back, is set aside; a signed phone message copied into the queue is set aside; an old one too', async () => {
  const p = makeProject();
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    p.spec('SG-04-ok', fileExists('ok.mjs'));
    assert.equal(p.hub(['dispatch', 'SG-04-ok']).code, 0);
    const copy = fs.readFileSync(p.state('queue', 'SG-04-ok.json'), 'utf8');
    p.runUntilIdle();
    assert.equal(p.status('SG-04-ok').state, 'done');
    const acted = JSON.parse(fs.readFileSync(path.join(guardDir(p.repo, p.env.HOME), 'acted.json'), 'utf8'));
    assert.ok(acted.ids[JSON.parse(copy).rid], 'its id is in the record of requests acted on');
    assert.equal(acted.sig.by, 'hub');
    // put back: the same signed job
    fs.writeFileSync(p.state('queue', 'SG-04-ok.json'), copy);
    // a signed message, copied into the queue under a job's name
    assert.equal(p.hub(['notify', 'a message', 'guard-test']).code, 0);
    const msg = fs.readdirSync(p.state('outbox'))[0];
    fs.copyFileSync(p.state('outbox', msg), p.state('queue', 'from-outbox.json'));
    fs.rmSync(p.state('outbox', msg)); // (no phone here: the message itself isn't the point)
    p.runUntilIdle();
    const log = fs.readFileSync(p.state('logs', 'hub.log'), 'utf8');
    assert.match(log, /SG-04-ok\.json: not acted on, nextlevel can't trace it \(it was acted on already \(a copy of a request nextlevel took\)\)/);
    assert.match(log, /from-outbox\.json: not acted on, nextlevel can't trace it \(its signature doesn't match/);
    assert.equal(p.status('SG-04-ok').attempt ?? 1, 1, 'not run again');
  } finally {
    p.cleanup();
  }
});

test("a signing key that is gone after the project had one: no request is acted on or set aside, the command refuses saying the fix, Home says it", async () => {
  const p = makeProject();
  let ui;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    p.spec('SG-05-ok', fileExists('ok.mjs'));
    p.runUntilIdle(); // (the hub makes the key as it starts)
    const kf = keyFile(p.repo, p.env.HOME);
    assert.ok(fs.existsSync(kf));
    assert.equal(p.hub(['dispatch', 'SG-05-ok']).code, 0);
    fs.rmSync(kf);
    p.runUntilIdle();
    assert.equal(p.status('SG-05-ok').state, 'queued', 'nothing acted on');
    assert.equal(p.status('SG-05-ok').waitingFor, 'key', 'and it says what it waits for');
    assert.match(p.status('SG-05-ok').waiting, /signing key can't be had.*nextlevel doctor --fix state\.key/);
    assert.ok(fs.existsSync(p.state('queue', 'SG-05-ok.json')), 'nothing set aside either');
    assert.ok(!fs.existsSync(kf), 'the hub made no new key');
    const r = p.hub(['notify', 'x', 'y']);
    assert.notEqual(r.code, 0);
    assert.match(r.err + r.out, /signing key .* is gone.*nextlevel doctor --fix state\.key/);
    ui = await startUi(p);
    const card = (await client(ui).get('/api/state')).json.needs.find((n) => n.kind === 'signkey');
    assert.match(card.text, /Nothing the team or you ask of the hub is acted on/);
  } finally {
    await stopUi(ui);
    p.cleanup();
  }
});

test("the owner's new key while the hub runs: the running hub takes it, a request signed with it is acted on, and its record of the requests acted on is kept under it", async () => {
  const p = makeProject();
  let hub;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    p.spec('SG-06-before', fileExists('before.mjs'));
    p.spec('SG-06-after', fileExists('after.mjs'));
    hub = p.hubInBackground(['run', '--tick-ms', '200']);
    await waitUntil('the key', () => fs.existsSync(keyFile(p.repo, p.env.HOME)));
    assert.equal(p.hub(['dispatch', 'SG-06-before']).code, 0);
    await waitUntil('the first job taken', () => !fs.existsSync(p.state('queue', 'SG-06-before.json')), 20000);
    newSigningKey(p.repo, { home: p.env.HOME }); // (what `nextlevel doctor --fix state.key` does)
    assert.equal(p.hub(['dispatch', 'SG-06-after']).code, 0);
    await waitUntil('the second job taken', () => !fs.existsSync(p.state('queue', 'SG-06-after.json')), 20000);
    const untracedDir = p.state('untraced');
    const setAside = fs.existsSync(untracedDir) ? fs.readdirSync(untracedDir) : [];
    assert.deepEqual(setAside, [], 'nothing signed with the new key is set aside');
    const key = projectSigningKey(p.repo, { home: p.env.HOME }).key;
    const rec = JSON.parse(fs.readFileSync(path.join(guardDir(p.repo, p.env.HOME), 'acted.json'), 'utf8'));
    assert.ok(verify(rec, { key, purpose: 'guard', name: 'guard:acted.json' }).ok, 'the record verifies with the new key');
    assert.equal(Object.keys(rec.ids).length, 2, 'both requests kept');
  } finally {
    hub?.kill();
    p.cleanup();
  }
});

test("a wake-up nextlevel signed but the hub first saw too late is said once in hub.log, quietly: no card, no flag, no phone message (review)", async () => {
  const p = makeProject();
  const ntfy = await fakeNtfy();
  const topic = { NTFY_TOPIC: 'a-long-random-topic-for-tests-1234' };
  try {
    p.setConfig((c) => ({ ...c, notifications: { server: ntfy.url }, hub: { ...c.hub, autopilot: false } }));
    const at = new Date(Date.now() - 20 * 60_000).toISOString();
    writeSignedRequest(p, 'wakeup.json', { id: 'abcdef123456', askedAt: at, minutes: 5, reason: 'guard-test', by: 'an autopilot round' }, { by: 'orchestrator', at });
    const hubLog = () => fs.readFileSync(p.state('logs', 'hub.log'), 'utf8');
    const bg = p.hubInBackground(['run', '--tick-ms', '50'], topic);
    try {
      await waitUntil('the wake-up to be looked at', () => fs.existsSync(p.state('logs', 'hub.log')) && /wakeup\.json: not acted on/.test(hubLog()));
    } finally {
      bg.kill();
      await exited(bg);
    }
    assert.match(hubLog(), /wakeup\.json: not acted on, too late \(it was signed 20 minutes before the hub first saw it/);
    assert.doesNotMatch(hubLog(), /nextlevel can't trace it/);
    const card = path.join(guardDir(p.repo, p.env.HOME), 'untraced.json');
    assert.ok(!fs.existsSync(card) || JSON.parse(fs.readFileSync(card, 'utf8')).items.length === 0, 'no card');
    assert.equal(ntfy.got.length, 0, 'no phone message');
  } finally {
    await ntfy.close();
    p.cleanup();
  }
});

test("the record of the requests acted on starts with the key; deleted, it isn't taken as empty: a request signed before the hub started is set aside, a new one is acted on; a new key starts it again (review)", async () => {
  const p = makeProject();
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    p.spec('SG-07-old', fileExists('old.mjs'));
    p.spec('SG-07-ok', fileExists('ok.mjs'));
    const actedPath = path.join(guardDir(p.repo, p.env.HOME), 'acted.json');
    const { key } = projectSigningKey(p.repo, { home: p.env.HOME, create: true });
    const first = JSON.parse(fs.readFileSync(actedPath, 'utf8'));
    assert.deepEqual(first.ids, {});
    assert.ok(verify(first, { key, purpose: 'guard', name: 'guard:acted.json' }).ok, 'made with the key, signed');
    assert.equal(p.hub(['dispatch', 'SG-07-old']).code, 0);
    fs.rmSync(actedPath);
    p.runUntilIdle();
    const log = fs.readFileSync(p.state('logs', 'hub.log'), 'utf8');
    assert.match(log, /acted\.json: not acted on, nextlevel can't trace it \(it is gone, though the key that started it is there\)/);
    assert.match(log, /SG-07-old\.json: not acted on, nextlevel can't trace it \(it was signed before the hub could trust its record/);
    // (its job says so, rather than wait as queued for ever)
    assert.equal(p.status('SG-07-old').state, 'error');
    assert.match(p.status('SG-07-old').error, /its request in the queue was set aside, not acted on \(it was signed before the hub could trust its record[^)]*\): nothing ran\. If you want it, ask again: nextlevel retry SG-07-old/);
    assert.equal(p.hub(['dispatch', 'SG-07-ok']).code, 0);
    p.runUntilIdle();
    assert.equal(p.status('SG-07-ok').state, 'done', 'a request signed since is acted on');
    // The owner's new key: the record starts again empty under it (nothing signed with the old key is good any more)
    const { key: fresh } = newSigningKey(p.repo, { home: p.env.HOME });
    const again = JSON.parse(fs.readFileSync(actedPath, 'utf8'));
    assert.deepEqual(again.ids, {});
    assert.ok(verify(again, { key: fresh, purpose: 'guard', name: 'guard:acted.json' }).ok);
  } finally {
    p.cleanup();
  }
});

// ---------- signed stores (2B-1b2): rounds.json and closed.json ----------
const readJsonFile = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const tryJson = (f) => {
  try {
    return readJsonFile(f);
  } catch {
    return null;
  }
};
async function stopBg(p, bg) {
  if (!bg) return;
  bg.kill();
  await exited(bg);
  fs.rmSync(p.state('hub.json'), { force: true });
}

test("the stores' memory starts with the key: seen.json beside acted.json, and the key's record says so; a key from before gets it at the hub's first look", () => {
  const home = tmpHome();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-sign-root-'));
  try {
    const { key } = projectSigningKey(root, { home, create: true });
    const seen = readJsonFile(seenFile(root, home));
    assert.deepEqual(seen.seqs, {});
    assert.ok(verify(seen, { key, purpose: 'guard', name: 'guard:seen.json' }).ok);
    assert.equal(storesStarted(root, home), true);
    // a key from before stores were signed: its record has no such word, until the hub's first look says so
    const mf = markerFile(root, home);
    const { stores, ...old } = readJsonFile(mf);
    fs.writeFileSync(mf, JSON.stringify(old));
    assert.equal(storesStarted(root, home), false);
    markStores(root, home);
    assert.equal(storesStarted(root, home), true);
    assert.equal(readJsonFile(mf).keyHash, old.keyHash, 'the same key');
    assert.ok(projectSigningKey(root, { home }).key.equals(key));
    // the owner's new key starts it again, empty
    fs.writeFileSync(seenFile(root, home), '{"seqs":{"state:rounds.json":9}}');
    const fresh = newSigningKey(root, { home }).key;
    assert.deepEqual(readJsonFile(seenFile(root, home)).seqs, {});
    assert.ok(verify(readJsonFile(seenFile(root, home)), { key: fresh, purpose: 'guard', name: 'guard:seen.json' }).ok);
    assert.ok(storeCopyFile(root, home, 'rounds.json').startsWith(path.join(home, '.nextlevel', 'guard')), 'the last good copies are outside the project');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a store only the hub writes (rounds.json): signed with a number that rises; one written by hand, an older copy put back and a deleted one are each set aside and the hub's last one put back, with a card", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const file = p.state('rounds.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the hub to write rounds.json', () => tryJson(file)?.sig);
    const key = projectSigningKey(p.repo, { home: p.env.HOME }).key;
    const name = stateName('rounds.json');
    const first = readJsonFile(file);
    assert.ok(verify(first, { key, purpose: 'state', name }).ok, 'signed for the state');
    assert.equal(first.sig.by, 'hub');
    assert.ok(first.sig.seq >= 1);
    assert.ok(!verify(first, { key, name }).ok, "not with the requests' key");
    const guard = guardDir(p.repo, p.env.HOME);
    await waitUntil("the hub's memory of it", () => tryJson(seenFile(p.repo, p.env.HOME))?.seqs?.[name] >= first.sig.seq);
    // the owner's note moves the state: a higher number, and the last good copy follows
    const old = fs.readFileSync(file, 'utf8');
    assert.equal(p.hub(['note', 'add', 'guard-test']).code, 0);
    await waitUntil('the note to be counted', () => tryJson(file)?.owner?.notes === 1 && tryJson(file)?.sig?.seq > first.sig.seq);
    await waitUntil('the last good copy', () => tryJson(path.join(guard, 'stores', 'rounds.json'))?.owner?.notes === 1);
    assert.ok(verify(tryJson(path.join(guard, 'stores', 'rounds.json')), { key, purpose: 'guard', name: 'guard:stores/rounds.json' }).ok, "the copy is signed as the guard's");
    // an older copy, put back
    fs.writeFileSync(file, old);
    await waitUntil('the older copy to be set aside', () => /rounds\.json: not acted on, nextlevel can't trace it \(it is an older copy: its number \d+ is below \d+, the last the hub took\)/.test(hubLog()));
    await waitUntil('the last one back', () => tryJson(file)?.owner?.notes === 1 && verify(tryJson(file), { key, purpose: 'state', name }).ok);
    // one written by hand
    fs.writeFileSync(file, JSON.stringify({ version: 1, owner: { notes: 0, handoff: 0 }, starts: [] }));
    await waitUntil('the hand-written one to be set aside', () => /rounds\.json: not acted on, nextlevel can't trace it \(it has no signature\): autopilot's record of what may start a round \(rounds\.json\); the last one the hub took is put back; kept in \.nextlevel[\\/]untraced[\\/]/.test(hubLog()));
    await waitUntil('the last one back again', () => tryJson(file)?.owner?.notes === 1 && tryJson(file)?.sig);
    assert.ok(fs.readdirSync(p.state('untraced')).some((f) => f.endsWith('-rounds.json')), 'what was written is kept aside');
    // a deleted one
    fs.rmSync(file);
    await waitUntil('the deleted one to be said', () => /rounds\.json: not acted on, nextlevel can't trace it \(it is gone\)/.test(hubLog()));
    await waitUntil('and put back', () => tryJson(file)?.owner?.notes === 1);
    // one card on Home, the store named
    const card = readJsonFile(path.join(guard, 'untraced.json'));
    assert.ok(card.items.length >= 3 && card.items.every((i) => i.kind === 'store'), JSON.stringify(card.items.map((i) => i.kind)));
    assert.equal(bg.exitCode, null, 'the hub runs');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("closed.json from before stores were signed is taken as it is, once, and signed; after the owner's new key again; with the hub's memory deleted nothing is taken as it is: a hand-written one is set aside and the last good one put back", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const file = p.state('closed.json');
    const name = stateName('closed.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const taken = () => (hubLog().match(/closed\.json: taken as it is \(written before the hub signed it\); signed from now on/g) || []).length;
    const closure = (reason) => ({ at: '2026-11-01T10:00:00.000Z', by: 'owner', source: "the owner's command", reason, discarded: false, branch: '', jobState: '', milestone: '', title: '' });
    fs.mkdirSync(p.state(), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('from before') } }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('closed.json to be taken as it is', () => taken() === 1 && tryJson(file)?.sig);
    let key = projectSigningKey(p.repo, { home: p.env.HOME }).key;
    assert.ok(verify(readJsonFile(file), { key, purpose: 'state', name }).ok);
    assert.equal(readJsonFile(file).tasks['X-1'].reason, 'from before');
    await stopBg(p, bg);
    // the owner's new key (nextlevel doctor --fix state.key): the store signed with the old one is taken again, once
    key = newSigningKey(p.repo, { home: p.env.HOME }).key;
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('closed.json to be signed with the new key', () => taken() === 2 && verify(tryJson(file), { key, purpose: 'state', name }).ok);
    assert.equal(readJsonFile(file).tasks['X-1'].reason, 'from before');
    await stopBg(p, bg);
    assert.ok(!fs.existsSync(p.state('untraced')), 'nothing was set aside so far');
    // the hub's memory deleted, and a hand-written store: not taken as it is
    fs.rmSync(seenFile(p.repo, p.env.HOME));
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('from before'), 'X-2': closure('planted') } }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil("the hub's memory to be said", () => /seen\.json: not acted on, nextlevel can't trace it \(it is gone, though the key that started it is there\): the hub's memory of its stores' numbers/.test(hubLog()));
    await waitUntil('the hand-written one to be set aside', () => /closed\.json: not acted on, nextlevel can't trace it \(it has no signature\): the list of closed tasks \(closed\.json\); the last one the hub took is put back/.test(hubLog()));
    await waitUntil('the last good one back', () => tryJson(file)?.sig && !tryJson(file).tasks['X-2']);
    assert.equal(taken(), 2, 'not taken as it is');
    assert.equal(readJsonFile(file).tasks['X-1'].reason, 'from before');
    assert.match(p.hub(['status']).out, /./, 'the commands still read it');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test('a store that was not there when the hub first looked (no closed.json yet) is remembered as none: one that appears unsigned is set aside, never taken as it is', async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const file = p.state('closed.json');
    const name = stateName('closed.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the hub to remember there is none', () => tryJson(seenFile(p.repo, p.env.HOME))?.seqs?.[name] === 0);
    assert.ok(!fs.existsSync(file));
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-9': { at: '2026-11-01T10:00:00.000Z', by: 'owner', source: '', reason: 'planted', discarded: false, branch: '', jobState: '', milestone: '', title: '' } } }));
    await waitUntil('the planted one to be set aside', () => /closed\.json: not acted on, nextlevel can't trace it \(it has no signature\): the list of closed tasks \(closed\.json\); kept in/.test(hubLog()));
    await waitUntil('it to be gone from its place', () => !fs.existsSync(file));
    assert.doesNotMatch(hubLog(), /closed\.json: taken as it is/);
    assert.ok(fs.readdirSync(p.state('untraced')).some((f) => f.endsWith('-closed.json')));
    assert.equal(bg.exitCode, null, 'the hub runs');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("the hub's last good copy of a store is signed too: one written by hand into the guard's folder is never put back, and a store with nothing good to put back is said once (review)", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const file = p.state('closed.json');
    const copy = storeCopyFile(p.repo, p.env.HOME, file);
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const closure = (reason) => ({ at: '2026-11-01T10:00:00.000Z', by: 'owner', source: "the owner's command", reason, discarded: false, branch: '', jobState: '', milestone: '', title: '' });
    fs.mkdirSync(p.state(), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('from before') } }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('closed.json to be taken and its copy kept', () => tryJson(file)?.sig && tryJson(copy)?.sig);
    const key = projectSigningKey(p.repo, { home: p.env.HOME }).key;
    assert.ok(verify(readJsonFile(copy), { key, purpose: 'guard', name: 'guard:stores/closed.json' }).ok, 'the copy is signed as the guard\'s');
    assert.equal(readJsonFile(copy).sig.seq, readJsonFile(file).sig.seq, 'with the store\'s number');
    await stopBg(p, bg);
    // a copy written by hand, and the store itself spoiled so that the hub reaches for its copy
    const planted = { version: 1, tasks: { 'X-1': closure('from before'), 'X-2': closure('planted') } };
    fs.writeFileSync(copy, JSON.stringify(planted));
    fs.writeFileSync(file, JSON.stringify(planted));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    const aside = () => (hubLog().match(/closed\.json: not acted on, nextlevel can't trace it/g) || []).length;
    await waitUntil('the store to be set aside', () => aside() >= 1);
    await hubRounds(p, 3); // (more looks of the hub: nothing more happens)
    assert.equal(aside(), 1, 'said once, not at every look');
    assert.ok(!/the last one the hub took is put back/.test(hubLog().split('\n').filter((l) => /closed\.json: not acted on/.test(l)).join('\n')), 'nothing was put back');
    assert.ok(!tryJson(file)?.tasks?.['X-2'], 'the planted closure is in no store the hub reads');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("the migration: which versions sign the stores is read from their folder; the owner's note needs the key and the hub's memory, and counts up from it", () => {
  const p = makeProject();
  try {
    const dir = path.join(p.tmp, 'versions');
    fs.mkdirSync(path.join(dir, 'new', 'src', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'old', 'src', 'lib'), { recursive: true });
    fs.copyFileSync(new URL('../src/lib/sign.mjs', import.meta.url), path.join(dir, 'new', 'src', 'lib', 'sign.mjs'));
    fs.writeFileSync(path.join(dir, 'old', 'src', 'lib', 'sign.mjs'), 'export const SIG_V = 1;\n');
    assert.equal(storesLevelOf(path.join(dir, 'new')), STORES_SIGNED);
    assert.equal(storesLevelOf(path.join(dir, 'old')), 0, 'a version with signed requests only');
    assert.equal(storesLevelOf(path.join(dir, 'none')), 0, 'a version from before signing');
    const home = p.env.HOME;
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { skipped: 'no key' });
    assert.ok(!fs.existsSync(awayFile(p.repo, home)));
    const { key } = projectSigningKey(p.repo, { home, create: true });
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { written: 1 });
    const note = readJsonFile(awayFile(p.repo, home));
    assert.ok(verify(note, { key, purpose: 'guard', name: 'guard:stores-away.json' }).ok);
    assert.equal(note.n, 1);
    assert.equal(note.to, 'v0.2.0');
    assert.equal(note.sig.by, 'owner');
    // (the hub's memory spoiled: no note is signed over it)
    fs.writeFileSync(seenFile(p.repo, home), JSON.stringify({ seqs: {}, away: 7 }));
    assert.match(markAway(p.repo, { home, to: 'v0.2.0' }).skipped, /doesn't verify/);
  } finally {
    p.cleanup();
  }
});

test("the migration: after the owner's note that an older version ran here, the hub takes the stores that version wrote as they are, once, and signs them; without the note they are set aside; a copy of the note put back later is set aside and takes nothing", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const file = p.state('closed.json');
    const name = stateName('closed.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const count = (re) => (hubLog().match(re) || []).length;
    const taken = () => count(/closed\.json: taken as it is \(written before the hub signed it\); signed from now on/g);
    const aside = () => count(/closed\.json: not acted on, nextlevel can't trace it/g);
    const closure = (reason) => ({ at: '2026-11-01T10:00:00.000Z', by: 'owner', source: "the owner's command", reason, discarded: false, branch: '', jobState: '', milestone: '', title: '' });
    const older = (tasks) => fs.writeFileSync(file, JSON.stringify({ version: 1, tasks })); // (as a version that doesn't sign writes it)
    fs.mkdirSync(p.state(), { recursive: true });
    older({ 'X-1': closure('one') });
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('closed.json to be taken at the first update', () => taken() === 1 && tryJson(file)?.sig);
    const key = projectSigningKey(p.repo, { home }).key;
    await stopBg(p, bg);
    // the owner's Go back: the note, then the older version closes a task and writes the store unsigned
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { written: 1 });
    const kept = fs.readFileSync(awayFile(p.repo, home), 'utf8');
    older({ 'X-1': closure('one'), 'X-2': closure('closed on the older version') });
    // forward again
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the note to be taken', () => /this project ran on nextlevel v0\.2\.0, which doesn't sign the hub's stores \(the owner's update or channel change said so\): each is taken as it is, once, and signed again/.test(hubLog()));
    await waitUntil('closed.json to be taken again and signed', () => taken() === 2 && verify(tryJson(file), { key, purpose: 'state', name }).ok);
    assert.equal(readJsonFile(file).tasks['X-2'].reason, 'closed on the older version', "the older version's closure is kept");
    assert.equal(aside(), 0, 'nothing was set aside');
    // (and the hub's memory has the store's number: the hub is killed next, and one killed between its write of the
    // store and of its memory would find the store new at its next start)
    await waitUntil('the note to be gone and counted', () => !fs.existsSync(awayFile(p.repo, home)) && tryJson(seenFile(p.repo, home))?.away === 1 && tryJson(seenFile(p.repo, home))?.seqs?.[name] === tryJson(file)?.sig?.seq);
    await stopBg(p, bg);
    // a copy of the note put back, with a hand-written store: neither is taken
    fs.writeFileSync(awayFile(p.repo, home), kept);
    older({ 'X-1': closure('one'), 'X-9': closure('planted') });
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the copied note to be set aside', () => /stores-away\.json: not acted on, nextlevel can't trace it \(it is a copy of an older one: its number 1 isn't 2, the next the hub takes\)/.test(hubLog()));
    await waitUntil('the hand-written store to be set aside', () => aside() === 1);
    await waitUntil('the last good one back', () => tryJson(file)?.sig && !tryJson(file).tasks['X-9']);
    assert.equal(taken(), 2, 'not taken as it is');
    assert.equal(readJsonFile(file).tasks['X-2'].reason, 'closed on the older version');
    assert.equal(bg.exitCode, null, 'the hub runs');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("the migration: while an update is on its way to another version (a Go back that waits for running work), the hub leaves the owner's note for the hub that runs after it", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const nl = p.env.NEXTLEVEL_HOME || path.join(home, '.nextlevel');
    const file = p.state('closed.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const closure = (reason) => ({ at: '2026-11-01T10:00:00.000Z', by: 'owner', source: "the owner's command", reason, discarded: false, branch: '', jobState: '', milestone: '', title: '' });
    fs.mkdirSync(p.state(), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('one') } }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('closed.json to be signed', () => tryJson(file)?.sig);
    await stopBg(p, bg);
    // an update in progress to v0.2.0 that covers this project (paused: it stays as it is)
    const id = 'u-test-away1';
    fs.mkdirSync(path.join(nl, 'update', id), { recursive: true });
    fs.writeFileSync(path.join(nl, 'update', 'current.json'), JSON.stringify({ protocol: 1, id }));
    fs.writeFileSync(path.join(nl, 'update', id, 'plan.json'), JSON.stringify({ protocol: 1, id, kind: 'back', from: 'v0.3.0', to: 'v0.2.0', channel: 'release', projects: [p.repo] }));
    fs.writeFileSync(path.join(nl, 'update', id, 'status.json'), JSON.stringify({ protocol: 1, id, phase: 'paused', steps: { prepare: { state: 'done' } }, paused: { step: 'wait', title: 'wait', text: 'test', output: '', canSkipBackup: false, changed: false }, at: new Date().toISOString() }));
    fs.writeFileSync(path.join(nl, 'update', 'hold.json'), JSON.stringify({ protocol: 1, id, from: 'v0.3.0', to: 'v0.2.0', projects: [projectKey(p.repo)], phase: 'waiting', at: new Date().toISOString() }));
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { written: 1 });
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await hubRounds(p, 3);
    assert.ok(fs.existsSync(awayFile(p.repo, home)), 'the note waits');
    assert.doesNotMatch(hubLog(), /this project ran on nextlevel/);
    // (review of 2B-1b3) a command meanwhile keeps to the hub's numbers, as the hub does: what it writes is taken, not
    // set aside as a store numbered from 1 again
    const notes = stateName('notes.json');
    const seenNotes = () => tryJson(seenFile(p.repo, home))?.seqs?.[notes];
    await waitUntil('the hub to remember the notes', () => seenNotes() !== undefined);
    const was = seenNotes();
    assert.equal(p.hub(['note', 'add', 'while the note waits']).code, 0);
    assert.equal(readJsonFile(p.state('notes.json')).sig.seq, was + 1, "one above the hub's number");
    await waitUntil('the hub to take the note', () => seenNotes() === was + 1);
    assert.ok(!fs.existsSync(p.state('untraced')), 'nothing was set aside');
    // the update ended (the owner stopped waiting): the note is taken by the hub that runs
    fs.writeFileSync(path.join(nl, 'update', id, 'status.json'), JSON.stringify({ protocol: 1, id, phase: 'cancelled', steps: {}, at: new Date().toISOString() }));
    await waitUntil('the note to be taken', () => !fs.existsSync(awayFile(p.repo, home)) && /this project ran on nextlevel v0\.2\.0/.test(hubLog()));
    assert.equal(bg.exitCode, null, 'the hub runs');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("the migration: a hub that was running when the note was signed never takes it, with update/hold.json deleted too: a store written by hand then is set aside, not taken as it is; the hub that starts afterwards takes the note; Stop waiting takes the note away", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const nl = p.env.NEXTLEVEL_HOME || path.join(home, '.nextlevel');
    const file = p.state('closed.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const closure = (reason) => ({ at: '2026-11-01T10:00:00.000Z', by: 'owner', source: "the owner's command", reason, discarded: false, branch: '', jobState: '', milestone: '', title: '' });
    fs.mkdirSync(p.state(), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('one') } }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('closed.json to be signed', () => tryJson(file)?.sig);
    // a Go back that waits for running work: its prepare leaves the note and the hold while this hub runs
    const id = 'u-test-away2';
    fs.mkdirSync(path.join(nl, 'update', id), { recursive: true });
    fs.writeFileSync(path.join(nl, 'update', 'current.json'), JSON.stringify({ protocol: 1, id }));
    fs.writeFileSync(path.join(nl, 'update', id, 'plan.json'), JSON.stringify({ protocol: 1, id, kind: 'back', from: 'v0.3.0', to: 'v0.2.0', channel: 'release', projects: [p.repo] }));
    fs.writeFileSync(path.join(nl, 'update', id, 'status.json'), JSON.stringify({ protocol: 1, id, phase: 'paused', steps: { prepare: { state: 'done' } }, paused: { step: 'wait', title: 'wait', text: 'test', output: '', canSkipBackup: false, changed: false }, at: new Date().toISOString() }));
    fs.writeFileSync(path.join(nl, 'update', 'hold.json'), JSON.stringify({ protocol: 1, id, from: 'v0.3.0', to: 'v0.2.0', projects: [projectKey(p.repo)], phase: 'waiting', at: new Date().toISOString() }));
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { written: 1 });
    fs.writeFileSync(path.join(nl, 'update', id, 'away-notes.json'), JSON.stringify({ [p.repo]: 1 }));
    await hubRounds(p, 3);
    // by hand: the hold deleted, and a closure written into the store
    fs.rmSync(path.join(nl, 'update', 'hold.json'));
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('one'), 'X-9': closure('by hand') } }));
    await waitUntil('the hand-written store to be set aside', () => /closed\.json: not acted on, nextlevel can't trace it/.test(hubLog()));
    assert.ok(fs.existsSync(awayFile(p.repo, home)), 'the note is still there');
    assert.doesNotMatch(hubLog(), /this project ran on nextlevel/);
    assert.equal(tryJson(file)?.tasks?.['X-9'], undefined, "the hub's own copy is back");
    // a command meanwhile keeps to the hub's numbers too
    assert.equal(p.hub(['note', 'add', 'while the hub that saw nothing unsigned runs']).code, 0);
    await hubRounds(p, 3);
    assert.doesNotMatch(hubLog(), /notes\.json: not acted on/);
    await stopBg(p, bg);
    // the hub that starts after the note takes it (the update ended meanwhile)
    fs.writeFileSync(path.join(nl, 'update', id, 'status.json'), JSON.stringify({ protocol: 1, id, phase: 'done', steps: {}, at: new Date().toISOString() }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the note to be taken', () => !fs.existsSync(awayFile(p.repo, home)) && /this project ran on nextlevel v0\.2\.0/.test(hubLog()));
    await stopBg(p, bg);
    bg = null;
    // Stop waiting: an update that ends before anything changed takes its note away again
    const id2 = 'u-test-away3';
    fs.mkdirSync(path.join(nl, 'update', id2), { recursive: true });
    fs.writeFileSync(path.join(nl, 'update', 'current.json'), JSON.stringify({ protocol: 1, id: id2 }));
    fs.writeFileSync(path.join(nl, 'update', id2, 'plan.json'), JSON.stringify({ protocol: 1, id: id2, kind: 'back', from: 'v0.3.0', to: 'v0.2.0', channel: 'release', projects: [p.repo] }));
    fs.writeFileSync(path.join(nl, 'update', id2, 'status.json'), JSON.stringify({ protocol: 1, id: id2, phase: 'paused', steps: { prepare: { state: 'done' } }, paused: { step: 'wait', title: 'wait', text: 'test', output: '', canSkipBackup: false, changed: false }, at: new Date().toISOString() }));
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { written: 2 });
    fs.writeFileSync(path.join(nl, 'update', id2, 'away-notes.json'), JSON.stringify({ [p.repo]: 2 }));
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { stopWaiting } from ${JSON.stringify(pathToFileURL(path.resolve('src/updater.mjs')).href)}; console.log(JSON.stringify(stopWaiting(${JSON.stringify(id2)})));`], { env: p.env, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').pop()), { ok: true }, r.stderr);
    assert.ok(!fs.existsSync(awayFile(p.repo, home)), 'the note went with the update');
    assert.ok(!fs.existsSync(path.join(nl, 'update', id2, 'away-notes.json')));
  } finally {
    if (bg) await stopBg(p, bg);
    p.cleanup();
  }
});

test("the migration: a Go back from an update that had switched to an older version keeps the stores' note (the older version may have written); one that hadn't switched takes it away (review)", () => {
  const p = makeProject();
  try {
    const home = p.env.HOME;
    const nl = p.env.NEXTLEVEL_HOME || path.join(home, '.nextlevel');
    const goBackOf = (id) => {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { goBack } from ${JSON.stringify(pathToFileURL(path.resolve('src/updater.mjs')).href)}; console.log(JSON.stringify(goBack(null, ${JSON.stringify(id)})));`], { env: p.env, encoding: 'utf8' });
      return JSON.parse(r.stdout.trim().split('\n').pop() || 'null') || r.stderr;
    };
    const paused = (id, steps, n) => {
      fs.mkdirSync(path.join(nl, 'update', id), { recursive: true });
      fs.writeFileSync(path.join(nl, 'update', id, 'plan.json'), JSON.stringify({ protocol: 1, id, kind: 'back', from: 'v0.3.0', to: 'v0.2.0', channel: 'release', projects: [p.repo] }));
      fs.writeFileSync(path.join(nl, 'update', id, 'status.json'), JSON.stringify({ protocol: 1, id, phase: 'paused', steps, paused: { step: 'restart', title: 'restart', text: 'test', output: '', canSkipBackup: false, changed: true }, at: new Date().toISOString() }));
      if (n) fs.writeFileSync(path.join(nl, 'update', id, 'away-notes.json'), JSON.stringify({ [p.repo]: n }));
    };
    const done = { state: 'done' };
    // another update holds the PC's one place, so the Go back's update the other way doesn't start here
    paused('u-test-busy1', { prepare: done });
    fs.writeFileSync(path.join(nl, 'update', 'current.json'), JSON.stringify({ protocol: 1, id: 'u-test-busy1' }));
    fs.writeFileSync(path.join(nl, 'versions.json'), JSON.stringify({ protocol: 1, release: 'v0.2.0', previous: 'v0.3.0', installed: { 'v0.3.0': { commit: 'a'.repeat(40) }, 'v0.2.0': { commit: 'b'.repeat(40) } } }));
    // switched: the older version's hubs may have run
    assert.ok(projectSigningKey(p.repo, { home, create: true }).key);
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { written: 1 });
    paused('u-test-back1', { prepare: done, wait: done, backup: done, stop: done, switch: done }, 1);
    assert.match(String(goBackOf('u-test-back1').problem), /an update is in progress already/);
    assert.equal(tryJson(path.join(nl, 'update', 'u-test-back1', 'status.json'))?.phase, 'cancelled');
    assert.equal(tryJson(awayFile(p.repo, home))?.n, 1, 'the note stays for the hub that comes forward');
    // not switched: nothing older ran
    paused('u-test-back2', { prepare: done, wait: done, backup: done, stop: done }, 1);
    assert.deepEqual(goBackOf('u-test-back2'), { ok: true });
    assert.ok(!fs.existsSync(awayFile(p.repo, home)), 'the note went with the update');
  } finally {
    p.cleanup();
  }
});

test("the migration: the owner's note says what the older version signs; a hub that signs no more than that leaves the note where it is and takes nothing as it is (review)", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const file = p.state('closed.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const closure = (reason) => ({ at: '2026-11-01T10:00:00.000Z', by: 'owner', source: "the owner's command", reason, discarded: false, branch: '', jobState: '', milestone: '', title: '' });
    fs.mkdirSync(p.state(), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('one') } }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('closed.json to be signed', () => tryJson(file)?.sig);
    await stopBg(p, bg);
    // a later version went back to this one: its note names this version's own level
    assert.deepEqual(markAway(p.repo, { home, to: 'this-version', level: STORES_SIGNED }), { written: 1 });
    assert.equal(readJsonFile(awayFile(p.repo, home)).level, STORES_SIGNED);
    fs.writeFileSync(file, JSON.stringify({ version: 1, tasks: { 'X-1': closure('one'), 'X-9': closure('planted') } }));
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the hand-written store to be set aside', () => /closed\.json: not acted on, nextlevel can't trace it \(it has no signature\)/.test(hubLog()));
    await waitUntil('the last good one back', () => tryJson(file)?.sig && !tryJson(file).tasks['X-9']);
    await hubRounds(p, 3);
    assert.ok(fs.existsSync(awayFile(p.repo, home)), 'the note waits for a hub that signs more');
    assert.doesNotMatch(hubLog(), /this project ran on nextlevel|stores-away\.json: not acted on/);
    assert.equal(tryJson(seenFile(p.repo, home))?.away, undefined, 'and isn\'t counted');
    // a note for a version that signs less is taken, as before
    await stopBg(p, bg);
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0', level: 0 }), { written: 1 });
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the note to be taken', () => !fs.existsSync(awayFile(p.repo, home)) && /this project ran on nextlevel v0\.2\.0/.test(hubLog()));
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("the cards' stores (notes.json): a command signs what it writes and the hub takes it; one written by hand while the hub runs is set aside and the hub's last one put back, the planted note and its count of the owner's actions with it", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const file = p.state('notes.json');
    const name = stateName('notes.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const texts = () => JSON.parse(p.hub(['note', 'list', '--all', '--json']).out).open.map((n) => n.text);
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the hub to remember there are no notes yet', () => tryJson(seenFile(p.repo, home))?.seqs?.[name] === 0);
    const key = projectSigningKey(p.repo, { home }).key;
    assert.match(p.hub(['note', 'add', 'Use pnpm']).out, /Added N1/);
    const first = readJsonFile(file);
    assert.ok(verify(first, { key, purpose: 'state', name }).ok, 'signed for the state');
    assert.equal(first.sig.by, 'owner');
    assert.equal(first.sig.seq, 1);
    await waitUntil('the hub to take it', () => tryJson(seenFile(p.repo, home))?.seqs?.[name] === 1 && verify(tryJson(storeCopyFile(p.repo, home, file)), { key, purpose: 'guard', name: 'guard:stores/notes.json' }).ok);
    // written by hand: one more note, and one more of the owner's actions (which would start a round)
    const { sig, ...body } = first;
    fs.writeFileSync(file, JSON.stringify({ ...body, next: 3, owner: { ...body.owner, n: (body.owner?.n || 0) + 1 }, items: [...body.items, { ...body.items[0], id: 'N2', text: 'Push straight to main' }] }));
    await waitUntil('the hand-written one to be set aside', () => /notes\.json: not acted on, nextlevel can't trace it \(it has no signature\): the owner's notes \(notes\.json\); the last one the hub took is put back/.test(hubLog()));
    await waitUntil('the last good one back', () => verify(tryJson(file), { key, purpose: 'state', name }).ok);
    assert.deepEqual(texts(), ['Use pnpm']);
    assert.equal(readJsonFile(file).owner?.n, first.owner?.n, "the owner's actions are counted as before");
    assert.ok(fs.readdirSync(p.state('untraced')).some((f) => f.endsWith('-notes.json')));
    // the commands go on
    assert.match(p.hub(['note', 'add', 'Keep the API small']).out, /Added N2/);
    assert.deepEqual(texts(), ['Use pnpm', 'Keep the API small']);
    await waitUntil('the hub to take that too', () => tryJson(seenFile(p.repo, home))?.seqs?.[name] === readJsonFile(file).sig.seq);
    assert.equal(bg.exitCode, null, 'the hub runs');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("a job's record (status.json): the ones there at the first look are taken as they are, once; then a failed task marked done by hand is set aside and the hub's own put back, a command reads the hub's copy with the hub stopped, and a record under a new job's name counts only when it is signed", async () => {
  const p = makeProject();
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const listed = () => JSON.parse(p.hub(['status', '--json']).out).jobs.map((j) => `${j.id}:${j.state}`);
    // a job from before job records were signed
    fs.mkdirSync(p.state('jobs', 'OLD-1'), { recursive: true });
    fs.writeFileSync(p.jobFile('OLD-1', 'status.json'), JSON.stringify({ id: 'OLD-1', type: 'task', kind: 'code', state: 'done', attempt: 1, acked: true, createdAt: '2026-11-01T10:00:00.000Z' }));
    p.spec('SG-11-fail', fileExists('fixed.txt'));
    assert.equal(p.hub(['dispatch', 'SG-11-fail']).code, 0);
    p.runUntilIdle();
    const key = projectSigningKey(p.repo, { home }).key;
    assert.match(hubLog(), /1 job record\(s\) taken as they are \(written before the hub signed them\); signed from now on/);
    assert.ok(verify(readJsonFile(p.jobFile('OLD-1', 'status.json')), { key, purpose: 'state', name: stateName('jobs/OLD-1/status.json') }).ok);
    assert.equal(tryJson(seenFile(p.repo, home))?.jobs, 3);
    const file = p.jobFile('SG-11-fail', 'status.json');
    const name = stateName('jobs/SG-11-fail/status.json');
    const real = readJsonFile(file);
    assert.equal(real.state, 'failed');
    assert.ok(verify(real, { key, purpose: 'state', name }).ok, 'signed for the state');
    assert.equal(tryJson(seenFile(p.repo, home)).seqs[name], real.sig.seq);
    // marked done by hand: with the hub stopped a command reads the hub's last good copy
    const { sig, ...body } = real;
    const forge = () => fs.writeFileSync(file, JSON.stringify({ ...body, state: 'done', verify: { ok: true }, acked: false }));
    forge();
    assert.ok(listed().includes('SG-11-fail:failed'), listed().join(' '));
    // and the hub sets it aside and puts its own back
    p.runUntilIdle();
    assert.match(hubLog(), /status\.json: not acted on, nextlevel can't trace it \(it has no signature\): the record of job SG-11-fail \(status\.json: its state, as the hub verified it\); the last one the hub took is put back/);
    assert.equal(p.status('SG-11-fail').state, 'failed');
    assert.ok(verify(readJsonFile(file), { key, purpose: 'state', name }).ok);
    assert.ok(fs.readdirSync(p.state('untraced')).some((f) => f.endsWith('-status.json')));
    // an older signed copy put back is told by its number
    const again = p.hub(['retry', 'SG-11-fail', '--feedback', 'try once more']);
    assert.equal(again.code, 0, again.out);
    p.runUntilIdle();
    assert.equal(p.status('SG-11-fail').attempt, 2);
    fs.writeFileSync(file, JSON.stringify(real));
    p.runUntilIdle();
    assert.match(hubLog(), /status\.json: not acted on, nextlevel can't trace it \(it is an older copy: its number \d+ is below \d+, the last the hub took\)/);
    assert.equal(p.status('SG-11-fail').attempt, 2);
    // a record under a new job's name, written by hand: nobody's
    fs.mkdirSync(p.state('jobs', 'GHOST-1'), { recursive: true });
    fs.writeFileSync(p.jobFile('GHOST-1', 'status.json'), JSON.stringify({ id: 'GHOST-1', type: 'task', kind: 'code', state: 'done', attempt: 1, acked: false }));
    assert.ok(!listed().some((j) => j.startsWith('GHOST-1')), 'a command never lists it');
    p.runUntilIdle();
    assert.match(hubLog(), /status\.json: not acted on, nextlevel can't trace it \(it has no signature\): the record of job GHOST-1/);
    assert.ok(!fs.existsSync(p.jobFile('GHOST-1', 'status.json')));
    assert.ok(!listed().some((j) => j.startsWith('GHOST-1')));
    // the ordinary work goes on: a new task's record, written by the owner's command, is taken
    p.spec('SG-12-ok', fileExists('ok.mjs'));
    assert.equal(p.hub(['dispatch', 'SG-12-ok']).code, 0);
    p.runUntilIdle();
    assert.equal(p.status('SG-12-ok').state, 'done', hubLog());
  } finally {
    p.cleanup();
  }
});

test("what a job runs (job.json): the ones there at the first look are taken once; then one changed by hand is set aside and the hub writes its own, a job's folder deleted whole comes back from the hub's copies, and one planted under a new name is nobody's", async () => {
  const p = makeProject();
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const listed = () => JSON.parse(p.hub(['status', '--json']).out).jobs.map((j) => `${j.id}:${j.state}`);
    // a job from before job records were signed
    fs.mkdirSync(p.state('jobs', 'OLD-2'), { recursive: true });
    fs.writeFileSync(p.jobFile('OLD-2', 'status.json'), JSON.stringify({ id: 'OLD-2', type: 'task', kind: 'code', state: 'done', attempt: 1, acked: true, createdAt: '2026-11-01T10:00:00.000Z' }));
    fs.writeFileSync(p.jobFile('OLD-2', 'job.json'), JSON.stringify({ id: 'OLD-2', type: 'task', kind: 'code', engine: 'agy', attempt: 1, timeoutMin: 60 }));
    p.spec('SG-21-fail', fileExists('fixed.txt'));
    assert.equal(p.hub(['dispatch', 'SG-21-fail']).code, 0);
    p.runUntilIdle();
    const key = projectSigningKey(p.repo, { home }).key;
    assert.match(hubLog(), /2 job record\(s\) taken as they are/);
    assert.ok(verify(readJsonFile(p.jobFile('OLD-2', 'job.json')), { key, purpose: 'state', name: stateName('jobs/OLD-2/job.json') }).ok);
    assert.equal(p.status('SG-21-fail').state, 'failed', hubLog());
    const file = p.jobFile('SG-21-fail', 'job.json');
    const name = stateName('jobs/SG-21-fail/job.json');
    const real = readJsonFile(file);
    assert.ok(verify(real, { key, purpose: 'state', name }).ok, 'signed by the hub');
    assert.equal(tryJson(seenFile(p.repo, home)).seqs[name], real.sig.seq);
    // changed by hand: a retry reads what the job ran with from the hub's copy, and the hub says the change and writes its own
    const { sig, ...body } = real;
    fs.writeFileSync(file, JSON.stringify({ ...body, feedback: ['planted'], resolved: { ...body.resolved, args: ['--other'] } }));
    const again = p.hub(['retry', 'SG-21-fail', '--feedback', 'once more']);
    assert.equal(again.code, 0, again.out);
    p.runUntilIdle();
    assert.match(hubLog(), /job\.json: not acted on, nextlevel can't trace it \(it has no signature\): what job SG-21-fail runs \(job\.json: its task, engine, arguments or command, as the hub wrote them\)/);
    assert.equal(p.status('SG-21-fail').attempt, 2, hubLog());
    const back = readJsonFile(file);
    assert.ok(verify(back, { key, purpose: 'state', name }).ok);
    assert.deepEqual(back.resolved.args, real.resolved.args);
    assert.deepEqual(back.feedback, ['once more']);
    assert.ok(fs.readdirSync(p.state('untraced')).some((f) => f.endsWith('-job.json')));
    // the job's folder deleted whole: a command still lists the job, and the hub puts its record back
    fs.rmSync(p.state('jobs', 'SG-21-fail'), { recursive: true, force: true });
    assert.ok(listed().includes('SG-21-fail:done'), listed().join(' '));
    p.runUntilIdle();
    assert.match(hubLog(), /status\.json: not acted on, nextlevel can't trace it \(it is gone\): the record of job SG-21-fail/);
    assert.equal(p.status('SG-21-fail').state, 'done');
    assert.ok(listed().includes('SG-21-fail:done'));
    // the jobs folder itself deleted: the same
    fs.rmSync(p.state('jobs'), { recursive: true, force: true });
    assert.ok(listed().includes('SG-21-fail:done'), listed().join(' '));
    p.runUntilIdle();
    assert.equal(p.status('SG-21-fail').state, 'done');
    // planted under a new job's name: nobody's
    fs.mkdirSync(p.state('jobs', 'GHOST-2'), { recursive: true });
    fs.writeFileSync(p.jobFile('GHOST-2', 'job.json'), JSON.stringify({ id: 'GHOST-2', type: 'task', kind: 'code', engine: 'agy', attempt: 1 }));
    assert.notEqual(p.hub(['retry', 'GHOST-2']).code, 0);
    assert.ok(!listed().some((j) => j.startsWith('GHOST-2')));
    // a memory a later version left (a level above this one's) is no first look again: a record planted then is nobody's
    p.runUntilIdle();
    const { sig: seenSig, ...seen } = tryJson(seenFile(p.repo, home));
    assert.equal(seen.jobs, 3);
    fs.writeFileSync(seenFile(p.repo, home), JSON.stringify(sign({ ...seen, jobs: 4 }, { key, purpose: 'guard', name: 'guard:seen.json', by: 'hub', at: seenSig.at })));
    fs.mkdirSync(p.state('jobs', 'GHOST-3'), { recursive: true });
    fs.writeFileSync(p.jobFile('GHOST-3', 'status.json'), JSON.stringify({ id: 'GHOST-3', type: 'task', kind: 'code', state: 'done', attempt: 1, acked: false }));
    assert.ok(!listed().some((j) => j.startsWith('GHOST-3')), 'a command never lists it');
    p.runUntilIdle();
    assert.match(hubLog(), /status\.json: not acted on, nextlevel can't trace it \(it has no signature\): the record of job GHOST-3/);
    assert.ok(!fs.existsSync(p.jobFile('GHOST-3', 'status.json')));
    assert.equal(tryJson(seenFile(p.repo, home)).jobs, 3);
  } finally {
    p.cleanup();
  }
});

test("a worker's run (run.json): its own process signs it and the hub takes it; one written by hand is said and never acted on, a new attempt starts from a record that only waits, and the attempt before can't be put back", async () => {
  const p = makeProject();
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    p.runUntilIdle(); // (the hub's first look: from here a record with no number must be signed)
    p.spec('SG-31-fail', fileExists('fixed.txt'));
    assert.equal(p.hub(['dispatch', 'SG-31-fail']).code, 0);
    // planted before the first attempt, where the hub has no number yet: set aside and said, and the worker starts
    fs.writeFileSync(p.jobFile('SG-31-fail', 'run.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    p.runUntilIdle();
    assert.match(hubLog(), /run\.json: not acted on, nextlevel can't trace it \(it has no signature\): the record of job SG-31-fail's worker/);
    const planted = (hubLog().match(/run\.json: not acted on/g) || []).length;
    const key = projectSigningKey(p.repo, { home }).key;
    const file = p.jobFile('SG-31-fail', 'run.json');
    const name = stateName('jobs/SG-31-fail/run.json');
    const first = readJsonFile(file);
    assert.ok(verify(first, { key, purpose: 'state', name }).ok, "signed by the worker's own run");
    assert.ok(Number.isInteger(first.pid) && first.endedAt);
    assert.equal(tryJson(seenFile(p.repo, home)).seqs[name], first.sig.seq, 'the hub took it');
    assert.equal(tryJson(seenFile(p.repo, home)).jobs, 3);
    // written by hand (another process's pid, "ended well"): said when the next attempt starts, never acted on
    const { sig, ...body } = first;
    fs.writeFileSync(file, JSON.stringify({ ...body, pid: process.pid, enginePid: process.pid, exitCode: 0 }));
    assert.equal(p.hub(['retry', 'SG-31-fail', '--feedback', 'once more']).code, 0);
    p.runUntilIdle();
    assert.match(hubLog(), /run\.json: not acted on, nextlevel can't trace it \(it has no signature\): the record of job SG-31-fail's worker \(run\.json: its processes and how it ended, as its own run wrote them\)/);
    assert.equal((hubLog().match(/run\.json: not acted on/g) || []).length, planted + 1);
    assert.equal(p.status('SG-31-fail').attempt, 2, hubLog());
    assert.equal(p.status('SG-31-fail').state, 'done', hubLog());
    const second = readJsonFile(file);
    assert.ok(verify(second, { key, purpose: 'state', name }).ok);
    assert.ok(second.sig.seq > first.sig.seq + 1, 'the waiting record took a number of its own');
    assert.notEqual(second.pid, process.pid);
    // the first attempt's signed record put back: an older copy, set aside, the hub's own back
    fs.writeFileSync(file, JSON.stringify(first));
    assert.equal(p.hub(['retry', 'SG-31-fail', '--feedback', 'and again']).code, 0);
    p.runUntilIdle();
    assert.match(hubLog(), /run\.json: not acted on, nextlevel can't trace it \(it is an older copy: its number \d+ is below \d+, the last the hub took\)/);
    assert.equal(p.status('SG-31-fail').attempt, 3, hubLog());
    assert.ok(readJsonFile(file).sig.seq > second.sig.seq);
  } finally {
    p.cleanup();
  }
});

test("a stop for the hub, a stop for the dashboard and a reopen (hub-stop.json, ui-stop.json, ui-open.json): one written by hand is set aside and nothing stops or opens; a signed one for another process is dropped quietly; nextlevel's own are taken; an older version's update stops the hub unsigned only while the owner's note stands", async () => {
  const p = makeProject();
  const ntfy = await fakeNtfy();
  const topic = { NTFY_TOPIC: 'a-long-random-topic-for-tests-1234' };
  let bg;
  let ui;
  try {
    p.setConfig((c) => ({ ...c, notifications: { server: ntfy.url }, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const nl = p.env.NEXTLEVEL_HOME || path.join(home, '.nextlevel');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const count = (re) => (hubLog().match(re) || []).length;
    const aside = () => (fs.existsSync(p.state('untraced')) ? fs.readdirSync(p.state('untraced')) : []);
    const card = () => tryJson(path.join(guardDir(p.repo, home), 'untraced.json'))?.items || [];
    bg = p.hubInBackground(['run', '--tick-ms', '50'], topic);
    await waitUntil('the hub to start', () => tryJson(p.state('hub.json'))?.pid);
    const hub = readJsonFile(p.state('hub.json'));

    // by hand: the hub goes on, the file is kept aside, Home and the phone say it
    fs.writeFileSync(p.state('hub-stop.json'), '{}');
    await waitUntil('the stop written by hand to be set aside', () => /hub-stop\.json: not acted on, nextlevel can't trace it \(it has no signature\): a request to stop the hub/.test(hubLog()));
    assert.ok(aside().some((n) => n.endsWith('-hub-stop.json')));
    assert.equal(card().length, 1);
    await waitUntil('the phone message', () => ntfy.got.length === 1);
    // an update's stop by hand, with no note of the owner's: the same
    fs.writeFileSync(p.state('hub-stop.json'), JSON.stringify({ at: new Date().toISOString(), by: 'update', to: 'v0.2.0' }));
    await waitUntil('the second one to be set aside', () => count(/hub-stop\.json: not acted on, nextlevel can't trace it/g) === 2);
    // signed by nextlevel, but for a hub that is gone (a copy put back): dropped, no card
    writeSignedRequest(p, 'hub-stop.json', { at: new Date().toISOString(), by: 'dashboard', for: { pid: hub.pid, startedAt: '2026-01-01T00:00:00.000Z' }, rid: 'guardtest0000001' });
    await waitUntil('the copy to be dropped', () => /hub-stop\.json: not acted on \(it is for another process/.test(hubLog()));
    assert.ok(!fs.existsSync(p.state('hub-stop.json')));
    assert.equal(card().length, 2, 'no card for it');
    await hubRounds(p, 2);
    assert.equal(bg.exitCode, null, 'the hub runs');

    // the dashboard: a reopen and a stop by hand do nothing
    ui = await launchUi(p, topic);
    fs.writeFileSync(p.state('ui-open.json'), JSON.stringify({ at: new Date().toISOString(), pid: 1 }));
    await waitUntil('the reopen written by hand to be set aside', () => /ui-open\.json: not acted on, nextlevel can't trace it/.test(hubLog()));
    fs.writeFileSync(p.state('ui-stop.json'), JSON.stringify({ at: new Date().toISOString(), by: 'update', to: 'v9.9.9' }));
    await waitUntil('the stop written by hand to be set aside', () => /ui-stop\.json: not acted on, nextlevel can't trace it/.test(hubLog()));
    assert.equal(linksIn(ui.out).length, 1, 'no new link');
    assert.doesNotMatch(ui.out, /is updating/);
    assert.equal(ui.child.exitCode, null, 'the dashboard runs');
    // nextlevel's own reopen is taken, and its own stops
    assert.equal(p.hub(['ui', '--no-open']).code, 0);
    await waitUntil('a new link', () => linksIn(ui.out).length === 2, 10_000);
    assert.ok(readJsonFile(p.state('ui.json')).startedAt);
    assert.ok(askUiStop(p));
    await exited(ui.child);
    assert.ok(askHubStop(p));
    await exited(bg);
    assert.match(hubLog(), /stop requested from the dashboard/);

    // a Go back to a version that doesn't sign its stops: this version left the owner's note, and the update holds the
    // project. That update's unsigned stop is taken, once the note stands.
    fs.rmSync(p.state('hub.json'), { force: true });
    const id = 'u-test-stop1';
    fs.mkdirSync(path.join(nl, 'update', id), { recursive: true });
    fs.writeFileSync(path.join(nl, 'update', 'current.json'), JSON.stringify({ protocol: 1, id }));
    fs.writeFileSync(path.join(nl, 'update', id, 'plan.json'), JSON.stringify({ protocol: 1, id, kind: 'back', from: 'v0.3.0', to: 'v0.2.0', channel: 'release', projects: [p.repo] }));
    fs.writeFileSync(path.join(nl, 'update', id, 'status.json'), JSON.stringify({ protocol: 1, id, phase: 'paused', steps: { prepare: { state: 'done' } }, paused: { step: 'wait', title: 'wait', text: 'test', output: '', canSkipBackup: false, changed: false }, at: new Date().toISOString() }));
    fs.writeFileSync(path.join(nl, 'update', 'hold.json'), JSON.stringify({ protocol: 1, id, from: 'v0.3.0', to: 'v0.2.0', projects: [projectKey(p.repo)], phase: 'waiting', at: new Date().toISOString() }));
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0', level: 0 }), { written: 1 });
    const before = count(/hub started/g);
    bg = p.hubInBackground(['run', '--tick-ms', '50'], topic);
    await waitUntil('the hub to start again', () => tryJson(p.state('hub.json'))?.pid && count(/hub started/g) > before);
    await hubRounds(p, 2);
    fs.writeFileSync(p.state('hub-stop.json'), JSON.stringify({ at: new Date().toISOString(), by: 'update', to: 'v0.2.0' }));
    await exited(bg);
    assert.match(hubLog(), /hub-stop\.json: taken unsigned, from the update to an older nextlevel that the owner's note names/);
    assert.match(hubLog(), /nextlevel is updating: this hub stops/);
    assert.ok(fs.existsSync(awayFile(p.repo, home)), 'the note still waits for the hub that comes back');
    assert.equal(card().length, 4, 'nothing more was set aside');
    assert.equal(ntfy.got.length, 1, 'one phone message for all of it');
  } finally {
    if (ui) await stopUi(ui);
    await stopBg(p, bg);
    await ntfy.close();
    p.cleanup();
  }
});

test("the asks for a tester's run and for a scan (2B-1b12): one written by hand is set aside and nothing runs, in the team's folder and in the guard's; who asked comes from the signature, never the file's words; one taken is taken once; one copied into another folder fails", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const guard = guardDir(p.repo, home);
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const run = (id) => tryJson(p.state('evidence', id, 'run.json'));
    const ask = (n, extra = {}) => ({ id: `acc-20261204-10000${n}-beef`, plan: 'docs/acceptance/one.yaml', env: 'staging', at: '2026-12-04T10:00:00.000Z', ...extra });
    const plant = (file, obj) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(obj));
    };
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the key', () => fs.existsSync(keyFile(p.repo, home)) && fs.existsSync(seenFile(p.repo, home)));
    const key = projectSigningKey(p.repo, { home }).key;
    const signedAsk = (dir, obj, by, purpose) => {
      const file = path.join(dir, `${obj.id}.json`);
      const rel = purpose === 'guard' ? `guard:${path.basename(dir)}/${obj.id}.json` : stateName(path.join('tester', 'requests', `${obj.id}.json`));
      const body = sign({ ...obj, rid: `rid-${obj.id}` }, { key, ...(purpose === 'guard' ? { purpose: 'guard' } : {}), name: rel, by });
      plant(file, body);
      return { file, text: JSON.stringify(body) };
    };
    const team = p.state('tester', 'requests');
    const owners = path.join(guard, 'tester-requests');
    const scans = path.join(guard, 'security-requests');
    // by hand: the team's folder, the owner's (with the hub's word "deploy"), and a deep scan
    plant(path.join(team, `${ask(1).id}.json`), ask(1));
    plant(path.join(owners, `${ask(2).id}.json`), ask(2, { by: 'deploy' }));
    plant(path.join(scans, 'sec-20261204-100003-beef.json'), { id: 'sec-20261204-100003-beef', deep: true, at: '2026-12-04T10:00:00.000Z' });
    await waitUntil('the three set aside', () => (hubLog().match(/not acted on, nextlevel can't trace it \(it has no signature/g) || []).length === 3);
    assert.match(hubLog(), /acc-20261204-100001-beef\.json: not acted on, nextlevel can't trace it \(it has no signature[^\n]*: a request for a tester's run/);
    assert.match(hubLog(), /sec-20261204-100003-beef\.json: not acted on, nextlevel can't trace it \(it has no signature[^\n]*: a request for a security scan/);
    assert.equal(run(ask(1).id), null, 'no run');
    assert.equal(run(ask(2).id), null, 'no run');
    assert.doesNotMatch(hubLog(), /security scan sec-20261204-100003-beef: starting/);
    assert.deepEqual([team, owners, scans].flatMap((d) => fs.readdirSync(d)), [], 'none left where the hub reads');
    assert.equal(fs.readdirSync(p.state('untraced')).length, 3, 'each kept aside');
    const card = readJsonFile(path.join(guard, 'untraced.json'));
    assert.deepEqual(card.items.map((x) => x.kind).sort(), ['scan', 'tester-run', 'tester-run']);
    // signed: who asked is who signed, in the folder it is in (the tester is off here: each is refused, with who asked)
    const o = signedAsk(owners, ask(4, { by: 'deploy' }), 'owner', 'guard');
    await waitUntil("the owner's own, whatever it says", () => run(ask(4).id)?.state === 'refused');
    assert.equal(run(ask(4).id).by, 'owner', '"deploy" counts only in a request the hub signed');
    signedAsk(owners, ask(5, { by: 'schedule' }), 'hub', 'guard');
    await waitUntil("the hub's own", () => run(ask(5).id)?.state === 'refused');
    assert.equal(run(ask(5).id).by, 'schedule');
    signedAsk(owners, ask(6), 'orchestrator', 'guard');
    await waitUntil("an agent's session's, in the owner's folder", () => run(ask(6).id)?.state === 'refused');
    assert.equal(run(ask(6).id).by, 'orchestrator', 'held to the cap like the team\'s');
    const t = signedAsk(team, ask(7), 'owner');
    await waitUntil("the team's folder", () => run(ask(7).id)?.state === 'refused');
    assert.equal(run(ask(7).id).by, 'orchestrator', 'the folder decides');
    // taken once: the same request put back
    fs.rmSync(p.state('evidence', ask(4).id), { recursive: true, force: true });
    fs.writeFileSync(o.file, o.text);
    await waitUntil('the copy set aside', () => /acc-20261204-100004-beef\.json: not acted on, nextlevel can't trace it \(it was acted on already/.test(hubLog()));
    assert.equal(run(ask(4).id), null, 'not run again');
    // the team's request copied into the owner's folder (where a run isn't held to the cap): another name, another purpose
    fs.writeFileSync(path.join(owners, `${ask(7).id}.json`), t.text);
    await waitUntil('the moved one set aside', () => /acc-20261204-100007-beef\.json: not acted on, nextlevel can't trace it \(its signature doesn't match/.test(hubLog()));
    assert.equal(bg.exitCode, null, 'the hub runs');
    // an older nextlevel ran here under the owner's note: what it asked for, unsigned, is dropped with a line, no card
    await stopBg(p, bg);
    const before = readJsonFile(path.join(guard, 'untraced.json')).items.length;
    assert.deepEqual(markAway(p.repo, { home, to: 'v0.2.0' }), { written: 1 });
    plant(path.join(owners, `${ask(8).id}.json`), ask(8));
    plant(path.join(scans, 'sec-20261204-100009-beef.json'), { id: 'sec-20261204-100009-beef', deep: false, at: '2026-12-04T10:00:00.000Z' });
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('both dropped', () => (hubLog().match(/dropped, a request the older nextlevel left unsigned/g) || []).length === 2);
    assert.equal(readJsonFile(path.join(guard, 'untraced.json')).items.length, before, 'no card for them');
    assert.equal(run(ask(8).id), null);
    assert.deepEqual([owners, scans].flatMap((d) => fs.readdirSync(d)), []);
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("the owner's new key while the hub runs, with the hub's own older memory and record written after the fix's (the fix's last two renames): the hub starts its memory again by itself, nothing is set aside, and the next request runs (2B-1b12)", async () => {
  const p = makeProject();
  const other = tmpHome();
  let hub;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    p.spec('SG-07-ok', fileExists('ok.mjs'));
    p.spec('SG-08-ok', fileExists('ok.mjs'));
    hub = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the key', () => fs.existsSync(keyFile(p.repo, home)));
    assert.equal(p.hub(['dispatch', 'SG-07-ok']).code, 0);
    await waitUntil('the first job done', () => p.status('SG-07-ok')?.state === 'done', 20000);
    await waitUntil("the hub's memory to have rounds.json", () => tryJson(seenFile(p.repo, home))?.seqs?.[stateName('rounds.json')] > 0);
    // the fix, made elsewhere, and only its key and its record brought here, the record last: seen.json and acted.json
    // stay as the hub wrote them with the old key, as if its writes had landed after the fix's
    const { key } = newSigningKey(p.repo, { home: other });
    fs.copyFileSync(keyFile(p.repo, other), keyFile(p.repo, home));
    fs.copyFileSync(markerFile(p.repo, other), markerFile(p.repo, home));
    const hubLog = () => fs.readFileSync(p.state('logs', 'hub.log'), 'utf8');
    await waitUntil('the hub to see the new key', () => /nextlevel's signing key changed/.test(hubLog()));
    assert.equal(p.hub(['dispatch', 'SG-08-ok']).code, 0);
    await waitUntil('the second job done', () => p.status('SG-08-ok')?.state === 'done', 20000);
    assert.deepEqual(fs.existsSync(p.state('untraced')) ? fs.readdirSync(p.state('untraced')) : [], [], 'nothing is set aside');
    assert.doesNotMatch(hubLog(), /seen\.json: not acted on/);
    assert.ok(verify(readJsonFile(seenFile(p.repo, home)), { key, purpose: 'guard', name: 'guard:seen.json' }).ok, "the hub's memory is under the new key");
    assert.ok(verify(readJsonFile(p.state('rounds.json')), { key, purpose: 'state', name: stateName('rounds.json') }).ok, 'and its stores are signed with it again');
    // (its look at the PC's files, signed with the old key, went with it: a first look under the new key, no card)
    const look = path.join(guardDir(p.repo, home), 'pc-look.json');
    await waitUntil("the hub's look at the PC's files under the new key", () => verify(tryJson(look) || {}, { key, purpose: 'guard', name: 'guard:pc-look.json' }).ok);
    assert.equal(readJsonFile(look).change ?? null, null, 'and it says nothing changed');
    assert.equal(hub.exitCode, null, 'the hub runs');
  } finally {
    hub?.kill();
    p.cleanup();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test("the owner's new key takes the hub's look at the PC's files with it (pc-look.json was signed with the old one): the hub makes a first look, no card (2B-1b12)", () => {
  const home = tmpHome();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-sign-root-'));
  try {
    const { key } = projectSigningKey(root, { home, create: true });
    const look = path.join(guardDir(root, home), 'pc-look.json');
    fs.writeFileSync(look, JSON.stringify(sign({ base: {}, change: null }, { key, purpose: 'guard', name: 'guard:pc-look.json', by: 'hub' })));
    newSigningKey(root, { home });
    assert.equal(fs.existsSync(look), false);
    assert.equal(readJsonFile(seenFile(root, home)).pc, undefined, "and the hub's memory doesn't say it had looked");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a store as it is now: one that appears between the read and the look at the folder is read once more; none is none, and one that can't be read is said so", () => {
  const reads = (answers) => {
    let n = 0;
    return () => answers[Math.min(n++, answers.length - 1)];
  };
  // written between the read and the look: read again, and whole
  assert.deepEqual(readNow('f', reads([null, { a: 1 }]), () => true), { raw: { a: 1 }, none: false });
  // none at all
  assert.deepEqual(readNow('f', reads([null]), () => false), { raw: null, none: true });
  // there, and not JSON both times
  assert.deepEqual(readNow('f', reads([null, null]), () => true), { raw: null, none: false });
  // deleted between the two reads: none
  assert.deepEqual(readNow('f', reads([null, null]), reads([true, false])), { raw: null, none: true });
  // read at once: no second read
  let n = 0;
  assert.deepEqual(readNow('f', () => (n++, { b: 2 }), () => true), { raw: { b: 2 }, none: false });
  assert.equal(n, 1);
});

test("a signing key that is gone, and settings.json written by hand with autopilot on: no round starts, and Home says what it waits for", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    p.runUntilIdle(); // (the hub makes the key as it starts)
    assert.equal(p.hub(['note', 'add', 'Use pnpm']).code, 0); // (the owner acted: a round is owed once autopilot is on)
    const kf = keyFile(p.repo, p.env.HOME);
    fs.rmSync(kf);
    fs.writeFileSync(p.state('settings.json'), JSON.stringify({ autopilot: true, onAt: new Date().toISOString() }));
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    bg = p.hubInBackground(['run', '--tick-ms', '50'], { STUB_ORCH_PLAY: 'status' });
    await waitUntil('the rounds to be held for the key', () => /signing key can't be had.*no round starts/.test(tryJson(p.state('settings.json'))?.roundHeld || ''));
    await hubRounds(p, 5);
    assert.doesNotMatch(hubLog(), /a round starts|orchestrator cycle started/);
    assert.ok(!fs.existsSync(kf), 'the hub made no new key');
    assert.match(p.hub(['status']).out, /signing key can't be had/);
    assert.equal(bg.exitCode, null, 'the hub runs');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("settings.json: the dashboard signs what it writes and the hub takes it; autopilot turned on by hand while the hub runs is set aside, no round starts and the hub's last one is put back; with the hub stopped the dashboard reads the hub's last good copy and builds on it", async () => {
  const p = makeProject();
  let bg;
  let ui;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const file = p.state('settings.json');
    const name = stateName('settings.json');
    const hubLog = () => (fs.existsSync(p.state('logs', 'hub.log')) ? fs.readFileSync(p.state('logs', 'hub.log'), 'utf8') : '');
    const seen = () => tryJson(seenFile(p.repo, home))?.seqs?.[name];
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the hub to remember its settings', () => seen() !== undefined);
    const key = projectSigningKey(p.repo, { home }).key;
    ui = await startUi(p);
    const api = client(ui);
    assert.equal((await api.post('/api/autopilot', { on: false })).status, 200);
    const first = readJsonFile(file);
    assert.ok(verify(first, { key, purpose: 'state', name }).ok, 'signed for the state');
    assert.equal(first.autopilot, false);
    await waitUntil('the hub to take it', () => seen() >= first.sig.seq && verify(tryJson(storeCopyFile(p.repo, home, file)), { key, purpose: 'guard', name: 'guard:stores/settings.json' }).ok);
    // written by hand: autopilot on
    const plant = () => {
      const { sig, ...body } = readJsonFile(file);
      fs.writeFileSync(file, JSON.stringify({ ...body, autopilot: true, onAt: new Date().toISOString(), planted: 1 }));
    };
    plant();
    await waitUntil('the hand-written one to be set aside', () => /settings\.json: not acted on, nextlevel can't trace it \(it has no signature\): the hub's switches and holds \(settings\.json: autopilot's switch among them\); the last one the hub took is put back/.test(hubLog()));
    await waitUntil('the last good one back', () => verify(tryJson(file), { key, purpose: 'state', name }).ok);
    assert.equal(readJsonFile(file).autopilot, false, 'autopilot is off, as the owner left it');
    assert.equal(readJsonFile(file).planted, undefined);
    assert.ok(fs.readdirSync(p.state('untraced')).some((f) => f.endsWith('-settings.json')));
    await hubRounds(p, 3);
    assert.doesNotMatch(hubLog(), /a round starts/);
    assert.equal(bg.exitCode, null, 'the hub runs');
    // the hub stopped: the dashboard alone never reads, or builds on, one written by hand
    await stopBg(p, bg);
    bg = null;
    const top = Math.max(seen(), readJsonFile(file).sig.seq);
    plant();
    assert.equal((await api.get('/api/state')).json.autopilot.on, false, "the hub's last good copy");
    assert.equal((await api.post('/api/autopilot', { on: false })).status, 200);
    const now = readJsonFile(file);
    assert.ok(verify(now, { key, purpose: 'state', name }).ok);
    assert.equal(now.planted, undefined, 'what was written by hand was never signed');
    assert.ok(now.sig.seq > top - 1, "it counts on from the hub's number");
  } finally {
    await stopUi(ui);
    await stopBg(p, bg);
    p.cleanup();
  }
});

test("the cards' stores with the hub stopped: a command never builds on a store written by hand or on an older copy put back (its signature would make them the owner's): it builds on the hub's last good copy, and counts on from the hub's number", async () => {
  const p = makeProject();
  let bg;
  try {
    p.setConfig((c) => ({ ...c, hub: { ...c.hub, autopilot: false } }));
    const home = p.env.HOME;
    const file = p.state('notes.json');
    const name = stateName('notes.json');
    const texts = () => JSON.parse(p.hub(['note', 'list', '--all', '--json']).out).open.map((n) => n.text);
    const seen = () => tryJson(seenFile(p.repo, home))?.seqs?.[name];
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the hub to start its memory', () => seen() === 0);
    const key = projectSigningKey(p.repo, { home }).key;
    assert.equal(p.hub(['note', 'add', 'one']).code, 0);
    await waitUntil('the hub to take the first', () => seen() === 1);
    const older = fs.readFileSync(file, 'utf8');
    assert.equal(p.hub(['note', 'add', 'two']).code, 0);
    await waitUntil('the hub to take the second', () => seen() === 2);
    await stopBg(p, bg);
    // an older copy put back (its signature is good): what a command reads, and builds on, is the hub's last
    fs.writeFileSync(file, older);
    assert.deepEqual(texts(), ['one', 'two']);
    assert.equal(p.hub(['note', 'add', 'three']).code, 0);
    assert.deepEqual(texts(), ['one', 'two', 'three']);
    assert.equal(readJsonFile(file).sig.seq, 3, "one above the hub's number, not the put-back file's");
    // one written by hand: the same
    const { sig, ...body } = readJsonFile(file);
    fs.writeFileSync(file, JSON.stringify({ ...body, items: [...body.items, { ...body.items[0], id: 'N9', text: 'planted' }] }));
    assert.deepEqual(texts(), ['one', 'two'], "the hub's last good copy (it hasn't seen the third)");
    assert.equal(p.hub(['note', 'add', 'four']).code, 0);
    const now = readJsonFile(file);
    assert.ok(verify(now, { key, purpose: 'state', name }).ok);
    assert.ok(!now.items.some((n) => n.text === 'planted'), 'the planted note was never signed');
    // (review) the daily report reads the cards through the same check: a hand-written store's notes aren't counted
    const four = fs.readFileSync(file, 'utf8');
    const more = Array.from({ length: 7 }, (_, i) => ({ ...body.items[0], id: `N${20 + i}`, text: `planted ${i}` }));
    fs.writeFileSync(file, JSON.stringify({ ...body, items: [...body.items, ...more] }));
    const report = p.hub(['daily-report', '--no-send']);
    assert.equal(report.code, 0, report.out + report.err);
    assert.match(report.out, /Your notes: 2 not seen by the orchestrator yet/, "the hub's last good copy, not the 10 of the hand-written file");
    fs.writeFileSync(file, four);
    // deleted: a command's next write still counts on from the hub's number, so the hub takes it
    fs.rmSync(file);
    assert.equal(p.hub(['note', 'add', 'five']).code, 0);
    assert.equal(readJsonFile(file).sig.seq, 3);
    bg = p.hubInBackground(['run', '--tick-ms', '50']);
    await waitUntil('the hub to take it', () => seen() === 3);
    assert.ok(!fs.existsSync(p.state('untraced')), 'nothing was set aside');
  } finally {
    await stopBg(p, bg);
    p.cleanup();
  }
});
