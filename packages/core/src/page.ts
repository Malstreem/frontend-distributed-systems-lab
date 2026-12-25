import { SCRIPT, STYLE } from './page-assets.js';
import { describeOverview, describeRest } from './report.js';
import { field, namesOf, SERVER, tellStory, type Line } from './timeline.js';
import type { RunResult, Trace, TraceEvent, TraceEventType } from './types.js';

const ROW = 26;
const TIME = 76;
const WIDE_LANE = 80;
const NARROW_LANE = 56;
const MAX_WIDE_LANES = 6;

/** What sets off an arrow, and what ends one. */
const DEPARTURES: readonly TraceEventType[] = [
  'message.sent',
  'message.stray',
  'event.sent',
  'request.sent',
  'request.handled',
];
const ARRIVALS: readonly TraceEventType[] = [
  'message.received',
  'message.dropped',
  'message.undeliverable',
  'event.received',
  'request.handled',
  'request.answered',
  'request.failed',
];

/**
 * A page that shows what happened in a run: a lane for each tab and the server, and arrows for
 * what they send. It is one file that loads nothing, so it can be kept or sent to someone.
 */
export function formatHtmlReport(
  result: RunResult,
  { traceFile }: { readonly traceFile?: string } = {},
): string {
  const { verdict, violations, problems, trace } = result;
  const { header, events, hash } = trace;
  const lines = tellStory(events);
  const lanes = [...namesOf(trace)];
  if (lines.some(({ who }) => who === SERVER) && !lanes.includes(SERVER)) lanes.push(SERVER);
  const width = lanes.length > MAX_WIDE_LANES ? NARROW_LANE : WIDE_LANE;
  const title = `${verdict.toUpperCase()} ${header.experiment}`;
  const list = (items: readonly string[]) => items.map((item) => `<li>${item}</li>`).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${escape(title)}</title>
<style>${STYLE}
:root { --row: ${ROW}px; --time: ${TIME}px; --lane: ${width}px; --lanes: ${lanes.length * width}px }</style>
</head>
<body>
<header>
<h1><span class="verdict ${verdict}">${verdict}</span> ${escape(header.experiment)} <small>seed ${header.seed}</small></h1>
<ul class="problems">${list([
    ...violations.map((v) => `<b>${escape(v.invariant)}</b> ${escape(v.message)}`),
    ...problems.map(escape),
  ])}</ul>
<details><summary>About this run</summary><pre>${escape(
    [
      ...describeOverview(result),
      ...describeRest(result),
      '',
      `  Trace ${hash}${traceFile ? `  ${traceFile}` : ''}`,
    ].join('\n'),
  )}</pre></details>
<p>Click a step to see what led to it. <span class="fault">Orange</span> is where a fault acted, and a <span class="lost">red cross</span> is something that never arrived.</p>
</header>
<main>
<section aria-label="What happened">
<div class="lanes">${lanes.map((name) => `<span title="${escape(name)}">${escape(name)}</span>`).join('')}</div>
<div class="story">
${drawLanes(trace, lines, lanes, width)}
<ol>
${lines.map((line, i) => row(events, line, lines[i - 1])).join('\n')}
</ol>
</div>
</section>
<aside aria-live="polite"></aside>
</main>
<script type="application/json" id="data">${embed({ events, lanes, texts: lines.map(({ text }) => text), rows: lines.map(({ event }) => event.seq) })}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

function row(events: readonly TraceEvent[], { event, who, text }: Line, previous?: Line): string {
  const { seq, atMs, type } = event;
  const time = previous?.event.atMs === atMs ? '' : `${atMs}ms`;
  const kind =
    type === 'invariant.violated'
      ? 'broken'
      : isFaulty(events, event)
        ? 'fault'
        : who
          ? ''
          : 'phase';
  return (
    `<li><button type="button" tabindex="-1" class="${kind}" data-seq="${seq}">` +
    `<time>${time}</time><span>${who ? `<b>${escape(who)}</b> ` : ''}${escape(text)}</span></button></li>`
  );
}

/** Whether a fault decided how or when this happened. */
function isFaulty(events: readonly TraceEvent[], event: TraceEvent): boolean {
  const decided = ARRIVALS.includes(event.type) ? causeOf(events, event) : undefined;
  return [event, decided].some((e) => {
    const rules = e && (field(e, 'by') as readonly string[] | undefined);
    return rules !== undefined && rules.length > 0;
  });
}

function drawLanes(
  trace: Trace,
  lines: readonly Line[],
  lanes: readonly string[],
  width: number,
): string {
  const { events } = trace;
  const nodes = namesOf(trace);
  const xOf = (who: string) => lanes.indexOf(who) * width + width / 2;
  const rows = new Map(lines.map(({ event }, i) => [event.seq, i * ROW + ROW / 2]));
  const height = lines.length * ROW;
  const shapes: string[] = [];

  // A tab has a line only while it is open.
  for (const lane of lanes) {
    let openedAt = nodes.includes(lane) ? undefined : 0;
    const line = (from: number, to: number) =>
      shapes.push(`<path class="life" d="M${xOf(lane)} ${from}V${to}"/>`);
    for (const { event, who } of lines) {
      const y = rows.get(event.seq)!;
      if (who !== lane) continue;
      if (event.type === 'node.registered' || event.type === 'node.opened') openedAt ??= y;
      if (event.type === 'node.closed' && field(event, 'how') !== 'reload') {
        if (openedAt !== undefined) line(openedAt, y);
        openedAt = undefined;
      }
    }
    if (openedAt !== undefined) line(openedAt, height);
  }

  const places = new Map(lines.map(({ event, who }) => [event.seq, who]));
  for (const { event, who } of lines) {
    if (!ARRIVALS.includes(event.type)) continue;
    const from = departureOf(events, event);
    const sender = from && places.get(from.seq);
    if (!from || sender === undefined || sender === who) {
      // An app can lose a request that never reached the server.
      if (from && event.type === 'request.failed') shapes.push(lostRequest(from, event));
      continue;
    }
    const lost = ['message.dropped', 'message.undeliverable', 'request.failed'].includes(
      event.type,
    );
    const kind = event.type.split('.')[0]!;
    const [x1, y1] = [xOf(sender), rows.get(from.seq)!];
    // What is lost stops on its way.
    const part = lost ? 2 / 3 : 1;
    const x2 = Math.round(x1 + (xOf(who) - x1) * part);
    const y2 = Math.round(y1 + (rows.get(event.seq)! - y1) * part);
    shapes.push(
      `<path class="arrow ${lost ? 'lost' : kind}" data-to="${event.seq}" ` +
        `marker-end="url(#${lost ? 'lost' : kind})" d="M${x1} ${y1}L${x2} ${y2}"/>`,
    );
  }

  function lostRequest(from: TraceEvent, to: TraceEvent): string {
    const [y1, y2] = [rows.get(from.seq)!, rows.get(to.seq)!];
    const x = xOf(from.node ?? '');
    // Without a server lane there is nothing to point at.
    const side = lanes.includes(SERVER) ? xOf(SERVER) - x : width;
    const middle = `${Math.round(x + (side * 2) / 3)} ${(y1 + y2) / 2}`;
    return (
      `<path class="arrow lost" data-to="${to.seq}" marker-mid="url(#lost)" ` +
      `d="M${x} ${y1}L${middle}L${x} ${y2}"/>`
    );
  }

  for (const { event, who } of lines) {
    if (!who) continue;
    shapes.push(
      `<circle class="${isFaulty(events, event) ? 'fault' : ''}" data-seq="${event.seq}" ` +
        `cx="${xOf(who)}" cy="${rows.get(event.seq)!}" r="4"/>`,
    );
  }
  const tip = (id: string) =>
    `<marker id="${id}" class="${id}" viewBox="0 0 10 10" refX="14" refY="5" markerWidth="8" ` +
    `markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L10 5L0 10z"/></marker>`;
  return (
    `<svg width="${lanes.length * width}" height="${height}" aria-hidden="true"><defs>` +
    ['message', 'event', 'request'].map(tip).join('') +
    `<marker id="lost" class="lost" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="12" ` +
    `markerHeight="12" markerUnits="userSpaceOnUse"><path d="M1 1L9 9M9 1L1 9"/></marker>` +
    `</defs>${shapes.join('')}</svg>`
  );
}

/** The nearest earlier event that sent something. */
function departureOf(events: readonly TraceEvent[], event: TraceEvent): TraceEvent | undefined {
  let cause = causeOf(events, event);
  while (cause && !DEPARTURES.includes(cause.type)) cause = causeOf(events, cause);
  return cause;
}

function causeOf(events: readonly TraceEvent[], { cause }: TraceEvent): TraceEvent | undefined {
  return cause === undefined ? undefined : events[cause];
}

/** JSON that cannot end the script element it is in. */
function embed(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function escape(text: string): string {
  const names: Record<string, string> = {
    '&': 'amp',
    '<': 'lt',
    '>': 'gt',
    '"': 'quot',
    "'": '#39',
  };
  return text.replace(/[&<>"']/g, (character) => `&${names[character]};`);
}
