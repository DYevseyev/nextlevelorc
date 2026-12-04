// The PC's files, signed (FR-017 part 2B, 2B-1b10; docs/design/FR-017-part2B.md 3.2): versions.json and channels.json
// say which nextlevel each project runs, so one line written by hand there (a project pinned to a release from before
// part 2B) turns every later check off for that project. From this step every writer signs them with the PC's key
// (`keys/pc.key` in the nextlevel folder, 32 random bytes, purpose `home`, names `home:versions.json` and
// `home:channels.json`, a number that rises with each write), and:
//   - a writer never signs over a file that fails its check: it stops, saying the repair (the installer, or the
//     doctor's fix, in the owner's own window, which show the file and sign it as it is);
//   - an older nextlevel writes them unsigned. That is expected only while the owner's signed note stands
//     (`keys/pc-away.json`): this version leaves it before a project moves to a version that signs less, and when the
//     key is made while the release or a channel already names one; a signing writer takes it away once none does.
//     A copy of a used note is refused by its number, kept in the key's record (`keys/pc.json`);
//   - the launcher only warns (src/launch.mjs has its own copy of the check); the hub's report comes with the next step.
// The key is made once, by the first owner's process of this version that writes one of the files: both are then
// signed as they are, once. After that a missing or changed key is never made again by itself.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonFile, updateJsonFile, withFileLock } from './filelock.mjs';
import { homeDir } from './home.mjs';
import { agentSession } from './session.mjs';
import { KEY_BYTES, keyHash, readKey, readMarker, sign, verify, writeOnce } from './sign.mjs';

export const PC_SIGNED = 1; // what this version signs of the PC's files. 1: versions.json and channels.json (2B-1b10)
export const pcKeyFile = () => path.join(homeDir(), 'keys', 'pc.key');
export const pcMarkerFile = () => path.join(homeDir(), 'keys', 'pc.json');
export const pcAwayFile = () => path.join(homeDir(), 'keys', 'pc-away.json');
export const PC_FILES = ['versions.json', 'channels.json'];
const pcFile = (name) => path.join(homeDir(), name);
const pcName = (file) => `home:${path.basename(file)}`;
const AWAY_NAME = 'home:keys/pc-away.json';
const MARKER_NAME = 'home:keys/pc.json';
// The key's record, signed with the key itself: its `away` (the last note's number taken away) can't be set back by hand
const markerText = (key, { since, away = 0, repairs = 0 }) => `${JSON.stringify(sign({ since, keyHash: keyHash(key), away, ...(repairs ? { repairs } : {}) }, { key, purpose: 'home', name: MARKER_NAME, by: 'owner', at: since }), null, 2)}\n`;
export const PC_FIX = 'Run the installer again, or in your own PowerShell window: nextlevel doctor --fix pc.key';
const VERSION_NAME = /^(v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})|[A-Za-z0-9][A-Za-z0-9._-]{0,59}@[0-9a-f]{7,12})$/;

// The number a version's folder says (read from its file, never its code run here): 0 for one from before, or unreadable
export function pcLevelOf(versionDir) {
  try {
    return Number(fs.readFileSync(path.join(versionDir, 'src', 'lib', 'pcfiles.mjs'), 'utf8').match(/^export const PC_SIGNED = (\d+);/m)?.[1]) || 0;
  } catch {
    return 0;
  }
}
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const readRaw = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return err.code === 'ENOENT' ? undefined : null; // (undefined: none; null: there, and not JSON)
  }
};
// The versions the release and the channels name now (those run, and so write these files), as the files say
export function namedVersions(versions = readRaw(pcFile('versions.json')), channels = readRaw(pcFile('channels.json'))) {
  const names = new Set();
  if (isObj(versions) && typeof versions.release === 'string') names.add(versions.release);
  for (const e of Object.values(isObj(channels) && isObj(channels.projects) ? channels.projects : {})) {
    if (isObj(e) && typeof (e.channel === 'pin' ? e.ref : e.channel === 'candidate' ? e.version : null) === 'string') names.add(e.channel === 'pin' ? e.ref : e.version);
  }
  return [...names].filter((n) => VERSION_NAME.test(n));
}
// The first of them that signs less than this version, or ''. A name whose folder is gone runs nothing, so writes
// nothing: a channel left on a pruned version doesn't keep the note standing
export const olderNamed = (names = namedVersions()) => names.find((n) => fs.existsSync(path.join(homeDir(), 'versions', n)) && pcLevelOf(path.join(homeDir(), 'versions', n)) < PC_SIGNED) || '';

