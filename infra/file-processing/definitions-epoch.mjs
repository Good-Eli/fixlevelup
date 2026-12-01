const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const VERSION_PATTERN = /^ClamAV[ \t]+1\.4\.7\/(\d+)\/([A-Z][a-z]{2})[ \t]+([A-Z][a-z]{2})[ \t]+(\d{1,2})[ \t]+(\d{2}):(\d{2}):(\d{2})[ \t]+(\d{4})$/u;

/**
 * Parse the pinned ClamAV version/definitions epoch.
 * FreshClam's ctime-style date uses a space-padded day ("Dec  1") for days 1–9.
 */
export function parseClamAvDefinitionsEpoch(output) {
  if (typeof output !== 'string') {
    throw new TypeError('ClamAV version output must be a string');
  }

  const match = VERSION_PATTERN.exec(output.trim());
  if (!match) {
    throw new Error('Pinned scanner returned an unknown definitions epoch');
  }

  const [, revisionText, weekday, month, dayText, hourText, minuteText, secondText, yearText] = match;
  const revision = Number(revisionText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const year = Number(yearText);
  const monthIndex = MONTHS.indexOf(month);

  if (!Number.isSafeInteger(revision) || revision <= 0 || monthIndex < 0
      || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59
      || year < 2000 || year > 9999) {
    throw new Error('ClamAV definitions epoch fields are invalid');
  }

  const builtAtMs = Date.UTC(year, monthIndex, day, hour, minute, second);
  const builtAtDate = new Date(builtAtMs);
  if (builtAtDate.getUTCFullYear() !== year || builtAtDate.getUTCMonth() !== monthIndex
      || builtAtDate.getUTCDate() !== day || builtAtDate.getUTCHours() !== hour
      || builtAtDate.getUTCMinutes() !== minute || builtAtDate.getUTCSeconds() !== second
      || WEEKDAYS[builtAtDate.getUTCDay()] !== weekday) {
    throw new Error('ClamAV definitions build timestamp is invalid');
  }

  return { revision, builtAt: builtAtDate.toISOString() };
}
