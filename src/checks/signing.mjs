// state.key: the key nextlevel signs its requests with (FR-017 part 2B, 2B-1b; docs/design/FR-017-part2B.md 3.2), kept
// outside the project in ~/.nextlevel/keys. Once the project has had one, a missing or changed key is never made again by
// itself: the hub acts on no request until the owner's fix here, in their own window, makes a new one.
import { fail, inProject, pass, step } from './lib.mjs';

export const signingCheck = {
  id: 'state.key',
  title: 'Signing key',
  severity: 'error',
  learnMore: 'docs/CHECKS.md#statekey',
  skipIf: (ctx) => (ctx.root ? null : 'no project'),
  run(ctx) {
    const k = ctx.signing.look();
    if (k.key) return pass('requests are signed with the project\'s key (kept outside the project)', { quiet: true });
    if (k.missing) return pass('made when the hub first starts', { quiet: true });
    return fail(k.problem, {
      next: 'make a new key in your own window; what was signed with the old one waits to be asked again',
      steps: [inProject(ctx, 'nextlevel doctor --fix state.key')],
    });
  },
  fixPrompt: () => 'Make a new signing key? Requests already queued were signed with the old one: nextlevel lists them and sets them aside, and you ask again for what you want.',
  // (the owner's own window only: an agent that could run this would get a key its own files then match)
  canFix: (r, ctx) => !ctx.agentSession,
  fix(ctx, ui) {
    if (ctx.agentSession) throw new Error(`a new signing key is the owner's, so it isn't made in an agent's session (this is ${ctx.agentSession})`);
    const pending = ctx.signing.pending();
    ctx.signing.renew();
    ui?.say?.(pending.length ? `A new key. These were signed with the old one, and the hub sets them aside: ${pending.join(', ')}. Ask again for what you want.` : 'A new key. Nothing was waiting.');
  },
  fixInWindow: true, // the owner's own window, as the problem says (never the dashboard's button)
};

// pc.key: the PC's key, which signs versions.json and channels.json (which nextlevel each project runs: 2B-1b10,
// lib/pcfiles.mjs). A file that nextlevel didn't sign, with no note that an older nextlevel writes here, is one somebody
// wrote by hand: nothing builds on it until the owner looks and takes it as it is, here or with the installer.
export const pcKeyCheck = {
  id: 'pc.key',
  title: "The PC's signing key",
  severity: 'error',
  learnMore: 'docs/CHECKS.md#pckey',
  run(ctx) {
    const s = ctx.pc.look();
    if (s.key.missing) return pass('made at the next update or channel change', { quiet: true });
    const failed = s.files.filter((f) => f.state === 'failed');
    if (s.key.problem || failed.length) {
      return fail(s.key.problem || `${failed.map((f) => f.name).join(' and ')} (which nextlevel each project runs) ${failed.length === 1 ? "wasn't" : "weren't"} written by nextlevel: ${failed[0].why}`, {
        next: 'look at what the files say, then take them as they are in your own window',
        steps: [step('terminal', 'nextlevel doctor --fix pc.key')],
      });
    }
    const expected = s.files.find((f) => f.state === 'expected');
    if (expected) return pass(`an older nextlevel (${expected.to}) writes the files that say what each project runs, unsigned: your update or channel change said so`);
    return pass("the files that say which nextlevel each project runs are signed with the PC's key", { quiet: true });
  },
  fixPrompt: (r, ctx) => `Take the files as they are and sign them? They say now: ${ctx.pc.say().join('; ')}.`,
  // (the owner's own window only: an agent that could run this would get its own line signed)
  canFix: (r, ctx) => !ctx.agentSession,
  fix(ctx, ui) {
    if (ctx.agentSession) throw new Error(`signing the PC's files is the owner's, so it isn't done in an agent's session (this is ${ctx.agentSession})`);
    for (const l of ctx.pc.say()) ui?.say?.(l);
    const r = ctx.pc.repair();
    ui?.say?.(`${r.signed.length ? `Signed as they are: ${r.signed.join(', ')}` : 'Nothing needed signing'}${r.key === 'new' ? ", with a new key for this PC" : ''}. If a line above isn't what you chose, change it with nextlevel channel in that project's folder.`);
  },
  fixInWindow: true,
};
