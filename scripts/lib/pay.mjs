/**
 * Reads the pay a company publishes for a role and writes it short:
 * "$120K – $160K", "£60K – £80K", "$30 – $45 / hr".
 *
 * A company that publishes no pay gets null. Nothing is invented.
 */

const SIGNS = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  CAD: 'CA$',
  AUD: 'A$',
  SGD: 'S$',
  INR: '₹',
  BRL: 'R$',
  PLN: 'zł ',
  CHF: 'CHF ',
};

const SIGNS_BY_CHAR = { $: 'USD', '€': 'EUR', '£': 'GBP', '₹': 'INR' };

const CODES = 'USD|EUR|GBP|CAD|AUD|SGD|INR|BRL|PLN|CHF';

const MONEY = `(?:[$€£₹]\\s?\\d[\\d,.]*\\s?[kKmM]?|zł\\s?\\d[\\d,.]*\\s?[kKmM]?|\\d[\\d,.]*\\s?[kKmM]?\\s?(?:${CODES}))`;

const RANGE = new RegExp(`(${MONEY})\\s*(?:-|–|—|to|and)\\s*(${MONEY})`, 'gi');
const SINGLE = new RegExp(MONEY, 'gi');
const CODE_RANGE = /(\d[\d,.]*)\s*(?:-|–|—|to)\s*(\d[\d,.]*)/gi;
const CODE = new RegExp(`\\b(${CODES})\\b`, 'i');

const PAY_WORDS = [
  'salary range',
  'compensation range',
  'pay range',
  'base salary',
  'base pay',
  'salary',
  'compensation',
  'pay',
];

/** HTML becomes plain text, so a pay range can be read from a job page. */
export function plain(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#\d+;/g, ' ')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toNumber(token) {
  const text = String(token);
  const digits = text.replace(/[^\d.,]/g, '');
  if (!digits) return 0;
  const value = /^\d{1,3}(?:[.,]\d{3})+$/.test(digits)
    ? Number(digits.replace(/[.,]/g, ''))
    : Number(digits.replace(/,/g, ''));
  if (!Number.isFinite(value)) return 0;
  if (/\d\s*k(?!\w)/i.test(text)) return value * 1_000;
  if (/\d\s*m(?!\w)/i.test(text)) return value * 1_000_000;
  return value;
}

function currencyOf(token, fallback) {
  const char = String(token).match(/[$€£₹]/)?.[0];
  if (char) return SIGNS_BY_CHAR[char];
  if (/zł/i.test(String(token))) return 'PLN';
  const code = String(token).match(CODE)?.[1];
  if (code) return code.toUpperCase();
  return fallback ?? 'USD';
}

function periodOf(text) {
  const body = String(text).toLowerCase();
  if (/\/\s*(hr|hour)|\bper hour\b|\bhourly\b/.test(body)) return 'HOUR';
  if (/\/\s*(mo|month)|\bper month\b|\bmonthly\b/.test(body)) return 'MONTH';
  if (/\bper day\b|\bdaily\b/.test(body)) return 'DAY';
  return 'YEAR';
}

/** Keeps only amounts that look like real pay, so a stray number is dropped. */
function sane({ min, max, period }) {
  const bounds = {
    YEAR: [5_000, 2_000_000],
    MONTH: [300, 120_000],
    HOUR: [2, 1_000],
    DAY: [20, 10_000],
  }[period] ?? [0, 0];
  const low = min || max;
  const high = max || min;
  if (!low || !high) return false;
  if (high < low) return false;
  return low >= bounds[0] && high <= bounds[1];
}

export function formatPay({ min, max, currency = 'USD', period = 'YEAR' }) {
  const sign = SIGNS[currency] ?? `${currency} `;
  const value = min || max;
  if (!value) return null;
  const amount = (n) => (n >= 1000 && period === 'YEAR' ? `${Math.round(n / 1000)}K` : String(Math.round(n)));
  const suffix = period === 'HOUR' ? ' / hr' : period === 'MONTH' ? ' / mo' : period === 'DAY' ? ' / day' : '';
  if (!max || max === value) return `${sign}${amount(value)}${suffix}`;
  if (period === 'YEAR') return `${sign}${amount(min)} – ${sign}${amount(max)}`;
  return `${sign}${amount(min)} – ${sign}${amount(max)}${suffix}`;
}

function build(min, max, currency, period) {
  const pay = { min, max: max || min, currency, period };
  return sane(pay) ? formatPay(pay) : null;
}

