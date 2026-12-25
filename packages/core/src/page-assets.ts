/** The style and the script of the HTML report. The script is text here, because core has no DOM. */

export const STYLE = `
:root {
  color-scheme: light dark;
  --paper: light-dark(#fff, #16181d); --ink: light-dark(#1d2129, #e4e7ec);
  --soft: light-dark(#5d6675, #98a1b0); --line: light-dark(#dde1e8, #333843);
  --hover: light-dark(#f2f4f8, #20242c); --pick: light-dark(#dfe9ff, #263556);
  --message: light-dark(#2563c9, #7aa8ff); --request: light-dark(#7a3fc0, #c29bff);
  --event: light-dark(#0c7c73, #4fc7bc); --lost: light-dark(#c62f2f, #ff8080);
  --fault: light-dark(#a35c00, #f0b04f); --broken: light-dark(#fde8e8, #45201f);
}
* { box-sizing: border-box }
body { margin: 0; background: var(--paper); color: var(--ink); font: 14px/1.5 system-ui, sans-serif }
header { padding: 20px 24px 12px; border-bottom: 1px solid var(--line) }
h1 { margin: 0; font-size: 20px; overflow-wrap: anywhere }
h1 small, summary { color: var(--soft); font-weight: 400; font-size: 14px }
summary { cursor: pointer }
.verdict { padding: 2px 8px; border-radius: 4px; background: var(--broken); color: var(--lost); font-size: 14px }
.verdict.passed { background: none; color: var(--event) }
.verdict.inconclusive { background: none; color: var(--fault); outline: 1px solid }
header p { margin: 8px 0 0; color: var(--soft) }
header .fault { color: var(--fault) }
header .lost { color: var(--lost) }
.problems { margin: 10px 0; padding: 0; list-style: none; overflow-wrap: anywhere }
pre { margin: 8px 0; font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere }
main { display: grid; grid-template-columns: minmax(0, 1fr) clamp(260px, 28%, 420px); align-items: start }
section { padding-bottom: 40vh; min-width: 0; overflow-x: clip }
.lanes { position: sticky; top: 0; z-index: 1; display: flex; padding-left: var(--time); background: var(--paper); border-bottom: 1px solid var(--line) }
.lanes span { width: var(--lane); flex: none; padding: 8px 4px; text-align: center; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
.story { position: relative }
.story svg { position: absolute; left: var(--time); top: 0; pointer-events: none; overflow: visible }
ol { margin: 0; padding: 0; list-style: none }
.story button { display: flex; width: 100%; height: var(--row); padding: 0 16px 0 0; border: 0; background: none; color: inherit; font: inherit; line-height: var(--row); text-align: left; cursor: pointer; scroll-margin: 60px 0 40px }
.story button:hover { background: var(--hover) }
.story button.why { background: var(--hover) }
.story button.broken { background: var(--broken); color: var(--lost); font-weight: 600 }
.story button[aria-current] { background: var(--pick) }
.story button.broken[aria-current] { box-shadow: inset 4px 0 var(--lost) }
.story button.fault span { color: var(--fault) }
.story button.phase span { color: var(--soft); font-style: italic }
.story time { width: var(--time); flex: none; padding-right: 12px; text-align: right; color: var(--soft); font-variant-numeric: tabular-nums }
.story button span { margin-left: calc(var(--lanes) + 12px); overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
:focus-visible { outline: 2px solid var(--message); outline-offset: -2px }
.life { stroke: var(--line); stroke-width: 2 }
circle { fill: var(--soft); stroke: var(--paper) }
circle.fault { fill: var(--fault) }
circle.why { stroke: var(--ink); stroke-width: 2 }
.arrow { fill: none; stroke-width: 1.5; opacity: .5 }
.arrow.why { stroke-width: 3; opacity: 1 }
.arrow.message { stroke: var(--message) } marker.message { fill: var(--message) }
.arrow.request { stroke: var(--request) } marker.request { fill: var(--request) }
.arrow.event { stroke: var(--event) } marker.event { fill: var(--event) }
.arrow.lost { stroke: var(--lost); stroke-dasharray: 5 4 } marker.lost { stroke: var(--lost); stroke-width: 2 }
aside { position: sticky; top: 0; max-height: 100vh; overflow: auto; padding: 12px 20px 24px; border-left: 1px solid var(--line) }
aside h2 { margin: 0; font-size: 15px; overflow-wrap: anywhere }
aside h3 { margin: 18px 0 4px; font-size: 13px; color: var(--soft) }
aside p { margin: 2px 0; color: var(--soft) }
aside button { display: block; width: 100%; padding: 2px 0; border: 0; background: none; color: var(--message); font: inherit; text-align: left; cursor: pointer; overflow-wrap: anywhere }
aside button:hover { text-decoration: underline }
@media (max-width: 900px) {
  main { grid-template-columns: minmax(0, 1fr) }
  aside { top: auto; bottom: 0; z-index: 2; max-height: 40vh; background: var(--paper); border: 0; border-top: 1px solid var(--line) }
}
`;

