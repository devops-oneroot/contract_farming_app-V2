/**
 * Input rules shared by every form in the app.
 *
 * Two kinds of helper live here:
 *  - `asX(v)` — a keystroke filter for `onChangeText`. It only strips what can
 *    never be valid (letters in a number, digits in a name) and caps length, so
 *    the field can never hold junk.
 *  - `xError(v)` — the check run on submit (or live, under the field). It
 *    returns the message to show, or `null` when the value is fine.
 */
import { digitsOf, MOBILE_DIGITS } from './mobile';

export { asMobile, digitsOf, MOBILE_DIGITS } from './mobile';

// ─── Lengths ────────────────────────────────────────────────────────────────

export const LIMITS = {
  name: 50,
  /** Fewest letters a person's name may have (spaces and . ' - not counted). */
  nameMin: 3,
  /** Company, designation, role, variety, crop and place names. */
  shortText: 60,
  /** One-line reasons and short notes. */
  reason: 300,
  /** Free-form notes. */
  note: 1000,
  /** Mobile login password: Oneroot@ + a 10-digit number. */
  passwordMax: 18,
  /** Matches the server's minimum. */
  passwordMin: 6,
} as const;

// ─── Mobile ─────────────────────────────────────────────────────────────────

/** An Indian mobile: exactly ten digits, starting with 6, 7, 8 or 9. */
export const MOBILE_RE = /^[6-9]\d{9}$/;

const RUN_UP = '01234567890123456789';
const RUN_DOWN = '98765432109876543210';

/**
 * What makes digits a made-up number rather than a real mobile, or null.
 * The server applies the same rules (backend src/utils/mobile.js).
 *  - more than three 0s in a row (6000000000, 9800001234) - flagged while typing
 *  - the same digit ten times (9999999999)
 *  - a plain run up or down (6789012345, 9876543210)
 */
function fakeMobile(d: string): string | null {
  if (/0{4,}/.test(d)) return 'cannot have more than three 0s in a row';
  if (d.length !== MOBILE_DIGITS) return null;
  if (/^(\d)\1{9}$/.test(d)) return 'cannot be the same digit ten times';
  if (RUN_UP.includes(d) || RUN_DOWN.includes(d)) return 'cannot be a run of digits like 9876543210';
  return null;
}

export const isValidMobile = (v: string) => MOBILE_RE.test(digitsOf(v)) && !fakeMobile(digitsOf(v));

/**
 * Why a mobile number is not acceptable, or null when it is.
 * Optional fields pass `required: false`: empty is then fine, but anything
 * typed must still be a full, valid number.
 */
export function mobileError(v: string, opts: { required?: boolean; label?: string } = {}): string | null {
  const { required = true, label = 'mobile number' } = opts;
  const d = digitsOf(v);
  if (!d) return required ? `Enter the ${label}.` : null;
  if (!/^[6-9]/.test(d)) return `The ${label} must start with 6, 7, 8 or 9.`;
  if (d.length !== MOBILE_DIGITS) return `The ${label} must be exactly ${MOBILE_DIGITS} digits (${d.length} entered).`;
  const fake = fakeMobile(d);
  if (fake) return `The ${label} ${fake}.`;
  return null;
}

/**
 * The message to show under a mobile field WHILE typing. A wrong first digit
 * is flagged at once; "too short" waits until the field is left (`blurred`),
 * so a half-typed number is not shouted at.
 */
export function mobileHint(v: string, blurred = false): string | null {
  const d = digitsOf(v);
  if (!d) return null;
  if (!/^[6-9]/.test(d)) return 'Must start with 6, 7, 8 or 9.';
  const fake = fakeMobile(d);
  if (fake) return `${fake[0].toUpperCase()}${fake.slice(1)}.`;
  if (blurred && d.length < MOBILE_DIGITS) return `Must be ${MOBILE_DIGITS} digits (${d.length} entered).`;
  return null;
}

// ─── Names & text ───────────────────────────────────────────────────────────

