import { createHash, randomBytes } from 'node:crypto';

/** Readsb record as served by adsb.fi / adsb.lol (only the fields we touch). */
export interface Ac {
  hex: string; type?: string; flight?: string; r?: string; t?: string; desc?: string; ownOp?: string; dbFlags?: number;
  category?: string; alt_baro?: number | 'ground'; alt_geom?: number; gs?: number; track?: number; true_heading?: number; mag_heading?: number;
  baro_rate?: number; geom_rate?: number; squawk?: string; lat?: number; lon?: number; seen_pos?: number; nav_qnh?: number;
}

const GOV = new RegExp([
  'POLICE', 'POLIZEI', 'POLICIA', 'POLICIE', 'SHERIFF', 'TROOPER', 'MARSHAL', 'GENDARMERIE',
  'STATE OF ', 'COMMONWEALTH OF', 'CITY OF', 'COUNTY OF', 'TOWN OF', 'DEPARTMENT OF', 'MINISTRY OF INTERIOR', '\\bDEPT\\b',
  'HOMELAND', 'CUSTOMS', 'JUSTICE', 'FEDERAL (BUREAU|AVIATION|GOVERNMENT)', 'UNITED STATES', 'US (GOVERNMENT|ARMY|NAVY|AIR FORCE|COAST)',
  'NATIONAL GUARD', 'COAST GUARD', 'CIVIL AIR PATROL', 'DRUG ENFORCEMENT', 'AIR FORCE', 'SLOVAK GOVERNMENT',
].join('|'), 'i');
const MEDICAL = new RegExp([
  'MED ?FLIGHT', 'LIFE ?(FLIGHT|LINE|LINK|STAR|NET|GUARD)', 'AIR ?(METHODS|MED|EVAC)', 'AMBULANCE', 'HOSPITAL', '\\bMEDICAL', 'MEDEVAC', 'MED-?TRANS',
  'REACH AIR', 'METRO AVIATION', 'HEALTH', 'RESCUE', 'DHART', 'ANGEL FLIGHT', 'AIR-?TRANSPORT EUROPE', 'OEAMTC', 'CHRISTOPHORUS', 'DRF LUFTRETTUNG',
].join('|'), 'i');
const CALL = /^(MEDFLT|MEDEVAC|MEDIC|MDFLT|LIFE|LFLT|LN\d|BMF|MMF|DHART|DHRT|POLICE|TROOP|MSP\d|NYSP|CBP|OMAHA|EVAC|RESCUE|GUARD|ANGEL|NGF|AFLT|PAT\d|RCH|SAM\d|SPAR|VENUS|CNV|CHX\d|KRYSTOF)/;

const HELI = /^(A109|A119|A139|A149|A169|A189|ALO[23]|AS3[235B]|AS50|AS55|AS65|B06|B06T|B105|B212|B222|B230|B407|B412|B427|B429|B430|B47[GJ]|B505|BK17|CDUS|CH47|EC\d\d|EN28|EN48|EXPL|G2CA|GAZL|H47|H500|H60|H64|HU50|K126|KMAX|LAMA|LYNX|MD52|MD60|NH90|PUMA|R22|R44|R66|S61|S64|S65|S70|S76|S92|UH1|UH1Y|V22)$/;
export const isHeli = (a: Ac) => a.category === 'A7' || (!!a.t && HELI.test(a.t));

/** Why this aircraft must not be shown, or undefined if it may be. Bits: 1 military, 4 PIA, 8 LADD. */
export function withhold(a: Ac): string | undefined {
  if (typeof a?.hex !== 'string' || !/^[~0-9a-f]{4,8}$/i.test(a.hex)) return 'malformed';
  if ((a.dbFlags ?? 0) & (1 | 4 | 8)) return 'flag';
  if (a.hex.startsWith('~') || a.type?.startsWith('tisb_other') || a.type?.startsWith('tisb_track')) return 'anonymous';
  // US military block; not every record carries the flag
  const addr = parseInt(a.hex, 16);
  if (addr >= 0xadf7c8 && addr <= 0xafffff) return 'military';
  if (a.category?.startsWith('C')) return 'surface';
  const own = a.ownOp ?? '', call = a.flight?.trim() ?? '';
  if (GOV.test(own)) return 'government';
  if (MEDICAL.test(own) || CALL.test(call)) return 'medical';
  // Most rotorcraft over a city are police, medical or news: without an owner on record we cannot tell, so we do not show them.
  if (isHeli(a) && !own) return 'unknown rotorcraft';
  return undefined;
}

/** Airline or fractional-fleet style callsign (JBU68), as opposed to a registration. */
export const AIRLINE = /^([A-Z]{3})(\d{1,4}[A-Z]{0,2})$/;
/** Scheduled and cargo carriers (US + European / BTS-VIE corridor): the only ones shown when a source lacks owner and privacy data. */
export const CARRIERS = new Set(('JBU DAL AAL UAL SWA ASA NKS FFT HAL RPA EDV JIA ENY GJS SKW ASH PDT QXE KAP TCN MXY VXP SCX ACA JZA ROU WJA POE ' +
  'BAW VIR AFR KLM DLH SWR AUA BEL IBE TAP EIN ICE SAS FIN LOT ITY AZA DLA AEA THY UAE QTR ETD ELY JAL KAL AMX CMP AVA LAN TAM GTI FDX UPS CLX GEC ' +
  'ISR ETH RAM TVF CFG NBT PGT SIA CPA CSN CES CHH HVN SVA EVA ANA ' +
  'RYR RYS MAY WZZ WMT TVS AXE LDA EJU EZY EZS EWG AEE BTI CTN ASL ROT LZB CSA VLG TRA NOZ NSZ EXS TOM CAI BCS TAY FPO AUI BGH SXS FHY MNB').split(' '));

/** Private aircraft get a salted id so neither the registration nor the ICAO address is published. */
const salt = randomBytes(16);
export const privateId = (hex: string) => createHash('sha256').update(salt).update(hex).digest('hex').slice(0, 10);
