// The requests for a tester's run and for a scan (FR-017 part 2B, 2B-1b12): written signed and read through a check.
// The signing and the check are the hub's code (`hub.mjs`: signAsk, askCheck), handed in here so that the tester's
// and the security engineer's modules, which hub.mjs imports, keep one writer and one reader each.
import fs from 'node:fs';
import path from 'node:path';

let hooks = { write: null, check: null };
export const setAskHooks = (h) => {
  hooks = { ...hooks, ...h };
};
// Write a request. Throws when it can't be signed (no key to be had): nothing is asked then.
export function writeAsk(file, obj) {
  if (!hooks.write) throw new Error("this request can't be signed here (only nextlevel's commands and its dashboard write one)");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  hooks.write(file, obj);
}
// -> { ok: true, by, rid } (signed by nextlevel, not acted on before; `by`: who signed it) or { ok: false }: it waits
// (no key), or isn't one to act on (the hub has set it aside; another process only leaves it out). `kind`: 'tester-run'
// or 'scan'. `obj` is what the file reads as, null when it isn't JSON.
export const checkAsk = (file, obj, kind) => (hooks.check ? hooks.check(file, obj, kind) : { ok: false });
