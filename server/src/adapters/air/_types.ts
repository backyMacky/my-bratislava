export const MAX_TYPE_CACHE = 512;

const TYPES: Record<string, string> = {
  BCS1: 'Airbus A220-100', BCS3: 'Airbus A220-300',
  A19N: 'Airbus A319neo', A20N: 'Airbus A320neo', A21N: 'Airbus A321neo',
  A306: 'Airbus A300-600', A310: 'Airbus A310', A318: 'Airbus A318',
  A319: 'Airbus A319', A320: 'Airbus A320', A321: 'Airbus A321',
  A332: 'Airbus A330-200', A333: 'Airbus A330-300', A338: 'Airbus A330-800', A339: 'Airbus A330-900',
  A343: 'Airbus A340-300', A346: 'Airbus A340-600',
  A359: 'Airbus A350-900', A35K: 'Airbus A350-1000', A388: 'Airbus A380-800',
  B37M: 'Boeing 737 MAX 7', B38M: 'Boeing 737 MAX 8', B39M: 'Boeing 737 MAX 9', B3XM: 'Boeing 737 MAX 10',
  B733: 'Boeing 737-300', B734: 'Boeing 737-400', B735: 'Boeing 737-500', B736: 'Boeing 737-600',
  B737: 'Boeing 737-700', B738: 'Boeing 737-800', B739: 'Boeing 737-900',
  B744: 'Boeing 747-400', B748: 'Boeing 747-8',
  B752: 'Boeing 757-200', B753: 'Boeing 757-300',
  B762: 'Boeing 767-200', B763: 'Boeing 767-300', B764: 'Boeing 767-400',
  B772: 'Boeing 777-200', B77W: 'Boeing 777-300ER', B77L: 'Boeing 777-200LR',
  B788: 'Boeing 787-8', B789: 'Boeing 787-9', B78X: 'Boeing 787-10',
  E135: 'Embraer ERJ 135', E145: 'Embraer ERJ 145',
  E170: 'Embraer 170', E190: 'Embraer 190', E195: 'Embraer 195',
  E290: 'Embraer E190-E2', E295: 'Embraer E195-E2', E75S: 'Embraer 175', E75L: 'Embraer 175',
  AT43: 'ATR 42-300', AT45: 'ATR 42-500', AT46: 'ATR 42-600',
  AT72: 'ATR 72-200', AT75: 'ATR 72-500', AT76: 'ATR 72-600',
  CRJ2: 'Bombardier CRJ200', CRJ7: 'Bombardier CRJ700', CRJ9: 'Bombardier CRJ900',
  DH8D: 'Dash 8 Q400', DH8C: 'Dash 8 Q300', L410: 'Let L-410 Turbolet',
  DA40: 'Diamond DA40', DA42: 'Diamond DA42', DA62: 'Diamond DA62',
  PC12: 'Pilatus PC-12', PC24: 'Pilatus PC-24', TBM9: 'Daher TBM 900',
  C208: 'Cessna 208', C172: 'Cessna 172', SR22: 'Cirrus SR22', SF50: 'Cirrus Vision SF50',
  C25A: 'Cessna Citation CJ2', C25B: 'Cessna Citation CJ3', C56X: 'Cessna Citation Excel',
  E55P: 'Embraer Phenom 300', CL35: 'Bombardier Challenger 350', CL60: 'Bombardier Challenger 600',
  GLEX: 'Bombardier Global Express', GL7T: 'Bombardier Global 7500',
};

const typeTitle = (s: string) => s.replace(/(?<![\w-])([A-Z])([A-Z]{2,})(?![\w-])/g, (_, a, b) => a + b.toLowerCase()).replace(/\b(Airbus A)-(\d)/, '$1$2');
const BARE_CODE = /^[A-Z0-9]{2,5}$/;
const typeCache = new Map<string, string | undefined>();

/** A readable aircraft name. A bare ICAO type such as BCS3 becomes Airbus A220-300. A real description is kept. */
export function aircraftTypeName(code?: string, desc?: string): string | undefined {
  if (!desc || desc === code) {
    if (!code) return undefined;
    const fast = TYPES[code.trim().toUpperCase()];
    if (fast) return fast;
  }
  const key = `${code ?? ''}\0${desc ?? ''}`;
  if (typeCache.has(key)) {
    const hit = typeCache.get(key);
    typeCache.delete(key); typeCache.set(key, hit);
    return hit;
  }
  const d = desc?.trim();
  let out: string | undefined;
  if (d && !BARE_CODE.test(d)) out = typeTitle(d);
  else {
    const c = (code || d || '').trim().toUpperCase();
    out = TYPES[c] ?? (d ? typeTitle(d) : undefined);
  }
  typeCache.set(key, out);
  if (typeCache.size > MAX_TYPE_CACHE) typeCache.delete(typeCache.keys().next().value!);
  return out;
}