/** Digits and symbols that never belong in a person's name. */
const NOT_IN_NAME = /[0-9!@#$%^&*()_+=[\]{};:"\\|<>/?~`₹,]/g;
/** Symbols that never belong in a place / company / crop name. Digits are fine ("Phase 2"). */
const NOT_IN_TEXT = /[!@#$%^*_+=[\]{};:"\\|<>?~`₹]/g;

/** Keystroke filter for a person's name: letters (any script), spaces, . ' - only. */
export const asName = (v: string, max: number = LIMITS.name) =>
  (v ?? '').replace(NOT_IN_NAME, '').replace(/\s{2,}/g, ' ').replace(/^\s+/, '').slice(0, max);

/** Keystroke filter for a short label (place, company, crop, designation). */
export const asShortText = (v: string, max: number = LIMITS.shortText) =>
  (v ?? '').replace(NOT_IN_TEXT, '').replace(/\s{2,}/g, ' ').replace(/^\s+/, '').slice(0, max);

/** Keystroke filter for free text: no leading whitespace, capped length. */
export const asNote = (v: string, max: number = LIMITS.note) => (v ?? '').replace(/^\s+/, '').slice(0, max);

/** Why a name is not acceptable, or null. */
export function nameError(v: string, opts: { required?: boolean; label?: string } = {}): string | null {
  const { required = true, label = 'name' } = opts;
  const t = (v ?? '').trim();
  if (!t) return required ? `Enter the ${label}.` : null;
  if (t.replace(/[\s.'-]/g, '').length < LIMITS.nameMin) {
    return `The ${label} must have at least ${LIMITS.nameMin} letters.`;
  }
  return null;
}

/** Why a short text field is not acceptable, or null. */
export function textError(v: string, opts: { required?: boolean; label?: string; min?: number } = {}): string | null {
  const { required = true, label = 'this field', min = 2 } = opts;
  const t = (v ?? '').trim();
  if (!t) return required ? `Enter ${label}.` : null;
  if (t.length < min) return `${capitalise(label)} must be at least ${min} characters.`;
  return null;
}

// ─── Numbers ────────────────────────────────────────────────────────────────

/**
 * Keystroke filter for a decimal: digits and one dot, at most `int` digits
 * before it and `dp` after it.
 */
export function asDecimal(v: string, opts: { int?: number; dp?: number } = {}): string {
  const { int = 6, dp = 2 } = opts;
  const clean = (v ?? '').replace(/[^\d.]/g, '');
  const dot = clean.indexOf('.');
  if (dot === -1) return clean.slice(0, int);
  const whole = clean.slice(0, dot).slice(0, int);
  const frac = clean.slice(dot + 1).replace(/\./g, '').slice(0, dp);
  return dp > 0 ? `${whole}.${frac}` : whole;
}

/** Keystroke filter for a whole number of at most `max` digits. */
export const asInteger = (v: string, max = 6) => (v ?? '').replace(/\D/g, '').slice(0, max);

/** Why a number is not acceptable, or null. */
export function numberError(
  v: string,
  opts: { required?: boolean; label?: string; min?: number; max?: number; allowZero?: boolean } = {}
): string | null {
  const { required = true, label = 'value', min, max, allowZero = false } = opts;
  const t = (v ?? '').trim();
  if (!t) return required ? `Enter the ${label}.` : null;
  const n = Number(t);
  if (!Number.isFinite(n)) return `Enter a valid ${label}.`;
  if (!allowZero && n <= 0) return `The ${label} must be more than 0.`;
  if (n < 0) return `The ${label} cannot be negative.`;
  if (min != null && n < min) return `The ${label} must be at least ${min}.`;
  if (max != null && n > max) return `The ${label} cannot be more than ${max}.`;
  return null;
}

// ─── Password ───────────────────────────────────────────────────────────────

/** Every default password starts with this. */
export const DEFAULT_PASSWORD_PREFIX = 'Oneroot@';

export function passwordError(v: string): string | null {
  if (!v) return 'Please enter your password.';
  if (v === DEFAULT_PASSWORD_PREFIX) return 'Add your 10-digit phone number after Oneroot@.';
  if (v.length < LIMITS.passwordMin) return `Password must be at least ${LIMITS.passwordMin} characters.`;
  return null;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** The first error in a list of checks, or null when every check passed. */
export const firstError = (...errors: (string | null | undefined | false)[]) =>
  (errors.find(Boolean) as string | undefined) ?? null;

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
