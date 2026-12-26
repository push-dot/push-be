/**
 * Resident and foreigner registration numbers are masked before anything is stored. The Python twin is
 * services/ai/src/app/domain/resident_number.py; both pass resident-number-vectors.json.
 */
const NUMBER = /https?:\/\/\S+|(?<!\d)(?<!\d[-.])(\d{2})(\d{2})(\d{2})([ \t\u00A0]?[-‐‑–][ \t\u00A0]?|[ \t\u00A0])?([1-8])\d{6}(?!-?\d)/g;
const OTHER_NUMBER = /주문|계좌|카드|송장|등기|법인|전화|바코드|상품|order|account|card|tracking|invoice|tel|phone|barcode|isbn/i;
const RESIDENT = /주민|외국인|resident|rrn/i;
/** How far before a number a word may stand that says what the number is. */
const CONTEXT = 12;

/** A day that exists, has come and is at most 100 years back. The seventh digit says the century: 1, 2, 5, 6 are 19yy and 3, 4, 7, 8 are 20yy. */
const isBirthday = (yy: string, mm: string, dd: string, seventh: string, now: Date): boolean => {
  const year = ("1256".includes(seventh) ? 1900 : 2000) + Number(yy);
  const day = new Date(Date.UTC(year, Number(mm) - 1, Number(dd)));
  return day.getUTCMonth() === Number(mm) - 1 && day.getUTCDate() === Number(dd) && day.getTime() <= now.getTime() && year >= now.getUTCFullYear() - 100;
};

const COMPANY_KINDS = new Set(["11", "12", "13", "14", "15", "21", "22", "31"]);

/**
 * A company's registration number has the same form: court (4, from 1101 to 28xx), kind of company (2), serial (6),
 * check digit. Seoul's start with 110111, which also reads as a day.
 */
const isCompany = (digits: string): boolean => {
  const total = Array.from(digits.slice(0, 12), (digit, at) => Number(digit) * (1 + at % 2)).reduce((sum, value) => sum + value, 0);
  return digits >= "11" && digits < "29" && COMPANY_KINDS.has(digits.slice(4, 6)) && (total + Number(digits[12])) % 10 === 0;
};

/** 13 bare digits are also what a millisecond clock reads. */
const isTimestamp = (digits: string, now: Date): boolean => Math.abs(Number(digits) - now.getTime()) < 400 * 86_400_000;

/** `900101-1234567` becomes `900101-1******`. The check digit is not used: numbers given out since 2020 have none. */
export const maskResidentNumbers = (text: string, now: Date = new Date()): string =>
  text.replaceAll(NUMBER, (match: string, yy: string | undefined, mm: string, dd: string, gap: string | undefined, seventh: string, at: number) => {
    if (yy === undefined || !isBirthday(yy, mm, dd, seventh, now)) {return match;}
    const before = text.slice(Math.max(0, at - CONTEXT), at);
    if ((OTHER_NUMBER.test(before) || isCompany(match.replaceAll(/\D/g, ""))) && !RESIDENT.test(before)) {return match;}
    if (gap === undefined && (/[A-Za-z_]$/.test(before) || /^[A-Za-z_]/.test(text.slice(at + match.length)) || isTimestamp(match, now))) {return match;}
    return match.slice(0, -6) + "******";
  });

/** The same for every string inside a JSON text. The text itself comes back when it holds no such number or is no JSON. */
export const maskResidentNumbersInJson = (raw: string, kept: ReadonlySet<string> = new Set()): string => {
  // Looser than the rule, because in raw JSON a line break before the number reads as a letter.
  if (!/\d{6}\D{0,3}[1-8]\d{6}/.test(raw)) {return raw;}
  let found = false;
  try {
    const parsed: unknown = JSON.parse(raw, (key, value: unknown) => {
      if (typeof value !== "string" || kept.has(key)) {return value;}
      const masked = maskResidentNumbers(value);
      found ||= masked !== value;
      return masked;
    });
    return found ? JSON.stringify(parsed) : raw;
  } catch {
    return raw;
  }
};