// ---------- the key ----------
// -> { key } | { missing } (none was ever made) | { problem } (words for the owner, with the fix). `create`: the owner's
// processes that write the files. Its record is written last, after both files were signed as they are: until then no
// reader takes the key as made, so none finds a file "unsigned" in between.
export function pcKey({ create = false, at = new Date().toISOString() } = {}) {
  const kf = pcKeyFile();
  const mf = pcMarkerFile();
  let key = readKey(kf);
  const marker = readMarker(mf);
  if (marker === 'bad') return { problem: `the record of the PC's signing key (${mf}) can't be read. ${PC_FIX}` };
  if (key === 'bad') return { problem: `the PC's signing key (${kf}) can't be read as a key. ${PC_FIX}` };
  if (marker) {
    if (!key) return { problem: `the PC's signing key (${kf}) is gone, though this PC had one since ${String(marker.since || '').slice(0, 10)}. A new one isn't made by itself. ${PC_FIX}` };
    if (marker.keyHash !== keyHash(key)) return { problem: `the PC's signing key (${kf}) isn't the one this PC had since ${String(marker.since || '').slice(0, 10)}. ${PC_FIX}` };
    if (!verify(marker, { key, purpose: 'home', name: MARKER_NAME }).ok) return { problem: `the record of the PC's signing key (${mf}) was changed outside nextlevel. ${PC_FIX}` };
    return { key, marker };
  }
  // A key with no record: its record was deleted (by hand: the next write would then sign both files as they are, a
  // line written by hand with them), or nextlevel was stopped while it made the key. Never taken as "no key yet".
  const orphan = `the record of the PC's signing key (${mf}) is gone, though the key is there. The files aren't taken as they are by themselves. ${PC_FIX}`;
  if (!create) return key ? { problem: orphan } : { missing: true };
  // (made under a lock: a second process waits and finds the record, so a key without one is never a key being made)
  fs.mkdirSync(path.dirname(kf), { recursive: true });
  const made = withFileLock(kf, () => {
    if (readMarker(mf)) return null; // (another process made it meanwhile)
    if (readKey(kf)) return { problem: orphan };
    const fresh = randomBytes(KEY_BYTES);
    writeOnce(kf, `${fresh.toString('hex')}\n`);
    signAsTheyAre(fresh, at);
    const older = olderNamed();
    if (older) writeAway(fresh, { n: 1, to: older, at });
    writeOnce(mf, markerText(fresh, { since: at }));
    return null;
  });
  return made || pcKey({ create: false, at });
}
// Each file that doesn't verify is signed as it is (its number 1, or one above a number that verified). The first take
// when the key is made, and the owner's repair. -> the names signed
function signAsTheyAre(key, at) {
  const signed = [];
  for (const name of PC_FILES) {
    const file = pcFile(name);
    const cur = readRaw(file);
    if (!isObj(cur) || verify(cur, { key, purpose: 'home', name: pcName(file) }).ok) continue;
    updateJsonFile(
      file,
      (now) => {
        if (!isObj(now) || verify(now, { key, purpose: 'home', name: pcName(file) }).ok) return now;
        signed.push(name);
        return sign(now, { key, purpose: 'home', name: pcName(file), by: 'owner', at, seq: 1 });
      },
      {},
    );
  }
  return signed;
}

