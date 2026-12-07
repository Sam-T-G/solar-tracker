// MCP server at /mcp (Streamable HTTP, stateless): the deck review as tools, so any MCP client
// (Claude Code, Claude desktop, claude.ai, others) can read and change annotations and speakers.
// Auth: "Authorization: Bearer <agent token>" minted from a deck ("Connect an agent"). Every change
// lands in the same live Yjs document people are editing, marked as that person's agent.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import * as auth from './auth.mjs';
import { room, deckIndex } from './rooms.mjs';
import { apply, OpError } from './deckdoc.mjs';
import { deckView, DECK } from './api.mjs';

const INSTRUCTIONS = `Live review for the RCC club slide decks (GDG, ACM, ExplorAI). People annotate slides in the browser: they select an element, a phrase, or a region and write a note, a task, or a suggested replacement. You read and change the same annotations, live.
Workflow for an annotation you act on: claim it (people see you working), make the change in the deck's source if you have the repo, then resolve it with a short note saying what changed and the commit id. If you cannot or should not do it, reply saying why instead of resolving.
Annotations point at a slide (its id and number) and, inside it, a target: selectors such as TextQuote (exact words), ElementId, Path, and Box, plus an HTML snippet of the element. Use the snippet and quote to find the line in the source.
Write plainly. Never paste secrets or personal information into annotations.`;

const deckArgs = { club: z.enum(['gdg', 'acm', 'explorai']).describe('Which club the deck belongs to'), deck: z.string().regex(DECK).describe("The deck's id (data-deck), from list_decks") };

function text(obj) { return { content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] }; }
function err(m) { return { content: [{ type: 'text', text: m }], isError: true }; }

function build(who) {
  const s = new McpServer({ name: 'rcc-deck-review', version: '2.0.0' }, { instructions: INSTRUCTIONS });
  const guard = (club) => (who.clubs.includes(club) ? null : err(`You (${who.name}) are not on ${club}'s list.`));
  async function change(club, deck, op) {
    const g = guard(club); if (g) return g;
    const r = await room(club, deck);
    try { return text({ ok: true, ...apply(r.doc, who, op) }); } catch (e) { if (e instanceof OpError) return err(e.message); throw e; }
  }

  s.registerTool('list_decks', { title: 'List decks', description: 'Decks you can review, with titles, live links, slide counts, and open annotation counts.', inputSchema: {} },
    async () => text(Object.values(await deckIndex()).filter((d) => who.clubs.includes(d.club))));

  s.registerTool('get_deck', {
    title: 'Read a deck\'s review',
    description: 'A deck\'s slides (ids, numbers, titles), speakers, annotations with replies, agents\' status, and who is viewing it now. Filter by status or slide.',
    inputSchema: { ...deckArgs, status: z.enum(['open', 'all']).optional().describe('open (default) hides resolved annotations'), slide: z.string().optional().describe('Only this slide id') },
  }, async ({ club, deck, status, slide }) => {
    const g = guard(club); if (g) return g;
    const v = await deckView(club, deck);
    v.annotations = v.annotations.filter((a) => (status === 'all' || a.status !== 'resolved') && (!slide || a.slide === slide));
    return text(v);
  });

  s.registerTool('annotate', {
    title: 'Annotate a slide',
    description: 'Add a note, task, or suggested edit to a slide. Point at text inside it with quote (exact words on the slide).',
    inputSchema: {
      ...deckArgs, slide: z.string().describe('Slide id (from get_deck meta.slides)'), n: z.number().int().positive().optional().describe('Slide number, for display'),
      label: z.string().optional().describe('Slide title, for display'), kind: z.enum(['comment', 'task', 'suggestion']).optional(),
      text: z.string().describe('The note'), suggestion: z.string().optional().describe('For kind suggestion: the replacement text'),
      quote: z.string().optional().describe('Exact words on the slide this is about'),
    },
  }, async (a) => change(a.club, a.deck, { op: 'annotate', slide: a.slide, n: a.n, label: a.label, kind: a.kind, text: a.text, suggestion: a.suggestion, target: a.quote ? { selectors: [{ type: 'TextQuote', exact: a.quote }], by: 'agent' } : null }));

  s.registerTool('reply', { title: 'Reply', description: 'Reply in an annotation\'s thread.', inputSchema: { ...deckArgs, id: z.string(), text: z.string() } },
    async (a) => change(a.club, a.deck, { op: 'reply', id: a.id, text: a.text }));

  s.registerTool('edit_note', {
    title: 'Edit a note',
    description: 'Rewrite an annotation\'s note, one reply, or a suggestion\'s replacement text. Pass base, the exact text you read with get_deck: only your change is applied, so anyone typing in the same note meanwhile keeps their words. Without base the whole text is replaced.',
    inputSchema: { ...deckArgs, id: z.string(), text: z.string().describe('The full new text'), base: z.string().optional().describe('The text as you read it (recommended)'), reply_id: z.string().optional(), field: z.enum(['body', 'suggestion']).optional() },
  }, async (a) => change(a.club, a.deck, { op: 'edit', id: a.id, text: a.text, base: a.base, reply: a.reply_id, field: a.field }));

  s.registerTool('claim', { title: 'Claim', description: 'Mark an annotation as being worked on by you (or release it).', inputSchema: { ...deckArgs, id: z.string(), release: z.boolean().optional() } },
    async (a) => change(a.club, a.deck, { op: 'claim', id: a.id, release: a.release }));

  s.registerTool('resolve', { title: 'Resolve', description: 'Mark an annotation done, saying what changed and, if you committed, the commit id.', inputSchema: { ...deckArgs, id: z.string(), note: z.string().optional(), commit: z.string().optional() } },
    async (a) => change(a.club, a.deck, { op: 'resolve', id: a.id, note: a.note, commit: a.commit }));

  s.registerTool('reopen', { title: 'Reopen', description: 'Reopen a resolved annotation.', inputSchema: { ...deckArgs, id: z.string() } },
    async (a) => change(a.club, a.deck, { op: 'reopen', id: a.id }));

  s.registerTool('assign_speaker', {
    title: 'Assign a speaker', description: 'Say who presents a slide (empty name clears it).',
    inputSchema: { ...deckArgs, slides: z.array(z.string()).min(1).describe('Slide ids'), name: z.string() },
  }, async (a) => {
    const g = guard(a.club); if (g) return g;
    const v = await deckView(a.club, a.deck), labels = Object.fromEntries((v.meta.slides || []).map((x) => [x.id, x.label]));
    for (const slide of a.slides) { const r = await change(a.club, a.deck, { op: 'speaker', slide, label: labels[slide] || '', name: a.name }); if (r.isError) return r; }
    return text({ ok: true, slides: a.slides.length });
  });

  s.registerTool('set_status', {
    title: 'Show what you are doing', description: 'A short live status people see on the deck ("editing slide 12"). Clears after two minutes; send again to keep it, or empty to clear.',
    inputSchema: { ...deckArgs, doing: z.string().describe('Empty clears it'), slide: z.string().optional(), annotation: z.string().optional() },
  }, async (a) => change(a.club, a.deck, { op: 'activity', doing: a.doing, slide: a.slide, annotation: a.annotation }));

  return s;
}

export async function handle(req, res, url) {
  if (url.pathname !== '/mcp') return false;
  const who = await auth.identify(req.headers.authorization || '');
  if (!who) { res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' }); res.end(JSON.stringify({ error: 'an agent token is needed (Authorization: Bearer a1_...)' })); return true; }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); res.end(); return true; }
  const server = build(who);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res);
  return true;
}
