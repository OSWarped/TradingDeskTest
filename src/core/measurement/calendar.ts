/**
 * NYSE full-day closures (M07R-05). A weekday without a SPY bar is accepted as
 * a closed market only when it is one of these; any other missing weekday means
 * the provider's data is late, and recording refuses so it can be retried.
 *
 * The rules are the exchange's published ones: New Year's Day (not moved back
 * when it falls on a Saturday), Martin Luther King Jr. Day, Washington's
 * Birthday, Good Friday, Memorial Day, Juneteenth (from 2022), Independence
 * Day, Labor Day, Thanksgiving and Christmas, with a Saturday holiday observed
 * on the Friday before and a Sunday holiday on the Monday after. Unscheduled
 * closures are listed by date.
 */

/** Unscheduled full-day closures since the IEX history begins. */
export const specialClosures: readonly string[] = Object.freeze([
  '2018-12-05', // National Day of Mourning, President George H. W. Bush
  '2025-01-09', // National Day of Mourning, President Jimmy Carter
]);

const iso = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);

const weekday = (year: number, month: number, day: number) =>
  new Date(Date.UTC(year, month - 1, day)).getUTCDay();

/** The `n`th given weekday of a month (n = 1…4), or the last one when n = -1. */
function nthWeekday(year: number, month: number, day: number, n: number): string {
  if (n === -1) {
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const offset = (weekday(year, month, last) - day + 7) % 7;
    return iso(year, month, last - offset);
  }
  const offset = (day - weekday(year, month, 1) + 7) % 7;
  return iso(year, month, 1 + offset + (n - 1) * 7);
}

/** Saturday holidays move to Friday and Sunday holidays to Monday. */
function observed(year: number, month: number, day: number): string {
  const day0 = weekday(year, month, day);
  return iso(year, month, day0 === 6 ? day - 1 : day0 === 0 ? day + 1 : day);
}

/** Easter Sunday (Gregorian calendar, anonymous algorithm). */
function easter(year: number): { month: number; day: number } {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

/** Every scheduled NYSE full-day holiday in `year`, as YYYY-MM-DD. */
export function nyseHolidays(year: number): readonly string[] {
  const holidays: string[] = [];
  // New Year's Day on a Saturday is not observed on the Friday before.
  if (weekday(year, 1, 1) !== 6) holidays.push(observed(year, 1, 1));
  holidays.push(nthWeekday(year, 1, 1, 3), nthWeekday(year, 2, 1, 3));
  const sunday = easter(year);
  holidays.push(iso(year, sunday.month, sunday.day - 2));
  holidays.push(nthWeekday(year, 5, 1, -1));
  if (year >= 2022) holidays.push(observed(year, 6, 19));
  holidays.push(observed(year, 7, 4), nthWeekday(year, 9, 1, 1), nthWeekday(year, 11, 4, 4));
  holidays.push(observed(year, 12, 25));
  return Object.freeze(holidays.sort());
}

/** Whether the exchange was closed all day on a weekday `date` (YYYY-MM-DD). */
export function isMarketHoliday(date: string): boolean {
  const year = Number(date.slice(0, 4));
  return specialClosures.includes(date) || nyseHolidays(year).includes(date);
}
