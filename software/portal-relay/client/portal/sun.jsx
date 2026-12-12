// Live Riverside sun telemetry for the Solar Tracker portal:
//   sunDotOffset  subtle x/y shift (+/-1.4 px) for the sun dot inside the 4-cell Mark logo.
//   SkyCard       compact Day / Night sky-arc instrument for Home (shows live elevation, azimuth,
//                 and panel tilt by day, or real sub-horizon depth and sunrise countdown at night).
import { useEffect, useRef, useState } from 'preact/hooks';
import { useApp } from './state.jsx';
import { sunAt, sunDay, compass } from './sky.js';
import { drawStroke } from './motion.js';
import { calm, todayIn } from './util.js';

const WORD = { N: 'north', NE: 'northeast', E: 'east', SE: 'southeast', S: 'south', SW: 'southwest', W: 'west', NW: 'northwest' };

export function sunDotOffset(place, now = Date.now()) {
  if (!place) return { dx: 0, dy: 0, up: true };
  const { el, az } = sunAt(now, place.lat, place.lon);
  if (el <= -0.83) return { dx: 0, dy: 0, up: false };
  const rad = ((az - 180) * Math.PI) / 180;
  const dx = Math.max(-1.4, Math.min(1.4, Math.sin(rad) * 1.35));
  const dy = Math.max(-1.2, Math.min(1.0, (0.45 - Math.min(90, el) / 90) * 1.4));
  return { dx: Math.round(dx * 100) / 100, dy: Math.round(dy * 100) / 100, up: true };
}

const DRAWN = 'sky-drawn';
const drawn = () => { try { return sessionStorage.getItem(DRAWN) === '1'; } catch { return true; } };
const markDrawn = () => { try { sessionStorage.setItem(DRAWN, '1'); } catch { /* blocked */ } };
function useSkyDraw(svg, can) {
  const [draw, setDraw] = useState(() => (can && !drawn() && !calm.matches && typeof IntersectionObserver === 'function' ? 'wait' : null));
  useEffect(() => {
    if (draw !== 'wait') { markDrawn(); return undefined; }
    const io = new IntersectionObserver((seen) => {
      if (!seen.some((e) => e.isIntersecting)) return;
      io.disconnect(); markDrawn();
      const line = svg.current && svg.current.querySelector('.sky-done');
      if (line && !calm.matches) {
        drawStroke(line, 0.38);
        setDraw('on');
      } else setDraw(null);
    }, { threshold: 0.5 });
    if (svg.current) io.observe(svg.current);
    return () => io.disconnect();
  }, []);
  return draw;
}

const SW = 320, SH = 108, BASE = 84;
const N_HORIZON = 34, N_DEPTH = 54;
const STARS = [[112, 11, 1.0], [148, 20, 1.2], [176, 9, 0.9], [208, 18, 1.1]];