/** Every pay range in the text, with the character where it starts. */
function findRanges(body) {
  const found = [];
  for (const match of body.matchAll(RANGE)) {
    const pay = build(
      toNumber(match[1]),
      toNumber(match[2]),
      currencyOf(match[1], currencyOf(match[2])),
      periodOf(body.slice(match.index, match.index + 320)),
    );
    if (pay) found.push({ at: match.index ?? 0, pay, kind: 'range' });
  }
  for (const match of body.matchAll(CODE_RANGE)) {
    const after = body.slice(match.index ?? 0, (match.index ?? 0) + 320);
    const code = after.match(CODE);
    if (!code) continue;
    const pay = build(
      toNumber(match[1]),
      toNumber(match[2]),
      code[1].toUpperCase(),
      periodOf(after),
    );
    if (pay) found.push({ at: match.index ?? 0, pay, kind: 'range' });
  }
  for (const match of body.matchAll(SINGLE)) {
    const at = match.index ?? 0;
    const pay = build(toNumber(match[0]), 0, currencyOf(match[0]), periodOf(body.slice(at, at + 320)));
    if (pay) found.push({ at, pay, kind: 'single' });
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Reads a pay range from a piece of text, or returns null. */
export function payFromText(text, fallbackCurrency) {
  const body = plain(text);
  if (!body) return null;

  const ranges = findRanges(body);
  if (ranges.length === 0) return null;

  const lower = body.toLowerCase();
  const words = [];
  for (const word of PAY_WORDS) {
    let at = lower.indexOf(word);
    let tries = 0;
    while (at !== -1 && tries < 40) {
      words.push(at);
      tries += 1;
      at = lower.indexOf(word, at + word.length);
    }
  }

  if (words.length === 0) {
    // A short line such as "$150K – $200K • Offers Equity" needs no keyword.
    const first = ranges.find((item) => item.kind === 'range') ?? ranges[0];
    return body.length < 300 ? first.pay : null;
  }

  // The pay closest to a pay word wins, so a disclaimer does not win. A range
  // beats a single amount such as a bonus.
  const closest = (kind, limit) => {
    let best = null;
    let bestGap = limit;
    for (const item of ranges) {
      if (item.kind !== kind) continue;
      for (const word of words) {
        const gap = Math.abs(item.at - word);
        if (gap < bestGap) {
          bestGap = gap;
          best = item.pay;
        }
      }
    }
    return best;
  };
  return closest('range', 700) ?? closest('single', 250);
}

function intervalPeriod(interval) {
  const value = String(interval ?? '').toLowerCase();
  if (value.includes('hour')) return 'HOUR';
  if (value.includes('month')) return 'MONTH';
  if (value.includes('day')) return 'DAY';
  return 'YEAR';
}

/** Lever's salaryRange: { min, max, currency, interval }. */
export function payFromRange(range) {
  if (!range) return null;
  const min = Number(range.min ?? range.minValue ?? 0);
  const max = Number(range.max ?? range.maxValue ?? 0);
  if (!min && !max) return null;
  return build(
    min,
    max,
    String(range.currency ?? range.currencyCode ?? 'USD').toUpperCase(),
    intervalPeriod(range.interval ?? range.period),
  );
}

/** Ashby's compensation object, when the company publishes pay. */
export function payFromAshby(compensation) {
  if (!compensation) return null;
  const tiers = Array.isArray(compensation.compensationTiers) ? compensation.compensationTiers : [];
  for (const tier of tiers) {
    const component = (tier.components ?? []).find(
      (part) => /salary/i.test(String(part.compensationType ?? '')) && (part.minValue || part.maxValue),
    );
    if (!component) continue;
    const pay = build(
      Number(component.minValue ?? 0),
      Number(component.maxValue ?? 0),
      String(component.currencyCode ?? 'USD').toUpperCase(),
      intervalPeriod(component.interval),
    );
    if (pay) return pay;
  }
  const summary = plain(
    compensation.scrapeableCompensationSalarySummary ?? compensation.compensationTierSummary ?? '',
  );
  return summary ? payFromText(summary) : null;
}

/** SmartRecruiters' compensation object: { min, max, currency, period }. */
export function payFromSmartRecruiters(compensation) {
  if (!compensation) return null;
  const min = Number(compensation.min ?? 0);
  const max = Number(compensation.max ?? 0);
  if (!min && !max) return null;
  return build(
    min,
    max,
    String(compensation.currency ?? 'USD').toUpperCase(),
    intervalPeriod(compensation.period),
  );
}
