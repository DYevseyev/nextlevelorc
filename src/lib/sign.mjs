// Signed requests (FR-017 part 2B, 2B-1b; docs/design/FR-017-part2B.md 3.2). What the commands, the dashboard and the hub
// write for the hub to act on carries an HMAC made with a key per project kept outside the project
// (~/.nextlevel/keys/<project key>.key). A worker that writes a request file by hand (a job into queue/, a message into
// outbox/, wakeup.json, round-now.json) has no key in its own files, so the hub sets its file aside, unacted on. In layer 1
// a worker that reads the key from the owner's profile can still sign: that is out of scope there (section 7), and the
// agents' account closes it (layer 2).
//
// The signature is a field `sig: { v: 1, by, at, mac }` (and `seq` for a store, from 2B-1b2 on). `mac` is HMAC-SHA256,
// with a key derived per purpose from the project's key (HKDF: `requests`, `state`, `guard`), over v, by, at, seq, the
// file's name with its root (`state:queue/x.json`) and the object without `sig` in a canonical form (keys sorted at every
// depth). `by` is for logs and Home only: the key is the proof. Pure but the key's file and its marker.
import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { guardDir, projectKey } from './guard.mjs';

export const SIG_V = 1;
export const KEY_BYTES = 32;
const BY = new Set(['owner', 'orchestrator', 'dashboard', 'hub']);
const PURPOSES = new Set(['requests', 'state', 'guard', 'home']); // (`home`: the PC's files, with the PC's key: lib/pcfiles.mjs)

