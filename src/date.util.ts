export function localDay(date = new Date()): string {
  const parts = new Intl.DateTimeFormat(
      'en-CA',
      {
        timeZone: process.env.APP_TIMEZONE ?? 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }
  ).formatToParts(date);

  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
export function minuteStamp(date = new Date()): string {
  const parts = new Intl.DateTimeFormat(
      'en-GB',
      {
        timeZone: process.env.APP_TIMEZONE ?? 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23'
      }
  ).formatToParts(date);

  return `${parts.find((p) => p.type === 'hour')?.value ?? '00'}${parts.find((p) => p.type === 'minute')?.value ?? '00'}`;
}