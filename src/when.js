/** A moment in the local time zone, as a person plans around it: `Sun 8 Nov 07:00`. */
export const when = (secs) =>
  new Date(secs * 1000).toLocaleString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).replace(',', '');
