// The hub's look at the PC's files (FR-017 part 2B, 2B-1b10, second part; src/lib/pclook.mjs): a file nextlevel didn't
// sign that moves this project to another channel or version is a card and holds dispatch; one that fails otherwise is
// a card without a hold, or a line in hub.log while the owner's note stands; an older signed copy put back is said too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { guardDir } from '../src/lib/guard.mjs';
import { ownerNeeds } from '../src/lib/overview.mjs';
import { PC_SIGNED, markPcAway, pcAwayStanding, repairPcFiles } from '../src/lib/pcfiles.mjs';
import { PC_LOOK, judgePcLook, lookRecordShape } from '../src/lib/pclook.mjs';
import { channelsFile, projectKey, setChannel, updateVersions, versionsFile } from '../src/lib/versions.mjs';
import { fileExists, makeProject } from './helpers.mjs';
import { client, startUi, stopUi } from './ui-helpers.mjs';

const exited = (child) => new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
async function fakeNtfy() {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push(JSON.parse(body));
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, got, close: () => new Promise((r) => server.close(r)) };
}

const file = (state, seq, hash, why = '') => ({ state, seq, why, hash });
const look = (over = {}) => ({ at: 't', key: 'k1', away: 0, repairs: 0, channel: 'the release channel', version: 'v0.4.0', ...over, files: { 'versions.json': file('good', 3, 'v1'), 'channels.json': file('good', 5, 'c1'), ...(over.files || {}) } });

