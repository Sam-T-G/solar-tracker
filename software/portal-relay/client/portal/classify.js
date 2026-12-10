// Which section a one-line update belongs in, guessed on the phone as it is typed: plain rules, no
// network, no model. A pure function, so test-editor.mjs checks it against real-sounding lines.
// The rules are the design pass's (scratchpad editor/classifier.mjs), plus a decision category for
// meeting notes and decisions. formatLine and splitPaste are the design pass's too.
//
// Categories use the intake's keys: did, results, problems, next, and decision. Each signal adds
// points; the most points wins, ties go decision, problems, next, did, results (a problem or a plan
// that also has a number is still a problem or a plan, and "Printed the bracket at 40% infill" is
// something they did). sure: the top score is 3 or more and 2 ahead of the next. outline.js
// sectionFor() turns the category into the kind's section.

export const CATS = ['did', 'results', 'problems', 'next', 'decision'];
const TIE_ORDER = ['decision', 'problems', 'next', 'did', 'results'];

// A number with a unit after it ("5.8 V", "18mA", "90°", "40%", "2 hours"), or a ratio ("8/10").
const UNIT = String.raw`(?:mv|kv|v|ma|mah|a|mw|kw|w|khz|mhz|hz|mm|cm|km|m|in|inch(?:es)?|ft|°c|°f|°|deg(?:rees?)?|%|ms|s|secs?|seconds?|mins?|minutes?|hrs?|hours?|h|lux|lx|rpm|kg|g|nm|n|k?ohms?|k?ω|fps|baud|db)`;
const NUM_UNIT = new RegExp(String.raw`(?:^|[^\w.])\d+(?:\.\d+)?\s?${UNIT}(?![a-z])`, 'i');
const RATIO = /\b\d+\s?\/\s?\d+\b|\b\d+\s+out of\s+\d+\b/i;

