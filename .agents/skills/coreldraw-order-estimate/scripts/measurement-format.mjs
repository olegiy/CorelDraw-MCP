const digits = { minimumSignificantDigits: 4, maximumSignificantDigits: 4, useGrouping: false };
const fixed = new Intl.NumberFormat('ru-RU', digits);
const scientific = new Intl.NumberFormat('ru-RU', { ...digits, notation:'scientific' });

export function measurement(value) {
  if (value == null) return '—';
  if (value === 0) return '0';
  const magnitude = Math.abs(Number(value.toPrecision(4)));
  return (magnitude < 0.00001 || magnitude >= 10000 ? scientific : fixed).format(value);
}