test('the look, judged: signed changes are the new baseline; a failing file, a file gone, an older copy and the key each say what they are, once', () => {
  // the first look, and nothing wrong
  assert.deepEqual(judgePcLook(null, look()), { own: false, bad: [], expected: false });
  // the owner's signed change of this project's channel: own, and nothing bad
  const moved = look({ channel: 'pinned to v0.3.0', version: 'v0.3.0', files: { 'channels.json': file('good', 6, 'c2') } });
  assert.deepEqual(judgePcLook(look(), moved), { own: true, bad: [], expected: false });
  // the same, in a file nextlevel didn't sign
  const forged = look({ channel: 'pinned to v0.3.0', version: 'v0.3.0', files: { 'channels.json': file('failed', null, 'c2', 'its signature fails') } });
  let j = judgePcLook(look(), forged);
  assert.equal(j.own, true);
  assert.equal(j.expected, false);
  assert.deepEqual(j.bad.map((x) => [x.name, x.kind]), [['channels.json', 'failed']]);
  assert.match(j.bad[0].words, /channels\.json wasn't written by nextlevel \(its signature fails\)/);
  // once the owner has seen it (the base holds it), it is said no more; another hand-written line is
  assert.deepEqual(judgePcLook(forged, forged).bad, []);
  assert.equal(judgePcLook(forged, { ...forged, files: { ...forged.files, 'channels.json': file('failed', null, 'c3', 'its signature fails') } }).bad.length, 1);
  // under the owner's note: expected
  const older = look({ files: { 'versions.json': file('expected', null, 'v2', 'it has no signature') } });
  j = judgePcLook(look(), older);
  assert.deepEqual([j.own, j.expected, j.bad[0].kind], [false, true, 'expected']);
  // the note gone with the file as it was: it fails now
  assert.equal(judgePcLook(older, { ...older, files: { ...older.files, 'versions.json': file('failed', null, 'v2', 'it has no signature') } }).bad[0].kind, 'failed');
  // an older signed copy put back, a file gone
  j = judgePcLook(look(), look({ files: { 'channels.json': file('good', 4, 'c0') } }));
  assert.match(j.bad[0].words, /channels\.json is an older copy put back \(its number 4 is below 5/);
  assert.equal(judgePcLook(look(), look({ files: { 'channels.json': file('none', null, '') } })).bad[0].kind, 'gone');
  // the owner's repair signs with the number 1 and counts in the key's record: never "put back"; nor a new key
  assert.deepEqual(judgePcLook(look(), look({ repairs: 1, files: { 'channels.json': file('good', 1, 'c9') } })).bad, []);
  j = judgePcLook(look(), look({ key: 'k2', files: { 'channels.json': file('good', 1, 'c9') } }));
  assert.deepEqual(j.bad.map((x) => [x.name, x.kind]), [['keys/pc.key', 'key']]);
  assert.deepEqual(judgePcLook(look({ key: 'k2' }), look({ key: 'k2' })).bad, [], 'once the base holds the new key, no more');
  // the key and its record gone (the next write would make a new key and take the files as they are)
  j = judgePcLook(look(), look({ key: '', files: { 'versions.json': file('unkeyed', null, 'v1'), 'channels.json': file('unkeyed', null, 'c1') } }));
  assert.deepEqual(j.bad.map((x) => x.kind), ['key', 'key']);
  // the key's record put back as it was before a note was used
  j = judgePcLook(look({ away: 2 }), look({ away: 1 }));
  assert.match(j.bad[0].words, /record of this PC's signing key is an older copy put back/);
  // the record's shape check keeps only what it knows
  const rec = lookRecordShape({ base: { ...look(), extra: 1 }, change: { at: 't', hold: 1, words: ['a\u0007b'], x: 2 } });
  assert.deepEqual(rec.change, { at: 't', hold: false, words: ['a?b'] });
  assert.equal(rec.base.extra, undefined);
  assert.equal(lookRecordShape({ base: 1 }), null);
});

test("Home's card: an error with the hold's words when the change moves this project, a warning when it doesn't", () => {
  const b = { active: [], queued: [], review: [], waiting: [], milestones: [], hub: { running: true }, autopilot: { on: false } };
  const held = ownerNeeds({ ...b, pcChange: { at: 't', hold: true, changes: ["channels.json wasn't written by nextlevel (its signature fails)", 'this project went from the release channel (nextlevel v0.4.0) to pinned to v0.3.0 (nextlevel v0.3.0)'] } }).find((n) => n.kind === 'pcfiles');
  assert.equal(held.level, 'error');
  assert.match(held.text, /pinned to v0\.3\.0 \(nextlevel v0\.3\.0\)/);
  assert.match(held.why, /No task starts here until you press Seen/);
  assert.deepEqual(held.action, { label: 'Seen', post: '/api/pcfiles', body: {} });
  const other = ownerNeeds({ ...b, pcChange: { at: 't', hold: false, changes: ['channels.json is gone'] } }).find((n) => n.kind === 'pcfiles');
  assert.equal(other.level, 'warn');
  assert.doesNotMatch(other.why, /No task starts/);
});

test("a line written into channels.json by hand that pins this project to an older nextlevel: Home's card, one phone message, tasks wait until the owner's Seen; a line for another project is a card without a hold; the owner's repair takes the card away; the hub's memory deleted is said", async () => {
  const p = makeProject();
  const ntfy = await fakeNtfy();
  const home = path.join(p.env.HOME, '.nextlevel');
  const before = { home: process.env.NEXTLEVEL_HOME, agent: process.env.NEXTLEVEL_AGENT };
  process.env.NEXTLEVEL_HOME = home; // (the test writes the PC's files as the owner's commands do)
  delete process.env.NEXTLEVEL_AGENT;
  const run = () => exited(p.hubInBackground(['run', '--exit-when-idle', '--tick-ms', '200'], { NTFY_TOPIC: 'a-long-random-topic-for-tests-1234' }));
  const log = () => fs.readFileSync(p.state('logs', 'hub.log'), 'utf8');
  const phone = () => ntfy.got.filter((m) => m.title === 'proj: which nextlevel a project runs was changed');
  const byHand = (fn) => {
    const cur = JSON.parse(fs.readFileSync(channelsFile(), 'utf8'));
    fs.writeFileSync(channelsFile(), JSON.stringify(fn(cur), null, 2)); // (its old signature stays, as a hand edit leaves it)
  };
  let ui;
  const card = async () => {
    ui = await startUi(p);
    const c = (await client(ui).get('/api/state')).json.needs.find((n) => n.kind === 'pcfiles');
    return c;
  };
  const closeUi = async () => {
    await stopUi(ui);
    ui = null;
  };
  try {
    for (const name of ['v0.3.0', 'v0.4.0']) {
      fs.mkdirSync(path.join(home, 'versions', name, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(home, 'versions', name, 'src', 'lib', 'pcfiles.mjs'), `export const PC_SIGNED = ${PC_SIGNED};\n`);
    }
    updateVersions(() => ({ release: 'v0.4.0' }));
    setChannel(p.repo, null);
    p.setConfig((c) => ({ ...c, notifications: { server: ntfy.url } }));
    for (const id of ['PL-01-ok', 'PL-02-ok', 'PL-03-ok']) p.spec(id, fileExists('ok.mjs'));
    // The first look: the baseline, nothing said
    p.hub(['dispatch', 'PL-01-ok']);
    await run();
    assert.equal(p.status('PL-01-ok').state, 'done');
    const lookFile = path.join(guardDir(p.repo, p.env.HOME), PC_LOOK);
    assert.equal(JSON.parse(fs.readFileSync(lookFile, 'utf8')).base.version, 'v0.4.0');
    assert.equal(phone().length, 0);
    // The owner's own signed change is the new baseline, with a line in hub.log and no card
    setChannel(p.repo, { channel: 'pin', ref: 'v0.4.0' });
    await run();
    assert.match(log(), /which nextlevel this project runs changed, signed by nextlevel: this project went from the release channel \(nextlevel v0\.4\.0\) to pinned to v0\.4\.0/);
    assert.equal(JSON.parse(fs.readFileSync(lookFile, 'utf8')).change, null);
    // By hand: this project pinned to an older release
    byHand((c) => ({ ...c, projects: { ...c.projects, [projectKey(p.repo)]: { channel: 'pin', ref: 'v0.3.0' } } }));
    p.hub(['dispatch', 'PL-02-ok']);
    await run();
    assert.equal(p.status('PL-02-ok').state, 'queued');
    assert.match(p.status('PL-02-ok').waiting, /which nextlevel this project runs was changed outside nextlevel: no task starts until you press Seen on Home/);
    assert.match(log(), /were changed outside nextlevel: channels\.json wasn't written by nextlevel .*pinned to v0\.3\.0 \(nextlevel v0\.3\.0\)\. Dispatch waits for your Seen on the dashboard\. Nothing was put back/);
    assert.equal(phone().length, 1, JSON.stringify(ntfy.got.map((m) => m.title)));
    assert.match(phone()[0].message, /No task starts here until you press Seen/);
    await run();
    assert.equal(phone().length, 1, 'said once');
    let c = await card();
    assert.equal(c.level, 'error');
    assert.match(c.text, /pinned to v0\.3\.0 \(nextlevel v0\.3\.0\)/);
    assert.equal(fs.readFileSync(channelsFile(), 'utf8').includes('v0.3.0'), true, 'nothing is put back');
    // The owner's Seen: tasks start again, and the file as it is is the baseline
    assert.equal((await client(ui).post('/api/pcfiles', {})).json?.ok, true);
    assert.equal((await client(ui).get('/api/state')).json.needs.find((n) => n.kind === 'pcfiles'), undefined);
    await closeUi();
    await run();
    assert.equal(p.status('PL-02-ok').state, 'done');
    assert.equal(p.status('PL-02-ok').waiting ?? null, null);
    assert.equal(phone().length, 1);
    // By hand again, for another project: a card, and nothing held here
    byHand((c2) => ({ ...c2, projects: { ...c2.projects, '/some/other/project': { channel: 'pin', ref: 'v0.3.0' } } }));
    p.hub(['dispatch', 'PL-03-ok']);
    await run();
    assert.equal(p.status('PL-03-ok').state, 'done');
    assert.equal(phone().length, 2);
    assert.doesNotMatch(phone()[1].message, /No task starts/);
    c = await card();
    assert.equal(c.level, 'warn');
    await closeUi();
    // The owner's repair signs the files as they are: the card goes by itself
    assert.deepEqual(repairPcFiles().signed, ['channels.json']);
    await run();
    assert.equal(JSON.parse(fs.readFileSync(lookFile, 'utf8')).change, null);
    assert.equal(phone().length, 2);
    // The hub's memory deleted: said, with a hold, until Seen
    fs.rmSync(lookFile);
    await run();
    c = await card();
    assert.equal(c.level, 'error');
    assert.match(c.text, /the hub's memory of which nextlevel this project runs \(pc-look\.json\) is gone/);
    await closeUi();
    await run();
    assert.equal(JSON.parse(fs.readFileSync(lookFile, 'utf8')).change?.sticky, true, 'only Seen takes it away');
  } finally {
    if (ui) await stopUi(ui);
    await ntfy.close();
    for (const [k, v] of [['NEXTLEVEL_HOME', before.home], ['NEXTLEVEL_AGENT', before.agent]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    p.cleanup();
  }
});

test("while an older nextlevel may write the files (the owner's note stands): its unsigned write followed by the owner's own signed change holds nothing; a line by hand that moves this project stays held when a later write signs the file", async () => {
  const p = makeProject();
  const home = path.join(p.env.HOME, '.nextlevel');
  const before = { home: process.env.NEXTLEVEL_HOME, agent: process.env.NEXTLEVEL_AGENT };
  process.env.NEXTLEVEL_HOME = home;
  delete process.env.NEXTLEVEL_AGENT;
  const run = () => exited(p.hubInBackground(['run', '--exit-when-idle', '--tick-ms', '200']));
  const log = () => fs.readFileSync(p.state('logs', 'hub.log'), 'utf8');
  const lookFile = path.join(guardDir(p.repo, p.env.HOME), PC_LOOK);
  const rec = () => JSON.parse(fs.readFileSync(lookFile, 'utf8'));
  try {
    for (const name of ['v0.3.0', 'v0.4.0']) {
      fs.mkdirSync(path.join(home, 'versions', name, 'src', 'lib'), { recursive: true });
      fs.writeFileSync(path.join(home, 'versions', name, 'src', 'lib', 'pcfiles.mjs'), `export const PC_SIGNED = ${PC_SIGNED};\n`);
    }
    fs.mkdirSync(path.join(home, 'versions', 'v0.2.0'), { recursive: true }); // (from before the PC's files were signed)
    updateVersions(() => ({ release: 'v0.4.0' }));
    updateVersions(() => ({ wentBackFrom: null }));
    setChannel(p.repo, { channel: 'pin', ref: 'v0.3.0' });
    // another project stays on the older release: the owner's channel change there leaves the note
    assert.deepEqual(markPcAway('v0.2.0', path.join(home, 'versions', 'v0.2.0')), { written: 1 });
    setChannel('/some/older/project', { channel: 'pin', ref: 'v0.2.0' });
    assert.ok(pcAwayStanding());
    for (const id of ['PN-01-ok', 'PN-02-ok', 'PN-03-ok']) p.spec(id, fileExists('ok.mjs'));
    p.hub(['dispatch', 'PN-01-ok']);
    await run();
    assert.equal(p.status('PN-01-ok').state, 'done');
    assert.equal(rec().base.files['versions.json'].seq, 2);
    // the older nextlevel writes versions.json, unsigned; then the owner's own signed change of this project's channel
    const { sig, ...body } = JSON.parse(fs.readFileSync(versionsFile(), 'utf8'));
    fs.writeFileSync(versionsFile(), JSON.stringify(body));
    setChannel(p.repo, { channel: 'pin', ref: 'v0.4.0' });
    updateVersions(() => ({ wentBackFrom: null })); // (signed again, from the number 1)
    p.hub(['dispatch', 'PN-02-ok']);
    await run();
    assert.equal(p.status('PN-02-ok').state, 'done', log());
    assert.equal(rec().change, null);
    assert.doesNotMatch(log(), /older copy put back|changed outside nextlevel/);
    // a line by hand that pins this project to the older release: held, though the note makes an unsigned file expected
    const cur = JSON.parse(fs.readFileSync(channelsFile(), 'utf8'));
    fs.writeFileSync(channelsFile(), JSON.stringify({ ...cur, projects: { ...cur.projects, [projectKey(p.repo)]: { channel: 'pin', ref: 'v0.2.0' } } }));
    p.hub(['dispatch', 'PN-03-ok']);
    await run();
    assert.equal(p.status('PN-03-ok').state, 'queued', log());
    assert.equal(rec().change.hold, true);
    // the owner's next write elsewhere signs the file as it finds it (the note stands): the card and the hold stay
    setChannel('/some/third/project', { channel: 'pin', ref: 'v0.4.0' });
    await run();
    assert.equal(p.status('PN-03-ok').state, 'queued', log());
    assert.equal(rec().change?.hold, true, 'only Seen, or this project back on what it ran, takes it away');
    assert.equal(rec().base.channel, 'pinned to v0.4.0');
  } finally {
    for (const [k, v] of [['NEXTLEVEL_HOME', before.home], ['NEXTLEVEL_AGENT', before.agent]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    p.cleanup();
  }
});