export function SkyCard() {
  const app = useApp(), p = app.project.place;
  if (!p) return null;
  const now = Date.now(), tz = app.project.timeZone;
  const time = (ms) => new Date(ms).toLocaleTimeString([], { timeZone: tz, hour: 'numeric', minute: '2-digit' });
  const dayOf = (ms) => todayIn(tz, new Date(ms));
  const day = sunDay(now, p.lat, p.lon), sun = sunAt(now, p.lat, p.lon);
  const up = sun.el > -0.83;
  const next = (key) => [day, sunDay(now + 86400000, p.lat, p.lon)].map((d) => d[key]).find((t) => t && t > now) || null;
  const prev = (key) => [day, sunDay(now - 86400000, p.lat, p.lon)].map((d) => d[key]).find((t) => t && t <= now) || null;
  const when = (t) => `${time(t)}${dayOf(t) === dayOf(now) ? '' : ' tomorrow'}`;

  // Daytime arc geometry
  const high = sunAt(day.noon, p.lat, p.lon), center = high.az;
  const top = Math.min(90, Math.max(40, Math.ceil((high.el + 10) / 10) * 10));
  const sy = (el) => BASE - (Math.max(0, el) / top) * (BASE - 10);
  const rel = (az) => ((az - center + 540) % 360) - 180;
  const reach = day.rise ? Math.max(Math.abs(rel(sunAt(day.rise, p.lat, p.lon).az)), Math.abs(rel(sunAt(day.set, p.lat, p.lon).az))) : 135;
  const SPAN = Math.min(330, Math.max(210, 2 * reach + 40));
  const sx = (az) => ((Math.max(-SPAN / 2, Math.min(SPAN / 2, rel(az))) + SPAN / 2) / SPAN) * SW;
  const pt = (t) => { const s = sunAt(t, p.lat, p.lon); return `${sx(s.az).toFixed(1)},${sy(s.el).toFixed(1)}`; };

  const done = [], ahead = [], all = [];
  if (up && day.rise) {
    const cut = Math.max(day.rise, Math.min(now, day.set));
    for (let t = day.rise; t < cut; t += 10 * 60000) done.push(pt(t));
    if (cut > day.rise) done.push(pt(cut));
    for (let t = cut; t < day.set; t += 10 * 60000) ahead.push(pt(t));
    ahead.push(pt(day.set));
    for (let t = day.rise; t < day.set; t += 10 * 60000) all.push(pt(t));
    all.push(pt(day.set));
  }
  const ends = up && day.rise ? [sunAt(day.rise, p.lat, p.lon).az, sunAt(day.set, p.lat, p.lon).az].map(sx) : [];
  const marks = [['N', 0], ['E', 90], ['S', 180], ['W', 270]].filter(([, az]) => Math.abs(rel(az)) <= SPAN / 2);
  const refs = [30, 60].filter((deg) => deg < top);

  // Nighttime sub-horizon nadir path: sunset -> midnight -> sunrise, with clear non-overlapping labels.
  const prevSet = !up ? prev('set') : null;
  const nextRise = !up ? next('rise') : null;
  const nightDone = [], nightAhead = [];
  let nNowX = SW / 2, nNowY = N_HORIZON + 26;
  if (!up && prevSet && nextRise && nextRise > prevSet) {
    const samples = [];
    for (let t = prevSet; t <= nextRise; t += 15 * 60000) samples.push([t, sunAt(t, p.lat, p.lon).el]);
    samples.push([nextRise, sunAt(nextRise, p.lat, p.lon).el]);
    const deepest = Math.min(-25, ...samples.map((s) => s[1]));
    const maxNeg = Math.min(90, Math.ceil((Math.abs(deepest) + 10) / 10) * 10);
    const nx = (t) => 22 + ((t - prevSet) / (nextRise - prevSet)) * (SW - 44);
    const ny = (el) => N_HORIZON + (Math.max(0, -el) / maxNeg) * N_DEPTH;
    for (const [t, el] of samples) {
      const pStr = `${nx(t).toFixed(1)},${ny(el).toFixed(1)}`;
      if (t <= now) nightDone.push(pStr);
      if (t >= now) nightAhead.push(pStr);
    }
    nNowX = nx(now);
    nNowY = Math.min(SH - 14, ny(sun.el));
    const nowPt = `${nNowX.toFixed(1)},${nNowY.toFixed(1)}`;
    nightDone.push(nowPt);
    nightAhead.unshift(nowPt);
  }

  const belowDeg = Math.round(Math.abs(sun.el));
  const tiltDeg = Math.round(90 - Math.max(0, sun.el));
  const facts = [];
  if (up) {
    const set = next('set');
    facts.push(['Sun', <><b class="num">{Math.round(Math.max(0, sun.el))}°</b> {compass(sun.az)}</>]);
    facts.push(['Panel tilt', <><b class="num">{tiltDeg}°</b></>]);
    facts.push(['Sunset', set ? when(set) : 'None today']);
  } else {
    facts.push(['Sun', <><b class="num">{belowDeg}°</b> below</>]);
    facts.push(['Panel', 'Flat (0°)']);
    facts.push(['Sunrise', nextRise ? when(nextRise) : 'None today']);
  }

  const svg = useRef(null);
  const draw = useSkyDraw(svg, up && done.length > 1);
  const sunIn = draw === 'on' ? { class: 'pop-in', style: { animationDelay: 'calc(var(--sp-3) * .8)' } } : {};
  const summary = up
    ? `The sun is ${Math.round(sun.el)} degrees up, toward the ${WORD[compass(sun.az)]}. Set the panel tilt to ${tiltDeg} degrees from flat.`
    : `Night in ${p.name}. The sun is ${belowDeg} degrees below the horizon. The tracker is stowed flat.`;

  const lblLeft = nNowX > SW - 92;
  const lblX = lblLeft ? nNowX - 13 : nNowX + 13;
  const lblY = Math.max(N_HORIZON + 16, Math.min(SH - 8, nNowY + 4));

  return (
    <section class={'sky' + (up ? ' is-day' : ' is-night')} aria-labelledby="sky-h">
      <div class="sky-head">
        <h2 id="sky-h">Sun over {p.name}</h2>
        <span class="sky-clock num">{time(now)}</span>
      </div>
      {up ? (
        <svg ref={svg} class={draw === 'wait' ? 'sky-wait' : undefined} viewBox={`0 0 ${SW} ${SH}`} role="img" aria-label={`${summary} Today's path runs from ${day.rise ? time(day.rise) : 'no sunrise'} to ${day.set ? time(day.set) : 'no sunset'}.`}>
          {refs.map((deg) => { const y = sy(deg); return <g key={deg}><line x1="0" x2={SW} y1={y} y2={y} class="sky-ref" /><text x={SW - 2} y={y - 4} text-anchor="end" class="sky-ref-label">{deg}°</text></g>; })}
          {all.length > 1 && <polygon points={`${all[0].split(',')[0]},${BASE} ${all.join(' ')} ${all[all.length - 1].split(',')[0]},${BASE}`} class="sky-day" />}
          {ahead.length > 1 && <polyline points={ahead.join(' ')} class="sky-path" />}
          {done.length > 1 && <polyline points={done.join(' ')} class="sky-done" />}
          <line x1="0" x2={SW} y1={BASE} y2={BASE} class="sky-horizon" />
          {ends.map((x, i) => <circle key={i} cx={x} cy={BASE} r="3.5" class="sky-end" />)}
          {marks.map(([l, az]) => <text key={l} x={sx(az)} y={SH - 5} class="sky-label">{l}</text>)}
          <circle cx={sx(sun.az)} cy={sy(sun.el)} r="15" class={'sky-halo ' + (sunIn.class || '')} style={sunIn.style} />
          <circle cx={sx(sun.az)} cy={sy(sun.el)} r="7.5" class={'sky-sun ' + (sunIn.class || '')} style={sunIn.style} />
        </svg>
      ) : (
        <svg class="sky-night-svg" viewBox={`0 0 ${SW} ${SH}`} role="img" aria-label={summary}>
          <rect x="0" y="0" width={SW} height={N_HORIZON} class="sky-night-upper" />
          <rect x="0" y={N_HORIZON} width={SW} height={SH - N_HORIZON} class="sky-night-earth" />
          {STARS.map(([x, y, r], i) => <circle key={i} cx={x} cy={y} r={r} class="sky-star" />)}
          {nightAhead.length > 1 && <polyline points={nightAhead.join(' ')} class="sky-nadir-ahead" />}
          {nightDone.length > 1 && <polyline points={nightDone.join(' ')} class="sky-nadir-done" />}
          <line x1="0" x2={SW} y1={N_HORIZON} y2={N_HORIZON} class="sky-night-horizon" />
          {prevSet && <g><circle cx="22" cy={N_HORIZON} r="3" class="sky-night-end" /><text x="8" y="21" text-anchor="start" class="sky-night-tick">Set {time(prevSet)}</text></g>}
          {nextRise && <g><circle cx={SW - 22} cy={N_HORIZON} r="3" class="sky-night-end rise" /><text x={SW - 8} y="21" text-anchor="end" class="sky-night-tick">Rise {time(nextRise)}</text></g>}
          <circle cx={nNowX} cy={nNowY} r="11" class="sky-nadir-halo" />
          <circle cx={nNowX} cy={nNowY} r="5.5" class="sky-nadir-sun" />
          <text x={lblX} y={lblY} text-anchor={lblLeft ? 'end' : 'start'} class="sky-nadir-deg num">{belowDeg}° below</text>
        </svg>
      )}
      <dl class="sky-facts">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </section>
  );
}
