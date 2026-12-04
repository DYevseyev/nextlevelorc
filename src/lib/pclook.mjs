// The hub's look at the PC's files (FR-017 part 2B, 2B-1b10, second part; docs/design/FR-017-part2B.md 3.2):
// versions.json and channels.json say which nextlevel each project runs, and lib/pcfiles.mjs signs them. The hub keeps,
// in the guard's folder and signed with the project's key (`pc-look.json`), what it last saw of them: its own project's
// channel and the version that gives, each file's state, number and content hash, and the PC key's hash with its
// record's numbers. At each tick it compares:
//   - both files good (signed, their numbers not below what the hub saw): what changed is the owner's, and the new
//     baseline;
//   - a file that fails and changes this project's channel or version: a Home card and dispatch held for this project,
//     whether or not the owner's note says an older nextlevel may write the files;
//   - a file that fails otherwise: a card without a hold when no note stands, a line in hub.log when one does;
//   - an older signed copy put back, a file gone, the key or its record gone or put back: as a file that fails.
// Nothing is put back by itself. The owner's Seen takes what is there as the new baseline.
// Pure but `pcLookNow`, which reads the files.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './home.mjs';
import { PC_FILES, pcFileState, pcKey } from './pcfiles.mjs';
import { keyHash } from './sign.mjs';
import { channelOf, readChannels, readVersions, versionFor } from './versions.mjs';

export const PC_LOOK = 'pc-look.json';
export const PC_LOOK_NAME = 'guard:pc-look.json';
const clean = (s, n = 120) =>
  String(s ?? '')
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, n);
const count = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : 0);
const hashOf = (file) => {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 32);
  } catch {
    return '';
  }
};
// A channel entry in words
export const channelWords = (e) => (e?.channel === 'pin' ? `pinned to ${clean(e.ref, 40)}` : e?.channel === 'candidate' ? `the candidate ${clean(e.ref, 60)}` : 'the release channel');

// What the files say now, for the project at `root`
export function pcLookNow(root, { at = new Date().toISOString() } = {}) {
  const k = pcKey();
  const files = {};
  for (const name of PC_FILES) {
    const s = pcFileState(name, k);
    files[name] = { state: s.state, seq: Number.isSafeInteger(s.seq) ? s.seq : null, why: clean(s.why, 300), hash: hashOf(path.join(homeDir(), name)) };
  }
  let channel = '';
  let version = '';
  try {
    const channels = readChannels();
    channel = channelWords(channelOf(root, channels));
    version = clean(versionFor(root, { versions: readVersions(), channels }) || '', 80);
  } catch {
    // (a file that can't be read at all: its state says so)
  }
  return { at, key: k.key ? keyHash(k.key) : '', away: count(k.marker?.away), repairs: count(k.marker?.repairs), files, channel, version };
}

const FAILS = ['failed', 'expected', 'key'];
// -> { own, bad: [{ name, kind, words }], expected }: what is wrong now that the base didn't already hold.
// `own`: this project's channel or version isn't the base's. `expected`: every bad file fails under the owner's note.
export function judgePcLook(base, now) {
  const bad = [];
  const sameKey = !!base && base.key === now.key && base.repairs === now.repairs;
  for (const name of PC_FILES) {
    const f = now.files[name];
    const b = base?.files?.[name] || null;
    let kind = '';
    let words = '';
    if (FAILS.includes(f.state)) {
      kind = f.state;
      words = f.state === 'key' ? `${name} can't be checked: ${f.why}` : `${name} wasn't written by nextlevel (${f.why})${f.state === 'expected' ? ', while an older nextlevel may write it' : ''}`;
    } else if (f.state === 'unkeyed' && base?.key) {
      kind = 'key';
      words = `${name} can't be checked: this PC's signing key and its record are gone`;
    } else if (f.state === 'none' && b && b.state !== 'none') {
      kind = 'gone';
      words = `${name} is gone`;
    } else if (f.state === 'good' && b?.state === 'good' && sameKey && Number.isSafeInteger(b.seq) && f.seq < b.seq) {
      kind = 'back';
      words = `${name} is an older copy put back (its number ${f.seq} is below ${b.seq}, the last this hub saw)`;
    }
    // (what the base already holds, the first look's or the owner's Seen, is said once)
    if (kind && !(b && b.state === f.state && b.hash === f.hash && kind !== 'back')) bad.push({ name, kind, words });
  }
  // The key's record put back as it was before a note was used (the note then stands again)
  if (base && now.key && base.key === now.key && (now.away < base.away || now.repairs < base.repairs)) {
    bad.push({ name: 'keys/pc.json', kind: 'back', words: "the record of this PC's signing key is an older copy put back" });
  }
  // A key that isn't the one the hub saw: the owner's repair made it, or the key and its record were deleted and the
  // next write made one and took the files as they are. Said either way; the owner's Seen takes it as the base.
  if (base?.key && now.key && base.key !== now.key) {
    bad.push({ name: 'keys/pc.key', kind: 'key', words: "this PC's signing key is a new one: the files were taken as they are and signed with it" });
  }
  const own = !!base && (base.channel !== now.channel || base.version !== now.version);
  return { own, bad, expected: bad.length > 0 && bad.every((x) => x.kind === 'expected') };
}
// This project's move, in words
export const ownWords = (base, now) => `this project went from ${base.channel || 'nothing'} (nextlevel ${base.version || 'none'}) to ${now.channel || 'nothing'} (nextlevel ${now.version || 'none'})`;

// The record's shape: { base, change: { at, hold, sticky?, words } | null }. `sticky`: only the owner's Seen takes it away
export function lookRecordShape(r) {
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(r) || !isObj(r.base) || !isObj(r.base.files)) return null;
  const files = {};
  for (const name of PC_FILES) {
    const f = isObj(r.base.files[name]) ? r.base.files[name] : {};
    files[name] = { state: clean(f.state, 20), seq: Number.isSafeInteger(f.seq) ? f.seq : null, why: clean(f.why, 300), hash: clean(f.hash, 64) };
  }
  const c = r.change;
  return {
    base: { at: clean(r.base.at, 40), key: clean(r.base.key, 64), away: count(r.base.away), repairs: count(r.base.repairs), files, channel: clean(r.base.channel), version: clean(r.base.version, 80) },
    change: isObj(c) && Array.isArray(c.words) ? { at: clean(c.at, 40), hold: c.hold === true, ...(c.sticky === true ? { sticky: true } : {}), words: c.words.map((w) => clean(w, 500)).slice(0, 12) } : null,
  };
}
