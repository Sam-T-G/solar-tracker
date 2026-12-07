// Where the sun is over the project's site: elevation and compass bearing now, and today's sunrise,
// solar noon and sunset. NOAA's general solar position equations (good to about a minute and a
// fraction of a degree, which is plenty for planning an outdoor test).
const R = Math.PI / 180;

function solar(ms) {
  const T = (ms / 86400000 + 2440587.5 - 2451545) / 36525;
  const L0 = ((280.46646 + T * (36000.76983 + T * 0.0003032)) % 360 + 360) % 360;
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);
  const C = Math.sin(M * R) * (1.914602 - T * (0.004817 + 0.000014 * T)) + Math.sin(2 * M * R) * (0.019993 - 0.000101 * T) + Math.sin(3 * M * R) * 0.000289;
  const om = 125.04 - 1934.136 * T;
  const lam = L0 + C - 0.00569 - 0.00478 * Math.sin(om * R);
  const eps = 23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60 + 0.00256 * Math.cos(om * R);
  const decl = Math.asin(Math.sin(eps * R) * Math.sin(lam * R)) / R;
  const y = Math.tan((eps / 2) * R) ** 2;
  const eqt = (4 / R) * (y * Math.sin(2 * L0 * R) - 2 * e * Math.sin(M * R) + 4 * e * y * Math.sin(M * R) * Math.cos(2 * L0 * R) - 0.5 * y * y * Math.sin(4 * L0 * R) - 1.25 * e * e * Math.sin(2 * M * R));
  return { decl, eqt };
}

// Elevation (degrees above the horizon) and azimuth (degrees clockwise from north) at time ms.
export function sunAt(ms, lat, lon) {
  const { decl, eqt } = solar(ms);
  const utcMin = (((ms % 86400000) + 86400000) % 86400000) / 60000;
  const ha = (utcMin + eqt + 4 * lon) / 4 - 180;
  const cz = Math.sin(lat * R) * Math.sin(decl * R) + Math.cos(lat * R) * Math.cos(decl * R) * Math.cos(ha * R);
  const el = 90 - Math.acos(Math.max(-1, Math.min(1, cz))) / R;
  const az = (Math.atan2(Math.sin(ha * R), Math.cos(ha * R) * Math.sin(lat * R) - Math.tan(decl * R) * Math.cos(lat * R)) / R + 540) % 360;
  return { el, az };
}

// Sunrise, solar noon and sunset (ms) for the local solar day that contains ms.
export function sunDay(ms, lat, lon) {
  const day = Math.floor((ms + (lon / 15) * 3600000) / 86400000) * 86400000;
  let noon = day + (720 - 4 * lon) * 60000;
  for (let i = 0; i < 2; i++) noon = day + (720 - 4 * lon - solar(noon).eqt) * 60000;
  const { decl } = solar(noon);
  const c = Math.cos(90.833 * R) / (Math.cos(lat * R) * Math.cos(decl * R)) - Math.tan(lat * R) * Math.tan(decl * R);
  if (c > 1 || c < -1) return { noon, rise: null, set: null };
  const h = Math.acos(c) / R;
  return { noon, rise: noon - 4 * h * 60000, set: noon + 4 * h * 60000 };
}

const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export const compass = (az) => POINTS[Math.round(az / 45) % 8];
