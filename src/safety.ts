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
  // a URI may sit inside JSON with escaped quotes (nostrconnect metadata={\"name\":…}): consume `\x` pairs too
  [/(?:bunker|nostrconnect):(?:\/\/|\\\/\\\/)(?:[^\s"'<>`\\]|\\.)+/gi, '[REDACTED]'],
  [/([?&]secret=)[^&\s"'<>`\\]+/gi, '$1[REDACTED]'],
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
  const a = /^(npub1[02-9ac-hj-np-z]{58}|[0-9a-f]{64})$/.test(author) ? npubOf(author) : 'unknown';
  return `${OPEN} author="${a}" role="${role}">${neutralise(text)}${CLOSE}`;
}

export interface Trust { trusted: Set<string>; maintainers: Set<string>; lockdown: boolean; }
export function roleOf(author: string, t: Trust): Role {
  const a = npubOf(author);
  return t.maintainers.has(a) ? 'maintainer' : t.trusted.has(a) ? 'trusted' : 'other';
}
/** Wrap (or, in lockdown, hide) a piece of text written by `author`. */
export function untrusted(text: string, author: string, t: Trust): string {
  const role = roleOf(author, t);
  if (t.lockdown && role === 'other') return '[hidden by lockdown: author is not a maintainer or allow-listed]';
  return wrap(text, author, role);
}

/** Strings that carry no free text an attacker could use: ids, hashes, enum words. */
const INERT = /^(?:(?:npub1|nevent1|naddr1|note1)[02-9ac-hj-np-z]{6,}|[0-9a-f]{7,64}|[a-z_]{1,20}|-?\d+(?:\.\d+)?|\d{4}-\d\d-\d\dT[\d:.]+Z?)$/;
/** Deep-wrap every string in an ngit/relay JSON value (allow-list by FORMAT, not by key,
 * so fields ngit adds in future are fenced too). Nested objects with an `author` use it. */
export function shape(v: unknown, author: string, t: Trust): unknown {
  if (typeof v === 'string') return INERT.test(v) ? v : untrusted(v, author, t);
  if (Array.isArray(v)) return v.map((x) => shape(x, author, t));
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const a = typeof o.author === 'string' ? o.author : typeof o.pubkey === 'string' ? o.pubkey : author;
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, shape(x, a, t)]));
  }
  return v;
}