export const keysDir = (home) => path.join(home, '.nextlevel', 'keys');
export const keyFile = (root, home) => path.join(keysDir(home), `${projectKey(root)}.key`);
// The marker beside the guard's records: the key's hash since it was made. Once it is there a missing or changed key is
// never made again by itself (a worker that deleted the key must not get a fresh one its own files then match)
export const markerFile = (root, home) => path.join(guardDir(root, home), 'signing.json');
export const keyHash = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);
// The hub's record of the requests it acted on (signed with the key's `guard` purpose), started empty with each new key:
// once a key is there, the record missing means it was deleted, which the hub doesn't take as "nothing acted on yet"
export const actedFile = (root, home) => path.join(guardDir(root, home), 'acted.json');
// The hub's memory of the highest number (`seq`) it took of each signed store (2B-1b2), signed with the `guard` purpose
// and started empty with each new key; the last good copy of each store lies beside it in stores/
export const seenFile = (root, home) => path.join(guardDir(root, home), 'seen.json');
export const storeCopyFile = (root, home, name) => path.join(guardDir(root, home), 'stores', path.basename(name));
// What this version signs of the stores (a number that rises with each step that signs more of them). A version whose
// number is lower writes some of them unsigned: before the owner moves a project to one (Go back, an older pin or
// candidate), this version leaves a signed note in the guard's folder (stores-away.json), and the hub of a version that
// signs them, finding it, takes the stores as they are once more (the design's "Going forward again"). The note carries
// a number one above the count in seen.json, which the hub raises as it takes it: a copy of an old note is refused.
export const STORES_SIGNED = 7; // 7: the stop and reopen requests (hub-stop.json, ui-stop.json, ui-open.json: not stores, but an older version's update writes its stops unsigned, 2B-1b9). 1: rounds.json, closed.json (2B-1b2). 2: the cards, notes.json and handoff.json (2B-1b3). 3: settings.json (2B-1b4). 4: jobs' status.json (2B-1b6). 5: jobs' job.json (2B-1b7). 6: jobs' run.json (2B-1b8)
export const awayFile = (root, home) => path.join(guardDir(root, home), 'stores-away.json');
// The number a version's folder says (read from its file, never its code run here): 0 for one from before, or unreadable
export function storesLevelOf(versionDir) {
  try {
    return Number(fs.readFileSync(path.join(versionDir, 'src', 'lib', 'sign.mjs'), 'utf8').match(/^export const STORES_SIGNED = (\d+);/m)?.[1]) || 0;
  } catch {
    return 0;
  }
}
// The owner's processes (the updater, `nextlevel channel`) call this before a project moves to a version that signs
// less. -> { written } or { skipped: why } (no key, or a memory that can't be trusted: then nothing was signed to begin
// with, or the hub is strict and the owner's new key is the way)
// `level`: what the version it moves to signs (storesLevelOf): the note is for a hub that signs more than that, and a hub
// that signs no more leaves it where it is (a Go back from a later step to this one must not use it up here).
export function markAway(root, { home, to = '', level = 0, at = new Date().toISOString() } = {}) {
  const k = projectSigningKey(root, { home });
  if (!k.key) return { skipped: 'no key' };
  let seen = null;
  try {
    seen = JSON.parse(fs.readFileSync(seenFile(root, home), 'utf8'));
  } catch {
    return { skipped: 'no memory of the stores yet' };
  }
  if (!verify(seen, { key: k.key, purpose: 'guard', name: 'guard:seen.json' }).ok) return { skipped: "the hub's memory of the stores doesn't verify" };
  const n = (Number.isSafeInteger(seen.away) && seen.away >= 0 ? seen.away : 0) + 1;
  const file = awayFile(root, home);
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(sign({ n, to: String(to).slice(0, 80), level: Number.isSafeInteger(level) && level >= 0 ? level : 0 }, { key: k.key, purpose: 'guard', name: 'guard:stores-away.json', by: 'owner', at }), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, file);
  return { written: n };
}
// Whether the owner's note stands now: signed, its number the next the hub's memory takes (not a copy of a used one), and
// for a version that signs less than this one. -> the note, or null. Read from the files, for any process of the owner's.
export function awayStanding(root, home, key) {
  try {
    const note = JSON.parse(fs.readFileSync(awayFile(root, home), 'utf8'));
    const seen = JSON.parse(fs.readFileSync(seenFile(root, home), 'utf8'));
    if (!verify(note, { key, purpose: 'guard', name: 'guard:stores-away.json' }).ok || !verify(seen, { key, purpose: 'guard', name: 'guard:seen.json' }).ok) return null;
    const taken = Number.isSafeInteger(seen.away) && seen.away >= 0 ? seen.away : 0;
    return note.n === taken + 1 && Number.isSafeInteger(note.level) && note.level >= 0 && note.level < STORES_SIGNED ? note : null;
  } catch {
    return null;
  }
}
const emptySeen = (key, at) => `${JSON.stringify(sign({ seqs: {} }, { key, purpose: 'guard', name: 'guard:seen.json', by: 'hub', at }), null, 2)}\n`;
const emptyActed = (key, at) => `${JSON.stringify(sign({ ids: {} }, { key, purpose: 'guard', name: 'guard:acted.json', by: 'hub', at }), null, 2)}\n`;
function startActed(root, home, key, at) {
  try {
    writeOnce(actedFile(root, home), emptyActed(key, at));
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  try {
    writeOnce(seenFile(root, home), emptySeen(key, at));
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
}
// Whether the key's record says the stores' memory (seen.json) was started with it: then a missing seen.json was deleted.
// A key from before stores were signed has none; the hub starts it at its first look and says so here (markStores).
export function storesStarted(root, home) {
  const m = readMarker(markerFile(root, home));
  return !!m && m !== 'bad' && m.stores === true;
}
export function markStores(root, home) {
  const mf = markerFile(root, home);
  const m = readMarker(mf);
  if (!m || m === 'bad' || m.stores === true) return;
  const tmp = `${mf}.${randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ ...m, stores: true }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, mf);
}

export function readKey(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{64}$/.test(text) ? Buffer.from(text, 'hex') : 'bad';
  } catch (err) {
    return err.code === 'ENOENT' ? null : 'bad';
  }
}
export function readMarker(file) {
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8'));
    return m && typeof m === 'object' && /^[0-9a-f]{16}$/.test(m.keyHash || '') ? m : 'bad';
  } catch (err) {
    return err.code === 'ENOENT' ? null : 'bad';
  }
}
// A file of its own, written once (`wx`: never through a link someone put there first, never over another's key)
// Whole from its first moment: written beside it, then linked into place (a link fails when the name is taken, as `wx`
// does), so no reader sees it empty. Where the file system has no hard links: created and written, as before.
export function writeOnce(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.new`;
  fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
  } catch (err) {
    if (err.code === 'EEXIST') throw err;
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// The project's key: { key } or { problem } (words for the owner, with the fix). `create`: only the owner's processes
// pass it (the hub at its start, init, a command in the owner's or the orchestrator's session that writes a request);
// a key is made only while no marker says one was there.
export function projectSigningKey(root, { home, create = false, at = new Date().toISOString() } = {}) {
  const kf = keyFile(root, home);
  const mf = markerFile(root, home);
  let key = readKey(kf);
  const marker = readMarker(mf);
  const fix = 'In your own PowerShell window, in the project folder: nextlevel doctor --fix state.key';
  if (key === 'bad') return { problem: `nextlevel's signing key (${kf}) can't be read as a key. Requests aren't acted on until it is set right. ${fix}` };
  if (marker === 'bad') return { problem: `the record of nextlevel's signing key (${mf}) can't be read. Requests aren't acted on until it is set right. ${fix}` };
  if (!key) {
    if (marker) return { problem: `nextlevel's signing key (${kf}) is gone, though the project had one since ${String(marker.since || '').slice(0, 10)}. Requests aren't acted on: a new key isn't made by itself. ${fix}` };
    if (!create) return { missing: true };
    const made = randomBytes(KEY_BYTES);
    try {
      writeOnce(kf, `${made.toString('hex')}\n`);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      return projectSigningKey(root, { home, create: false, at }); // (another process made it first)
    }
    key = made;
  }
  if (!marker) {
    try {
      // (`stores`: seen.json is made with it, below; a key found without its marker had neither)
      writeOnce(mf, `${JSON.stringify({ since: at, keyHash: keyHash(key), stores: true }, null, 2)}\n`);
      startActed(root, home, key, at);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      return projectSigningKey(root, { home, create: false, at });
    }
  } else if (marker.keyHash !== keyHash(key)) {
    return { problem: `nextlevel's signing key (${kf}) isn't the one the project had since ${String(marker.since || '').slice(0, 10)}. Requests aren't acted on until you say which is right. ${fix}` };
  }
  return { key };
}

// The owner's fix (`nextlevel doctor --fix state.key`, in their own window): a new key and its marker. What was signed with
// the old one is no longer good; the caller lists what that sets aside.
export function newSigningKey(root, { home, at = new Date().toISOString() } = {}) {
  const key = randomBytes(KEY_BYTES);
  // (the record of the requests acted on starts again empty: nothing signed with the old key is good any more. A running
  // hub signs its own record again with the new key when it sees the marker change)
  // The key's record last: a running hub goes by it to see that the key changed, and then starts its memory of the
  // stores again. Written before the memory was replaced, the hub found the old one, which the new key doesn't verify,
  // and set aside what it had signed itself.
  for (const [file, text] of [
    [actedFile(root, home), emptyActed(key, at)],
    // (the stores' memory too: the hub then takes each store as it is, once, and signs it with the new key)
    [seenFile(root, home), emptySeen(key, at)],
    [keyFile(root, home), `${key.toString('hex')}\n`],
    [markerFile(root, home), `${JSON.stringify({ since: at, keyHash: keyHash(key), stores: true }, null, 2)}\n`],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    // (the hub's look at the PC's files, pc-look.json, was signed with the old key: taken away, so a hub that starts
    // afterwards makes a first look rather than say its own record was changed. Right before the key's record, so a
    // running hub, which still has the old key until then, has the least time to miss it; it takes it away itself
    // when it sees the new key. 2B-1b12)
    if (file === markerFile(root, home)) fs.rmSync(path.join(guardDir(root, home), 'pc-look.json'), { force: true });
    fs.renameSync(tmp, file);
  }
  return { key };
}

const purposeKey = (key, purpose) => {
  if (!PURPOSES.has(purpose)) throw new Error(`unknown signing purpose ${purpose}`);
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), `nextlevel ${purpose}`, 32));
};

// The object in one form whatever the order its keys were written in: keys sorted at every depth
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}
const withoutSig = (obj) => {
  const { sig, ...rest } = obj;
  return rest;
};
function mac(key, purpose, name, sig, body) {
  const h = createHmac('sha256', purposeKey(key, purpose));
  h.update(canonical({ v: sig.v, by: sig.by, at: sig.at, seq: sig.seq ?? null, name, body }));
  return h.digest('hex');
}