export const SCRIPT = `
const { events, lanes, texts, rows } = JSON.parse(document.getElementById('data').textContent);
const panel = document.querySelector('aside');
const all = (selector) => [...document.querySelectorAll(selector)];
const buttons = all('.story button');
const textOf = new Map(rows.map((seq, i) => [seq, texts[i]]));
const whoOf = (event) => event.type === 'request.handled' || event.type === 'server.changed' ? 'server' : event.node;
const nameOf = (event) => [whoOf(event), textOf.get(event.seq)].filter(Boolean).join(' ');

const add = (tag, text, parent = panel) => {
  const element = document.createElement(tag);
  element.textContent = text;
  parent.append(element);
  return element;
};

const reasonsFor = (event) => {
  const reasons = [];
  for (let at = event.cause; at !== undefined; at = events[at].cause) reasons.unshift(events[at]);
  return reasons;
};

/** What each one had right after this event. */
const statesAt = (seq) => {
  const states = new Map();
  for (const event of events.slice(0, seq + 1)) {
    if (event.type === 'state.changed') states.set(event.node, event.data.state);
    if (event.type === 'server.changed') states.set('the server', event.data.state);
    if (event.type === 'node.closed') states.delete(event.node);
  }
  const order = [...lanes, 'the server'];
  return [...states].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b));
};

const pick = (seq, block) => {
  const event = events[seq];
  const reasons = reasonsFor(event).filter((reason) => textOf.has(reason.seq));
  const why = new Set([seq, ...reasons.map((reason) => reason.seq)]);
  for (const button of buttons) {
    const isPicked = Number(button.dataset.seq) === seq;
    button.toggleAttribute('aria-current', isPicked);
    button.tabIndex = isPicked ? 0 : -1;
    if (isPicked && block) button.scrollIntoView({ block });
  }
  for (const part of all('.story [data-seq], .story [data-to]')) {
    part.classList.toggle('why', why.has(Number(part.dataset.seq ?? part.dataset.to)));
  }

  panel.replaceChildren();
  add('h2', nameOf(event));
  add('p', 'Event #' + seq + ' at ' + event.atMs + 'ms');
  if (reasons.length > 0) {
    add('h3', 'What led to this');
    for (const reason of reasons) {
      add('button', reason.atMs + 'ms ' + nameOf(reason)).onclick = () => pick(reason.seq, 'nearest');
    }
  }
  const states = statesAt(seq);
  if (states.length > 0) add('h3', 'What everyone had at this moment');
  for (const [who, state] of states) add('pre', who + ': ' + JSON.stringify(state, null, 2));
  add('h3', 'Recorded as ' + event.type);
  add('pre', JSON.stringify(event.data, null, 2));
};

document.querySelector('ol').onclick = ({ target }) => {
  const button = target.closest('button');
  if (button) pick(Number(button.dataset.seq));
};
document.querySelector('ol').onkeydown = (press) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[press.key];
  const next = step && buttons[buttons.indexOf(document.activeElement) + step];
  if (!next) return;
  press.preventDefault();
  pick(Number(next.dataset.seq));
  next.focus();
};
const start = document.querySelector('.broken') ?? buttons[buttons.length - 1];
if (start) pick(Number(start.dataset.seq), 'nearest');
`;
