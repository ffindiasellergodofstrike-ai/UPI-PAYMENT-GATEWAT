// India has a fixed UTC offset. Do calendar arithmetic on the IST date regardless of device time zone.
export function exportDates(period, now = Date.now()) {
  const today = new Date(now + 330 * 60_000);
  const start = new Date(today);
  if (period === '7d' || period === '10d') {
    start.setUTCDate(today.getUTCDate() - (period === '7d' ? 6 : 9));
  } else if (period === '1m' || period === '3m') {
    const month = today.getUTCMonth() - (period === '1m' ? 1 : 3);
    start.setUTCMonth(month + 1, 0);
    start.setUTCDate(Math.min(today.getUTCDate(), start.getUTCDate()) + 1);
  }
  return { from: start.toISOString().slice(0, 10), to: today.toISOString().slice(0, 10) };
}