// `name`: the file's name with its root, `state:queue/<id>.json`. -> the object with its `sig`
export function sign(obj, { key, purpose = 'requests', name, by, at = new Date().toISOString(), seq } = {}) {
  if (!BY.has(by)) throw new Error(`unknown signer ${by}`);
  if (!name) throw new Error('a signed file needs its name');
  const body = withoutSig(obj);
  const sig = { v: SIG_V, by, at, ...(seq === undefined ? {} : { seq }) };
  return { ...body, sig: { ...sig, mac: mac(key, purpose, name, sig, body) } };
}

// -> { ok: true, by, at, seq } or { ok: false, why } (why in words: "no signature", "a signature that doesn't match")
export function verify(obj, { key, purpose = 'requests', name } = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, why: "it isn't a JSON object" };
  const s = obj.sig;
  if (s === undefined) return { ok: false, why: 'it has no signature' };
  if (!s || typeof s !== 'object' || s.v !== SIG_V || !BY.has(s.by) || typeof s.at !== 'string' || !Number.isFinite(Date.parse(s.at)) || typeof s.mac !== 'string' || !/^[0-9a-f]{64}$/.test(s.mac) || (s.seq !== undefined && !Number.isSafeInteger(s.seq))) {
    return { ok: false, why: "its signature isn't in nextlevel's form" };
  }
  const want = Buffer.from(mac(key, purpose, name, s, withoutSig(obj)), 'hex');
  const got = Buffer.from(s.mac, 'hex');
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, why: "its signature doesn't match (it wasn't written by nextlevel, or was changed after)" };
  return { ok: true, by: s.by, at: s.at, seq: s.seq };
}

// The name a request file is signed under: its path under .nextlevel/, with forward slashes
export const stateName = (rel) => `state:${String(rel).split(path.sep).join('/')}`;

// A store as it is now: what was read, and whether there is none. Asked once, together: a record written between a
// read that found none and a later look at the folder would be called "gone" though it is whole, and one read during
// another process's rename (Windows) "not JSON". Found nothing though the file is there: read once more.
export function readNow(file, read, exists = fs.existsSync) {
  let raw = read(file);
  let none = raw === null && !exists(file);
  if (raw === null && !none) {
    raw = read(file);
    none = raw === null && !exists(file);
  }
  return { raw, none };
}
