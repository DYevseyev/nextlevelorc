// The PC's files, signed (FR-017 part 2B, 2B-1b10; src/lib/pcfiles.mjs): versions.json and channels.json say which
// nextlevel each project runs. Every writer signs them with the PC's key; a writer never builds on one written by hand;
// an older nextlevel's unsigned write is expected only while the owner's signed note stands; the launcher warns.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pcWarning, verified } from '../src/launch.mjs';
import { PC_SIGNED, markPcAway, pcAwayFile, pcAwayStanding, pcFileState, pcFilesSay, pcKey, pcKeyFile, pcLevelOf, pcMarkerFile, repairPcFiles } from '../src/lib/pcfiles.mjs';
import { verify } from '../src/lib/sign.mjs';
import { channelsFile, readChannels, readVersions, setChannel, updateVersions, versionsFile } from '../src/lib/versions.mjs';

const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
// A nextlevel folder of its own for one test (NEXTLEVEL_HOME), with version folders: `signing` ones carry this
// version's pcfiles.mjs line, older ones nothing
function pcHome({ signing = [], older = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-pc-'));
  const before = { home: process.env.NEXTLEVEL_HOME, agent: process.env.NEXTLEVEL_AGENT };
  process.env.NEXTLEVEL_HOME = dir;
  delete process.env.NEXTLEVEL_AGENT;
  for (const name of signing) {
    fs.mkdirSync(path.join(dir, 'versions', name, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'versions', name, 'src', 'lib', 'pcfiles.mjs'), `export const PC_SIGNED = ${PC_SIGNED};\n`);
  }
  for (const name of older) fs.mkdirSync(path.join(dir, 'versions', name), { recursive: true });
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-pc-proj-'));
  return {
    dir,
    project,
    done() {
      for (const [k, v] of [['NEXTLEVEL_HOME', before.home], ['NEXTLEVEL_AGENT', before.agent]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(project, { recursive: true, force: true });
    },
  };
}

test("the PC's key is made at the first write, which takes both files as they are, once; every write after is signed with the next number, and the launcher's own check agrees", () => {
  const h = pcHome({ signing: ['v0.3.0', 'v0.4.0'] });
  try {
    // an install from before: both files unsigned
    fs.writeFileSync(versionsFile(), JSON.stringify({ protocol: 1, release: 'v0.3.0', installed: {} }));
    fs.writeFileSync(channelsFile(), JSON.stringify({ protocol: 1, projects: {} }));
    assert.deepEqual(pcKey(), { missing: true });
    assert.equal(pcFileState('versions.json').state, 'unkeyed');
    assert.equal(pcWarning(h.dir), '', 'no key was ever made: nothing to say');
    updateVersions(() => ({ release: 'v0.4.0', previous: 'v0.3.0' }));
    const k = pcKey();
    assert.ok(k.key && fs.existsSync(pcKeyFile()) && fs.existsSync(pcMarkerFile()));
    assert.equal(readVersions().release, 'v0.4.0');
    assert.equal(read(versionsFile()).sig.seq, 2, 'taken as it was (1), then written (2)');
    assert.equal(read(channelsFile()).sig.seq, 1, 'the other file was taken as it was too');
    assert.ok(!fs.existsSync(pcAwayFile()), 'no older nextlevel is named: no note');
    setChannel(h.project, { channel: 'pin', ref: 'v0.3.0' });
    assert.equal(read(channelsFile()).sig.seq, 2);
    assert.equal(Object.values(readChannels().projects)[0].ref, 'v0.3.0');
    for (const name of ['versions.json', 'channels.json']) {
      const obj = read(path.join(h.dir, name));
      assert.equal(pcFileState(name).state, 'good');
      assert.ok(verify(obj, { key: k.key, purpose: 'home', name: `home:${name}` }).ok);
      assert.ok(verified(obj, k.key, `home:${name}`), "the launcher's copy of the check takes it");
      assert.ok(!verified({ ...obj, protocol: 2 }, k.key, `home:${name}`), 'and not a changed one');
      assert.ok(!verified(obj, k.key, 'home:other.json'), 'nor under another name');
    }
    assert.equal(pcWarning(h.dir), '');
  } finally {
    h.done();
  }
});

test("a line written by hand (a project pinned to an older release): the file fails, no writer builds on it or signs it, the launcher warns, and the owner's repair shows it and takes it as it is", () => {
  const h = pcHome({ signing: ['v0.3.0', 'v0.4.0'] });
  try {
    updateVersions(() => ({ release: 'v0.4.0' }));
    setChannel(h.project, { channel: 'pin', ref: 'v0.4.0' });
    const signed = read(channelsFile());
    // by hand, the signature kept: a stale signature is a failed one
    const key = Object.keys(signed.projects)[0];
    const forged = { ...signed, projects: { [key]: { channel: 'pin', ref: 'v0.3.0' } } };
    fs.writeFileSync(channelsFile(), JSON.stringify(forged));
    assert.deepEqual(pcFileState('channels.json'), { state: 'failed', why: "its signature doesn't match (it wasn't written by nextlevel, or was changed after)" });
    assert.match(pcWarning(h.dir), /channels\.json \(which nextlevel each project runs\) wasn't written by nextlevel/);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-pc-other-'));
    try {
      assert.throws(() => setChannel(other, { channel: 'pin', ref: 'v0.4.0' }), (err) => err.code === 'NEXTLEVEL_PC_FILE' && /wasn't written by nextlevel .* nothing was changed/.test(err.message) && /nextlevel doctor --fix pc\.key/.test(err.message));
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
    assert.deepEqual(read(channelsFile()), forged, 'nothing was signed over it');
    // with no signature at all: the same
    fs.writeFileSync(channelsFile(), JSON.stringify({ protocol: 1, projects: forged.projects }));
    assert.equal(pcFileState('channels.json').why, 'it has no signature');
    updateVersions(() => ({ previous: 'v0.3.0' })); // (the other file is good: it is written)
    assert.equal(pcFileState('versions.json').state, 'good');
    // the repair, in the owner's window: what the files say, then signed as they are
    assert.ok(pcFilesSay().some((l) => l.endsWith(': pinned to v0.3.0')));
    assert.deepEqual(repairPcFiles(), { key: 'kept', signed: ['channels.json'] });
    assert.equal(pcFileState('channels.json').state, 'good');
    assert.equal(pcWarning(h.dir), '');
    setChannel(h.project, null);
    assert.deepEqual(readChannels().projects, {});
  } finally {
    h.done();
  }
});

test("an older nextlevel writes the files unsigned: expected only while the owner's signed note stands; the note goes once no named version is older, and a copy of it put back is no note", () => {
  const h = pcHome({ signing: ['v0.4.0', 'main@1a2b3c4'], older: ['v0.2.0'] });
  try {
    assert.equal(pcLevelOf(path.join(h.dir, 'versions', 'v0.2.0')), 0);
    assert.equal(pcLevelOf(path.join(h.dir, 'versions', 'v0.4.0')), PC_SIGNED);
    // the key is made while the release is still the older one (a candidate brought this step): the note is written
    fs.writeFileSync(versionsFile(), JSON.stringify({ protocol: 1, release: 'v0.2.0', installed: {} }));
    setChannel(h.project, { channel: 'candidate', ref: 'main', version: 'main@1a2b3c4' });
    const note = read(pcAwayFile());
    assert.deepEqual([note.n, note.to], [1, 'v0.2.0']);
    assert.ok(pcAwayStanding());
    // the older nextlevel writes (its installer, its prune): unsigned, and expected
    fs.writeFileSync(versionsFile(), JSON.stringify({ protocol: 1, release: 'v0.2.0', installed: {}, store: '/tool' }));
    assert.deepEqual(pcFileState('versions.json'), { state: 'expected', why: 'it has no signature', to: 'v0.2.0' });
    assert.equal(pcWarning(h.dir), '', 'the launcher says nothing while the note stands');
    // a signing writer signs what it finds while the note stands; the release still names the older one: the note stays
    updateVersions(() => ({ previous: null }));
    assert.equal(pcFileState('versions.json').state, 'good');
    assert.ok(pcAwayStanding());
    // the update to a version that signs: no named version is older any more, the note goes and its number is used
    const copy = fs.readFileSync(pcAwayFile());
    updateVersions(() => ({ release: 'v0.4.0', previous: 'v0.2.0' }));
    assert.ok(!fs.existsSync(pcAwayFile()));
    assert.equal(read(pcMarkerFile()).away, 1);
    // a copy of the used note put back, and an unsigned write: not expected
    fs.writeFileSync(pcAwayFile(), copy);
    assert.equal(pcAwayStanding(), null);
    // nor with the used number set back by hand in the key's record: the record is signed too
    const record = fs.readFileSync(pcMarkerFile(), 'utf8');
    fs.writeFileSync(pcMarkerFile(), JSON.stringify({ ...JSON.parse(record), away: 0 }));
    assert.match(pcKey().problem, /record of the PC's signing key .* was changed outside nextlevel/);
    assert.equal(pcAwayStanding(), null);
    assert.match(pcWarning(h.dir), /record of this PC's signing key .* was changed outside nextlevel/);
    fs.writeFileSync(pcMarkerFile(), record);
    fs.writeFileSync(versionsFile(), JSON.stringify({ protocol: 1, release: 'v0.2.0', installed: {} }));
    assert.equal(pcFileState('versions.json').state, 'failed');
    assert.match(pcWarning(h.dir), /versions\.json/);
    assert.throws(() => updateVersions(() => ({ previous: null })), (err) => err.code === 'NEXTLEVEL_PC_FILE');
    // a Go back or an older pin: this version leaves a new note, with the next number, before it hands over
    fs.rmSync(pcAwayFile());
    repairPcFiles();
    assert.deepEqual(read(pcAwayFile()).n, 2, 'the repair found the release naming the older one');
    assert.deepEqual(markPcAway('v0.2.0', path.join(h.dir, 'versions', 'v0.2.0')), { skipped: 'a note stands already' });
    assert.deepEqual(markPcAway('v0.4.0', path.join(h.dir, 'versions', 'v0.4.0')), { skipped: 'it signs these files too' });
  } finally {
    h.done();
  }
});

test("the key gone after this PC had one: nothing is written and no key is made by itself; in an agent's session no key is made and nothing is repaired from a command", () => {
  const h = pcHome({ signing: ['v0.4.0'] });
  try {
    // an agent's session before the owner's first write: as before this step, unsigned, no key
    process.env.NEXTLEVEL_AGENT = 'orchestrator';
    updateVersions(() => ({ release: 'v0.4.0' }));
    assert.ok(!fs.existsSync(pcKeyFile()) && !read(versionsFile()).sig);
    assert.deepEqual(markPcAway('v0.2.0', path.join(h.dir, 'versions', 'v0.2.0')), { skipped: 'no key' });
    delete process.env.NEXTLEVEL_AGENT;
    updateVersions(() => ({ release: 'v0.4.0' }));
    assert.equal(pcFileState('versions.json').state, 'good');
    const before = fs.readFileSync(versionsFile(), 'utf8');
    fs.rmSync(pcKeyFile());
    assert.match(pcKey({ create: true }).problem, /is gone, though this PC had one since .* A new one isn't made by itself/);
    assert.equal(pcFileState('versions.json').state, 'key');
    assert.match(pcWarning(h.dir), /signing key .* is gone or was changed/);
    assert.throws(() => updateVersions(() => ({ release: 'v0.4.0' })), (err) => err.code === 'NEXTLEVEL_PC_FILE');
    assert.equal(fs.readFileSync(versionsFile(), 'utf8'), before);
    assert.ok(!fs.existsSync(pcKeyFile()));
    assert.deepEqual(repairPcFiles(), { key: 'new', signed: ['versions.json'] });
    assert.equal(pcFileState('versions.json').state, 'good');
    assert.equal(pcWarning(h.dir), '');
    // the key's record deleted beside a line written by hand: not "no key yet", so the next write doesn't sign it
    setChannel(h.project, { channel: 'pin', ref: 'v0.4.0' });
    const c = read(channelsFile());
    const [entry] = Object.keys(c.projects);
    c.projects[entry].ref = 'v0.2.0';
    fs.writeFileSync(channelsFile(), JSON.stringify(c));
    fs.rmSync(pcMarkerFile());
    assert.match(pcKey().problem, /record of the PC's signing key .* is gone, though the key is there/);
    assert.match(pcWarning(h.dir), /record of this PC's signing key .* is gone/);
    const forged = fs.readFileSync(channelsFile(), 'utf8');
    assert.throws(() => setChannel(h.project, null), (err) => err.code === 'NEXTLEVEL_PC_FILE');
    assert.throws(() => updateVersions(() => ({ release: 'v0.4.0' })), (err) => err.code === 'NEXTLEVEL_PC_FILE');
    assert.equal(fs.readFileSync(channelsFile(), 'utf8'), forged);
    assert.deepEqual(repairPcFiles(), { key: 'new', signed: ['versions.json', 'channels.json'] });
    assert.equal(pcWarning(h.dir), '');
  } finally {
    h.done();
  }
});
