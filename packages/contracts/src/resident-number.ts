/**
 * Resident and foreigner registration numbers are masked before anything is stored. The Python twin is
 * services/ai/src/app/domain/resident_number.py; both pass resident-number-vectors.json.
 */
const NUMBER = /https?:\/\/\S+|(?<!\d)(?<!\d[-.])(\d{2})(\d{2})(\d{2})([ \t\u00A0]?[-‐‑–][ \t\u00A0]?|[ \t\u00A0])?([1-8])\d{6}(?!-?\d)/g;
const OTHER_NUMBER = /주문|계좌|카드|송장|등기|전화|order|account|card|tracking|invoice|tel|phone/i;
const RESIDENT = /주민|외국인|resident|rrn/i;
/** How far before a number a word may stand that says what the number is. */
const CONTEXT = 12;

/** A day that exists and has come. The seventh digit says the century: 1, 2, 5, 6 are 19yy and 3, 4, 7, 8 are 20yy. */
const isBirthday = (yy: string, mm: string, dd: string, seventh: string, now: Date): boolean => {
  const year = ("1256".includes(seventh) ? 1900 : 2000) + Number(yy);
  const day = new Date(Date.UTC(year, Number(mm) - 1, Number(dd)));
  return day.getUTCMonth() === Number(mm) - 1 && day.getUTCDate() === Number(dd) && day.getTime() <= now.getTime();
};

/** 13 bare digits are also what a millisecond clock reads. */
const isTimestamp = (digits: string, now: Date): boolean => Math.abs(Number(digits) - now.getTime()) < 400 * 86_400_000;

/** `900101-1234567` becomes `900101-1******`. The check digit is not used: numbers given out since 2020 have none. */
export const maskResidentNumbers = (text: string, now: Date = new Date()): string =>
  text.replaceAll(NUMBER, (match: string, yy: string | undefined, mm: string, dd: string, gap: string | undefined, seventh: string, at: number) => {
    if (yy === undefined || !isBirthday(yy, mm, dd, seventh, now)) {return match;}
    const before = text.slice(Math.max(0, at - CONTEXT), at);
    if (OTHER_NUMBER.test(before) && !RESIDENT.test(before)) {return match;}
    if (gap === undefined && (/[A-Za-z_]$/.test(before) || /^[A-Za-z_]/.test(text.slice(at + match.length)) || isTimestamp(match, now))) {return match;}
    return match.slice(0, -6) + "******";
  });

/** The same for every string inside a JSON text. The text itself comes back when it holds no such number or is no JSON. */
export const maskResidentNumbersInJson = (raw: string): string => {
  // Looser than the rule, because in raw JSON a line break before the number reads as a letter.
  if (!/\d{6}\D{0,3}[1-8]\d{6}/.test(raw)) {return raw;}
  let found = false;
  try {
    const parsed: unknown = JSON.parse(raw, (_key, value: unknown) => {
      if (typeof value !== "string") {return value;}
      const masked = maskResidentNumbers(value);
      found ||= masked !== value;
      return masked;
    });
    return found ? JSON.stringify(parsed) : raw;
  } catch {
    return raw;
  }
};