// Plans and to-dos: how the line starts, and words about later.
const NEXT_START = /^(?:need(?:s)? to|we need|i need|need a|need an|have to|has to|gotta|got to|todo|to do|to-do|next|tomorrow|will|we'll|i'll|going to|gonna|plan(?:ning)? to|should|we should|let's|lets|must|remember to|don'?t forget)\b/;
const NEXT_WORDS = /\b(?:tomorrow|tonight|next (?:week|time|session|meeting|step|monday|tuesday|wednesday|thursday|friday)|on (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|by (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|the end|end of)|before (?:the )?(?:demo|meeting|friday|monday)|todo|to-do|later this week)\b/;
// Base-form verbs a to-do starts with ("Order two more servos"). Their past forms count as "did".
const IMPERATIVE = /^(?:maybe |probably |could |might )?(?:try|order|buy|bring|borrow|return|charge|upload|push|commit|review|share|post|tell|remind|re-?run|re-?test|re-?print|re-?do|re-?wire|print|wire|solder|test|ask|email|message|check|finish|fix|add|write|update|flash|calibrate|replace|swap|measure|look into|figure out|research|design|cad|mount|install|book|schedule|get|send|make|clean|move|cut|redo|rerun|run|plan|draw|sketch|document|label|pick|decide|find|set up|hook up)\b/;

// Problems: things that broke, stuck, and open questions.
const PROBLEM_WORDS = /\b(?:broke|broken|breaks|crack(?:ed|s|ing)?|snapped|stuck|jam(?:med|s|ming)?|stall(?:s|ed|ing)?|overheat\w*|fried|burn(?:t|ed)|smok\w*|short(?:ed|s)? out|shorted|won'?t|doesn'?t|didn'?t work|isn'?t|aren'?t|not working|stopped working|keeps|kept|crash\w*|resets? itself|resetting|error(?! (?:of|was|is)\s(?:about |around |~)?\d)|bug|issue|problem|blocked|blocker|waiting (?:on|for)|missing|can'?t|cannot|couldn'?t|unable|no idea|not sure|unclear|wrong|loose|wobbl\w*|drift\w*|noisy|flicker\w*|jitter\w*|twitch\w*|slip(?:s|ped|ping)?|fails? to|failing|out of stock|backordered|delayed|confus\w*|melt\w*|warp\w*|off by|gets? (?:really |very |so |too )?(?:hot|warm|loose)|too (?:hot|slow|fast|loud|heavy|weak|short|long)|out of date|outdated|dead|lost|went missing|nobody knows|no one knows|bent|dented|not)\b|n't\b/g;
const QUESTION_WORDS = /^(?:why|how do|how does|how can|what if|is it|is the|are the|does|do we|can we|should we|could we|any idea)\b|\bwhy\b/;

// Results: measuring words, test outcomes, and how something behaved.
const RESULT_WORDS = /\b(?:measured|measurement|measures|reads|reading|readings|got \d|logged|recorded|averag\w*|peak\w*|max(?:imum)?|min(?:imum)? of|output|outputs|puts out|drew|draws|draw of|came out|comes out|results?|passed|failed|works|worked|working|tracks|tracked|followed|follows|accura\w*|within|error of|efficien\w*|faster|slower|improv\w*|dropped|rose|increased|decreased|went (?:up|down)|stable|steady|holds|held|took \d+|takes \d+|lasted|charged|voltage of|current of)\b/g;

// Decisions: the team picked something (meeting notes and decisions have a section for it).
const DECISION_WORDS = /\b(?:decided|we'?ll go with|going with|went with|chose|chosen|picked|agreed|settled on|voted)\b/;

// Did: a past-tense verb in the first three words ("Wired ...", "Kai soldered ...").
const IRREGULAR_PAST = new Set(['built', 'made', 'wrote', 'rewrote', 'rebuilt', 'put', 'took', 'ran', 'did', 'began', 'found', 'sent', 'bought', 'cut', 'drew', 'met', 'set', 'got', 'gave', 'brought', 'taught', 'thought', 'chose', 'spent', 'led', 'hooked', 'swapped', 'redid', 'reran', 'finished', 'started']);
const NOT_DID = /^(?:need|needed|cracked|stalled|jammed|shorted|blocked|failed|measured|recorded|logged|warped|melted|snapped|slipped|jittered|twitched|stuck|broke|crashed|overheated|delayed|confused|decided|picked|agreed|chose|voted)$/;
const SUBJECT = /^(?:we|i|they|he|she|[A-Z][a-z]+|and|&|the team|team)$/;

const count = (re, s) => (s.match(re) || []).length;

// {cat, sure, score}. An empty line gives cat null.
export function classify(raw) {
  const line = String(raw || '').trim();
  const s = line.toLowerCase();
  const score = { did: 0, results: 0, problems: 0, next: 0, decision: 0 };
  if (!s) return { cat: null, sure: false, score };

  if (NEXT_START.test(s)) score.next += 4;
  if (NEXT_WORDS.test(s)) score.next += 2;
  if (IMPERATIVE.test(s)) score.next += 3;

  if (/\?/.test(s)) score.problems += 5;
  else if (QUESTION_WORDS.test(s)) score.problems += 3;
  const p = count(PROBLEM_WORDS, s);
  if (p) score.problems += 3 * Math.min(p, 2);

  if (NUM_UNIT.test(s) || RATIO.test(s)) score.results += 3;
  const r = count(RESULT_WORDS, s);
  if (r) score.results += 2 * Math.min(r, 2);
  if (/\b(?:test|check|trial|run)\b/.test(s) && /\b(?:passed|failed|pass|fail)\b/.test(s)) score.results += 2;
  if (/\bfrom [~≈]?\d[^,;]* to [~≈]?\d/.test(s)) score.results += 3;
  if (/\bnow (?:\w+s|is|has|works|holds|tracks)\b/.test(s) && !/\?/.test(s)) score.results += 3;

  if (DECISION_WORDS.test(s)) score.decision += 6;

  const words = line.replace(/[^\w\s'&-]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 4);
  for (let i = 0; i < Math.min(words.length, 3); i++) {
    const w = words[i], lw = w.toLowerCase();
    const past = (/^[a-z]{3,}ed$/.test(lw) || IRREGULAR_PAST.has(lw)) && !NOT_DID.test(lw);
    if (past) { score.did += 3; break; }
    // Only names, "we", and "and" may come before the verb ("Kai and Ana assembled ...").
    if (!SUBJECT.test(w)) break;
  }
  if (/\b(?:today|this session|this morning|after school|at lunch)\b/.test(s)) score.did += 1;
  score.did += 1;     // the default when nothing else matches

  const ranked = [...CATS].sort((a, b) => score[b] - score[a] || TIE_ORDER.indexOf(a) - TIE_ORDER.indexOf(b));
  const top = ranked[0], second = ranked[1];
  return { cat: top, sure: score[top] >= 3 && score[top] - score[second] >= 2, score };
}

// A pasted block as lines to check before they go in (the design pass's splitPaste): one line per
// item, with list marks (-, *, +, •, 1., 1)), checkboxes, and a leading "> " taken off. A line that
// names a section ("Results:", "## Next", "Problems") files the lines after it there; a checkbox line
// is a next step; any other line gets classify(). Returns null for a single line, so a sentence pasted
// into the Add box stays one update.
const HEAD_NAMES = {
  did: /^(?:what we did|did|done|progress|work done)$/,
  results: /^(?:results?|data|measurements?)$/,
  problems: /^(?:problems?(?: and blockers)?|blockers?|blocked|issues?|questions?)$/,
  next: /^(?:next(?: steps?)?|todo|to do|to-do|action items?)$/,
  decision: /^(?:decisions?)$/,
};
export function splitPaste(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  if (lines.filter((l) => l.trim()).length < 2) return null;
  const out = []; let forced = null;
  for (let l of lines) {
    l = l.trim();
    if (!l) continue;
    const head = l.replace(/^#{1,6}\s*/, '').replace(/^\*\*(.*)\*\*$/, '$1').replace(/:\s*$/, '').trim().toLowerCase();
    const named = Object.keys(HEAD_NAMES).find((k) => HEAD_NAMES[k].test(head));
    if (named && (l.startsWith('#') || /:\s*$/.test(l) || head.split(' ').length <= 3)) { forced = named; continue; }
    const check = /^(?:[-*+•]\s*)?\[([ xX])\]\s*/.exec(l);
    const t = l.replace(/^>\s*/, '').replace(/^(?:[-*+•▪◦‣]|\d+[.)])\s+/, '').replace(/^\[[ xX]\]\s*/, '').trim();
    if (!t) continue;
    out.push({ cat: forced || (check ? 'next' : classify(t).cat), text: t, done: !!(check && check[1].toLowerCase() === 'x') });
  }
  return out.length ? out : null;
}

// ---------- Formatting a line when it is filed (never while it is being typed, never other people's
// lines, never in Plain text). Numbers are never changed.
//
// Units: only a closed list where the lowercase spelling can't mean anything else in this club's
// notes, and only right after a number with nothing but an optional space between. "5v" becomes
// "5 V" and "20ma" becomes "20 mA". Left alone on purpose: a, s, m, k, h, in (2a, 5s, 3m, 10k, 2h,
// 6in could be a section, a count, a part, a resistor, or a word), anything inside a link, `code`,
// or a part number like M-001 or R-3, and % and ° (they stay attached: 40%, 90°).
const UNIT_FIX = { v: 'V', mv: 'mV', kv: 'kV', ma: 'mA', mah: 'mAh', w: 'W', mw: 'mW', kw: 'kW', hz: 'Hz', khz: 'kHz', mhz: 'MHz', mm: 'mm', cm: 'cm', km: 'km', rpm: 'rpm', lux: 'lux', kg: 'kg', ms: 'ms', nm: 'N·m' };
delete UNIT_FIX.nm;     // N·m vs nm (nanometers) is ambiguous; keep as typed
const UNIT_RE = new RegExp(String.raw`(^|[\s(~≈=<>])(\d+(?:\.\d+)?)\s?(${Object.keys(UNIT_FIX).join('|')})(?![\w/-])`, 'gi');
const PROTECT = /(`[^`]*`|\bhttps?:\/\/\S+|\[[^\]]*\]\([^)]*\))/g;

export function formatLine(raw) {
  let line = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!line) return line;
  // Work only on the parts that aren't code or links.
  const parts = line.split(PROTECT);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(UNIT_RE, (m, pre, n, u) => `${pre}${n} ${UNIT_FIX[u.toLowerCase()]}`);
  }
  line = parts.join('');
  // Capital first letter, unless the line starts with a link, a mention, a code span, or a word that
  // is an identifier (has a digit, an underscore, a dot, or a capital after the first letter: esp32,
  // git, analogRead, i2c, v0.3). Typed "git" stays "git" because "git push" is a command.
  const first = line.split(' ')[0];
  const ident = /\d|_|\.|[a-z][A-Z]|^(?:git|npm|node|pip|cd|ls)$/.test(first);
  if (!ident && /^[a-z]/.test(line) && !/^(?:https?:|@|`)/.test(line)) line = line[0].toUpperCase() + line.slice(1);
  return line;
}