// ---------- the owner's note that an older nextlevel writes here ----------
function writeAway(key, { n, to, at = new Date().toISOString() }) {
  const file = pcAwayFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(sign({ n, to: String(to).slice(0, 80) }, { key, purpose: 'home', name: AWAY_NAME, by: 'owner', at }), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
}
const usedRepairs = (marker) => (Number.isSafeInteger(marker?.repairs) && marker.repairs >= 0 ? marker.repairs : 0);
const usedAway = (marker) => (Number.isSafeInteger(marker?.away) && marker.away >= 0 ? marker.away : 0);
// -> the note, when it stands: signed with the key, and its number above the last one taken away
export function pcAwayStanding(k = pcKey()) {
  if (!k.key) return null;
  const note = readRaw(pcAwayFile());
  if (!isObj(note) || !verify(note, { key: k.key, purpose: 'home', name: AWAY_NAME }).ok) return null;
  return Number.isSafeInteger(note.n) && note.n > usedAway(k.marker) ? note : null;
}
// Before a project moves to `to`, a version whose folder is `dir` (the updater's prepare, `nextlevel channel`): the
// owner's processes. -> { written } | { skipped: why }
export function markPcAway(to, dir, { at = new Date().toISOString() } = {}) {
  if (pcLevelOf(dir) >= PC_SIGNED) return { skipped: 'it signs these files too' };
  const k = pcKey({ create: !agentSession(), at });
  if (!k.key) return { skipped: k.problem || 'no key' };
  if (pcAwayStanding(k)) return { skipped: 'a note stands already' };
  const n = usedAway(k.marker) + 1;
  writeAway(k.key, { n, to, at });
  return { written: n };
}
// After a signed write: the note goes once the release and every channel name versions that sign (its number is kept
// as used, so a copy of it put back is no note)
function tendAway(k) {
  const note = pcAwayStanding(k);
  if (!note || olderNamed()) return;
  writeMarker(k.key, { since: k.marker.since, away: note.n, repairs: usedRepairs(k.marker) });
  fs.rmSync(pcAwayFile(), { force: true });
}

function writeMarker(key, fields) {
  const mf = pcMarkerFile();
  const tmp = `${mf}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, markerText(key, fields), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, mf);
}

// ---------- reading and writing ----------
// How a file stands: { state: 'good', seq } | 'none' | 'unkeyed' (no key was ever made) | 'expected' (it fails, and the
// owner's note stands) | 'failed' (with why) | 'key' (the key itself is the problem)
export function pcFileState(name, k = pcKey()) {
  const file = pcFile(name);
  const cur = readRaw(file);
  if (cur === undefined) return { state: 'none' };
  if (k.missing) return { state: 'unkeyed' };
  if (!k.key) return { state: 'key', why: k.problem };
  const v = isObj(cur) ? verify(cur, { key: k.key, purpose: 'home', name: pcName(file) }) : { ok: false, why: "it isn't a JSON object" };
  if (v.ok) return { state: 'good', seq: v.seq };
  const note = pcAwayStanding(k);
  return note ? { state: 'expected', why: v.why, to: note.to } : { state: 'failed', why: v.why };
}
export class PcFileProblem extends Error {
  constructor(message) {
    super(message);
    this.code = 'NEXTLEVEL_PC_FILE';
  }
}
// The one way this version writes versions.json or channels.json: under the file's lock, signed with the next number.
// `fn(current without its sig)` -> the new content. A file that fails with no note standing is never built on.
export function updatePcFile(file, fn) {
  const k = pcKey({ create: !agentSession() });
  if (k.problem) throw new PcFileProblem(`${path.basename(file)} wasn't written: ${k.problem}`);
  // (no key and none to be made here, an agent's session before the owner's first write: as before this step)
  if (!k.key) return updateJsonFile(file, (cur) => fn(cur), {});
  const name = pcName(file);
  let took = false;
  const next = updateJsonFile(
    file,
    (cur) => {
      const there = isObj(cur) && Object.keys(cur).length > 0;
      const v = there ? verify(cur, { key: k.key, purpose: 'home', name }) : { ok: false };
      if (there && !v.ok && !pcAwayStanding(k)) {
        throw new PcFileProblem(`${file} wasn't written by nextlevel (${v.why}), so nextlevel doesn't build on it or sign it: nothing was changed. Look at what it says; then, to take it as it is: ${PC_FIX}`);
      }
      took = there && !v.ok; // (under the owner's note: an older nextlevel's file, signed from 1 again)
      const { sig, ...body } = isObj(cur) ? cur : {};
      const { sig: _, ...out } = fn(body) || {};
      return sign(out, { key: k.key, purpose: 'home', name, by: 'owner', seq: (v.ok && Number.isSafeInteger(v.seq) ? v.seq : 0) + 1 });
    },
    {},
  );
  // (its number starts at 1 again, below what a hub saw before the older nextlevel wrote: counted in the key's record
  // like a repair, so the hub's look takes it as the owner's and not as an older copy put back)
  if (took) writeMarker(k.key, { since: k.marker.since, away: usedAway(k.marker), repairs: usedRepairs(k.marker) + 1 });
  tendAway(pcKey());
  return next;
}
// The owner's repair (the installer, the doctor's fix, in their own window): a key that is gone or changed is made
// anew, and each file that fails is signed as it is. -> { key: 'kept' | 'new', signed: [names] }
export function repairPcFiles({ at = new Date().toISOString() } = {}) {
  let k = pcKey({ create: true, at });
  let made = 'kept';
  if (!k.key) {
    const key = randomBytes(KEY_BYTES);
    for (const [file, text] of [
      [pcKeyFile(), `${key.toString('hex')}\n`],
      [pcMarkerFile(), markerText(key, { since: at })],
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    fs.rmSync(pcAwayFile(), { force: true }); // (signed with the old key)
    k = pcKey();
    made = 'new';
  }
  const signed = signAsTheyAre(k.key, at);
  // (a repair signs a file with the number 1: the key's record counts the repairs, so a hub that saw a higher number
  // takes the repaired file as the owner's, never as an older copy put back)
  if (made === 'kept' && signed.length) {
    writeMarker(k.key, { since: k.marker.since, away: usedAway(k.marker), repairs: usedRepairs(k.marker) + 1 });
    k = pcKey();
  }
  const older = olderNamed();
  if (older && !pcAwayStanding(k)) writeAway(k.key, { n: usedAway(k.marker) + 1, to: older, at });
  return { key: made, signed };
}
// What the two files say, in a line each, for the owner to read before a repair signs them
export function pcFilesSay() {
  const v = readJsonFile(pcFile('versions.json'), null);
  const c = readJsonFile(pcFile('channels.json'), null);
  const lines = [`the release channel runs ${isObj(v) && typeof v.release === 'string' ? v.release : 'nothing'}`];
  for (const [key, e] of Object.entries(isObj(c) && isObj(c.projects) ? c.projects : {})) {
    if (isObj(e)) lines.push(`${key}: ${e.channel === 'pin' ? `pinned to ${e.ref}` : e.channel === 'candidate' ? `the candidate ${e.ref} (${e.version})` : String(e.channel)}`);
  }
  return lines.map((l) => String(l).slice(0, 300));
}
