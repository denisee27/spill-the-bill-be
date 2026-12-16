// Business-day deadlines are computed on the WIB (UTC+7) calendar.
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

const wibDateKey = (date) => new Date(date.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
const wibWeekday = (date) => new Date(date.getTime() + WIB_OFFSET_MS).getUTCDay(); // 0 = Sunday

export const isBusinessDay = (date, holidays = []) => {
  const day = wibWeekday(date);
  return day !== 0 && day !== 6 && !holidays.includes(wibDateKey(date));
};

/**
 * Add n business days, keeping the time of day. Starting on a weekend/holiday
 * counts from the next business day, so an order paid on Saturday 10:00 with
 * n = 2 is due Tuesday 10:00.
 */
export const addBusinessDays = (from, n, holidays = []) => {
  let cursor = new Date(from.getTime());
  let added = 0;
  while (added < n) {
    cursor = new Date(cursor.getTime() + DAY);
    if (isBusinessDay(cursor, holidays)) added += 1;
  }
  return cursor;
};

export const addHours = (from, h) => new Date(from.getTime() + h * HOUR);
export const addDays = (from, d) => new Date(from.getTime() + d * DAY);
