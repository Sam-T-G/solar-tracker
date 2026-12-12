// Orchestrated motion system powered by `motion` (vanilla JS core: animate, spring, stagger).
// Every animation animates only transform, opacity, or SVG stroke-dashoffset, checks calm.matches
// (prefers-reduced-motion: reduce), and never blocks or delays user input.
import { useEffect } from 'preact/hooks';
import { animate, spring, stagger } from 'motion';
import { calm, themeChoice } from './util.js';
import { sunAt, sunDay } from './sky.js';

export const SPRING_SNAPPY = { type: spring, stiffness: 520, damping: 36, mass: 0.8 };
export const SPRING_SETTLE = { type: spring, stiffness: 380, damping: 32, mass: 0.9 };

// ---------- 3-beat page arrival choreography (0 / 40 / 80ms) on route mount.
export function usePageStage(ref, dep = '') {
  useEffect(() => {
    const root = ref && ref.current;
    if (!root) return undefined;
    const beats = [...root.querySelectorAll('[data-stage]')];
    if (!beats.length) return undefined;
    if (calm.matches) {
      const c = animate(beats, { opacity: [0, 1] }, { duration: 0.12, ease: 'easeOut' });
      return () => { try { c.stop(); } catch { /* noop */ } };
    }
    const c = animate(
      beats,
      { opacity: [0, 1], y: [7, 0] },
      { ...SPRING_SETTLE, delay: stagger(0.04, { from: 'first' }) },
    );
    return () => { try { c.stop(); } catch { /* noop */ } };
  }, [dep]);
}

// ---------- Crisp spring pop for floating popovers and menus.
export function springPop(el, dy = -5) {
  if (!el) return null;
  if (calm.matches) return animate(el, { opacity: [0, 1] }, { duration: 0.11, ease: 'easeOut' });
  return animate(el, { opacity: [0, 1], y: [dy, 0], scale: [0.97, 1] }, SPRING_SNAPPY);
}

// ---------- Spring settle for a newly filed or moved line on the Note Canvas.
export function springLand(el) {
  if (!el) return null;
  if (calm.matches) return animate(el, { opacity: [0, 1] }, { duration: 0.12, ease: 'easeOut' });
  return animate(el, { opacity: [0, 1], y: [8, 0] }, SPRING_SETTLE);
}

// ---------- Smooth spring glide for the Find palette's active row highlight.
export function springGlide(el, y, height, first) {
  if (!el) return null;
  if (calm.matches || first) {
    el.style.transform = `translateY(${y}px)`;
    el.style.height = `${height}px`;
    el.style.opacity = '1';
    return null;
  }
  return animate(el, { y, height, opacity: 1 }, SPRING_SNAPPY);
}

// ---------- Draw an SVG polyline path once via stroke-dashoffset.
export function drawStroke(lineEl, duration = 0.38) {
  if (!lineEl || calm.matches || typeof lineEl.getTotalLength !== 'function') return null;
  const len = lineEl.getTotalLength();
  if (!len) return null;
  return animate(
    lineEl,
    { strokeDasharray: [len, len], strokeDashoffset: [len, 0] },
    { duration, ease: [0.2, 0.9, 0.25, 1] },
  );
}

// ---------- Shared-element View Transitions for navigating to a note or team.
export function goSmooth(e, route, name) {
  if (!e || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  if (calm.matches || typeof document === 'undefined' || !document.startViewTransition) return;
  const el = e.currentTarget;
  e.preventDefault();
  if (el && name) el.style.viewTransitionName = name;
  const cleanup = () => { if (el && name) el.style.viewTransitionName = ''; };
  try {
    const vt = document.startViewTransition(() => new Promise((resolve) => {
      location.hash = '#/' + route;
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    vt.finished.then(cleanup, cleanup);
  } catch {
    cleanup();
    location.hash = '#/' + route;
  }
}

// ---------- Recent routes for Find (sessionStorage, last 5 opened items).
const RECENT_KEY = 'portal-recent';
export function readRecent() {
  try {
    const arr = JSON.parse(sessionStorage.getItem(RECENT_KEY) || '[]');
    return Array.isArray(arr) ? arr.slice(0, 5) : [];
  } catch { return []; }
}
export function pushRecent(route) {
  if (!route) return;
  try {
    const next = [route, ...readRecent().filter((r) => r !== route)].slice(0, 5);
    sessionStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch { /* private mode */ }
}

// ---------- Time-of-day sky phase for Riverside (or any project place).
// Sets data-sky="dawn|day|dusk|night" on <html> ONLY when theme preference is "system".
export function skyPhase(place, now = Date.now()) {
  if (!place) return '';
  const { el } = sunAt(now, place.lat, place.lon);
  const { noon } = sunDay(now, place.lat, place.lon);
  if (el < -6) return 'night';
  if (el <= 8) return now < noon ? 'dawn' : 'dusk';
  return 'day';
}

let lastPlace = null;
export function applySkyTint(place) {
  if (place) lastPlace = place;
  const p = place || lastPlace;
  if (typeof document === 'undefined') return;
  const html = document.documentElement;
  if (!p || themeChoice() !== 'system') {
    delete html.dataset.sky;
    return;
  }
  const phase = skyPhase(p);
  if (phase) html.dataset.sky = phase;
  else delete html.dataset.sky;
}
