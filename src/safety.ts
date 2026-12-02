// Safety primitives: input validation, untrusted-content wrapping, secret redaction.
import { nip19 } from 'nostr-tools';

// ---------- identifiers ----------
const BECH32 = '[02-9ac-hj-np-z]';
export const NEVENT_RE = new RegExp(`^nevent1${BECH32}{20,}$`);
export const HEX64_RE = /^[0-9a-f]{64}$/;
export const NPUB_RE = new RegExp(`^npub1${BECH32}{58}$`);
export const NADDR_RE = new RegExp(`^naddr1${BECH32}{20,}$`);

export class InputError extends Error { code = 'invalid_input' as const; }

export function assertEventId(id: string): string {
  const s = id.trim();
  if (NEVENT_RE.test(s) || HEX64_RE.test(s)) return s;
  throw new InputError(`invalid event id: expected nevent1... or 64-char hex`);
}

/** Free text passed to ngit as an option VALUE. We always pass it as `--opt=value`
 * so a leading '-' can never be parsed as a flag; we still reject NUL. */
export function assertText(s: string, max = 64_000): string {
  if (s.includes('\0')) throw new InputError('text contains NUL');
  if (s.length > max) throw new InputError(`text longer than ${max} chars`);
  return s;
}

export function assertLabel(s: string): string {
  if (!/^[^\s,\0-][^\0,]{0,63}$/.test(s)) throw new InputError(`invalid label: ${JSON.stringify(s)}`);
  return s;
}

/** A git revision a user may name (base of a PR range). Must not look like an option. */
export function assertRev(s: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./~^@{}-]{0,200}$/.test(s) || s.includes('..'))
    throw new InputError(`invalid git revision: ${JSON.stringify(s)}`);
  return s;
}

export function hexId(id: string): string {
  if (HEX64_RE.test(id)) return id;
  const d = nip19.decode(id);
  if (d.type === 'nevent') return d.data.id;
  if (d.type === 'note') return d.data;
  throw new InputError('not an event id');
}

export function npubOf(hexOrNpub: string): string {
  return HEX64_RE.test(hexOrNpub) ? nip19.npubEncode(hexOrNpub) : hexOrNpub;
}

// ---------- secret redaction ----------
// Anything that could authenticate as the user. Applied to EVERY byte we emit.
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:nsec|nbunksec|ncryptsec)1[02-9ac-hj-np-z]{6,}/gi, '[REDACTED]'],
  [/(?:bunker|nostrconnect):(?:\/\/|\\\/\\\/)[^\s"'<>`]+/gi, '[REDACTED]'],
  [/(secret|nsec|privkey|private_?key|client_?key)(["']?\s*[:=]\s*["']?)[0-9a-f]{32,}/gi, '$1$2[REDACTED]'],
];
export function redact(s: string): string {
  let out = s;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}
export function containsSecret(s: string): boolean {
  return SECRET_PATTERNS.some(([re]) => new RegExp(re.source, 'i').test(s));
}

// ---------- untrusted content ----------
export type Role = 'maintainer' | 'trusted' | 'other';
const OPEN = '<untrusted';
const CLOSE = '</untrusted>';
/** Any '<' (or a look-alike) followed, after spaces/invisibles/'/', by "untrusted". */
export const FENCE_LIKE = /[<\uff1c\u2039\u3008\ufe64]([\s\u200b-\u200d\u2060\ufeff/]*)(?=untrusted)/gi;
/** Neutralise anything that could open or close our fence inside attacker text. */
export function neutralise(s: string): string {
  return s.replace(FENCE_LIKE, '&lt;$1');
}
export function wrap(text: string, author: string, role: Role): string {
  return `${OPEN} author="${npubOf(author)}" role="${role}">${neutralise(text)}${CLOSE}`;
}

export interface Trust { trusted: Set<string>; maintainers: Set<string>; lockdown: boolean; }
export function roleOf(author: string, t: Trust): Role {
  const a = npubOf(author);
  return t.maintainers.has(a) ? 'maintainer' : t.trusted.has(a) ? 'trusted' : 'other';
}
/** Wrap (or, in lockdown, hide) a piece of text written by `author`. */
export function untrusted(text: string | null | undefined, author: string, t: Trust): string | null {
  if (text == null) return null;
  const role = roleOf(author, t);
  if (t.lockdown && role === 'other') return '[hidden by lockdown: author is not a maintainer or allow-listed]';
  return wrap(text, author, role);
}
