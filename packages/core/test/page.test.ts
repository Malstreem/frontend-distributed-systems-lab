import { describe, expect, it } from 'vitest';
import {
  delay,
  drop,
  formatHtmlReport,
  runExperiment,
  type Experiment,
  type Json,
  type PlannedOp,
} from '../src/index.js';
import { createMemoryHost, type MemoryApp, type MemoryNodeContext } from '../src/testing.js';

const op = (atMs: number, node: string, name: string, args?: Json): PlannedOp => ({
  atMs,
  node,
  op: name,
  ...(args !== undefined && { args }),
});

/** Posts to a server and tells the other tab. */
const app = ({ open, request, emit, listen }: MemoryNodeContext): MemoryApp => {
  const seen: Json[] = [];
  const channel = open('shop', (item) => void seen.push(item));
  listen('hello', () => {});
  const post = { method: 'POST', url: 'http://shop.test/items' };
  return {
    ops: {
      say: (item) => channel.post(item),
      buy: () =>
        void request(
          post,
          () => {},
          () => {},
        ),
      emit: () => emit('hello', 1),
    },
    observe: () => [...seen],
  };
};

const page = async (
  plan: readonly PlannedOp[],
  overrides: Partial<Experiment> = {},
  hasServer = true,
) => {
  const experiment = {
    name: 'shop',
    seed: 1,
    nodes: ['a', 'b'],
    workload: () => plan,
    faults: [],
    invariants: [],
    ...overrides,
  };
  let orders = 0;
  const server = {
    server: () => {
      orders++;
      return { status: 201 };
    },
    observeServer: () => orders,
  };
  const result = await runExperiment(
    experiment,
    createMemoryHost(app, undefined, hasServer ? server : {}),
  );
  const html = formatHtmlReport(result, { traceFile: 'out.jsonl' });
  const data = JSON.parse(/id="data">(.*?)<\/script>/s.exec(html)![1]!) as {
    rows: number[];
    lanes: string[];
    events: Json[];
  };
  const y = (seq: number) => data.rows.indexOf(seq) * 26 + 13;
  const seqOf = (type: string, nth = 0) =>
    result.trace.events.filter((event) => event.type === type)[nth]!.seq;
  const arrows = [...html.matchAll(/class="arrow (\w+)" data-to="(\d+)".*? d="([^"]+)"/g)].map(
    ([, kind, to, path]) => ({ kind, to: Number(to), path }),
  );
  return { html, data, y, seqOf, arrows, result };
};

const always = drop({ probability: 1 });
const lose = (leg: 'request' | 'response') => ({
  network: { faults: [{ policy: always, match: { leg } }] },
});

describe('the HTML report', () => {
  it('has a lane for each tab and the server, and a row for each step', async () => {
    const { html, data, result } = await page([op(5, 'a', 'say', 'hi')]);
    expect(data.lanes).toEqual(['a', 'b', 'server']);
    expect(html.match(/<li><button/g)).toHaveLength(data.rows.length);
    expect(html.match(/<circle/g)).toHaveLength(data.rows.length - 1);
    expect(data.events).toEqual(result.trace.events);
    expect(html).toContain('<b>a</b> does say &quot;hi&quot;');
    expect(html).toContain(`Trace ${result.trace.hash}  out.jsonl`);
    // A time is only shown when it changes.
    expect(html.match(/<time>0ms/g)).toHaveLength(1);
    expect((await page([], {}, false)).data.lanes).toEqual(['a', 'b']);
  });

  it('draws an arrow from where something is sent to where it arrives', async () => {
    const { arrows, y, seqOf } = await page([
      op(5, 'a', 'say', 'hi'),
      op(6, 'b', 'buy'),
      op(7, 'a', 'emit'),
    ]);
    const [sent, received] = [seqOf('message.sent'), seqOf('message.received')];
    const [asked, handled] = [seqOf('request.sent'), seqOf('request.handled')];
    const answered = seqOf('request.answered');
    expect(arrows).toEqual([
      { kind: 'message', to: received, path: `M40 ${y(sent)}L120 ${y(received)}` },
      { kind: 'request', to: handled, path: `M120 ${y(asked)}L200 ${y(handled)}` },
      { kind: 'request', to: answered, path: `M200 ${y(handled)}L120 ${y(answered)}` },
      // One app hears its own event, which needs no arrow. Tabs do not share events.
    ]);
  });

  it('stops what is lost on its way', async () => {
    const message = await page([op(5, 'a', 'say', 'hi')], { faults: [{ policy: always }] });
    const [from, to] = [message.seqOf('message.sent'), message.seqOf('message.dropped')];
    const x = 93;
    const y = Math.round(message.y(from) + ((message.y(to) - message.y(from)) * 2) / 3);
    expect(message.arrows).toEqual([
      { kind: 'lost', to, path: `M40 ${message.y(from)}L${x} ${y}` },
    ]);

    const request = await page([op(5, 'b', 'buy')], lose('request'));
    expect(request.arrows).toEqual([
      {
        kind: 'lost',
        to: request.seqOf('request.failed'),
        path: expect.stringMatching(/^M120 \d+L173 [\d.]+L120 \d+$/),
      },
    ]);
    // The answer comes from the server.
    const answer = await page([op(5, 'b', 'buy')], lose('response'));
    expect(answer.arrows.map(({ kind }) => kind)).toEqual(['request', 'lost']);
    expect(answer.arrows[1]!.path).toMatch(/^M200 /);
  });

  it('shows when a tab is open', async () => {
    const { html, y, seqOf } = await page([
      op(1, 'a', 'reload'),
      op(2, 'a', 'close'),
      op(3, 'a', 'open'),
    ]);
    const lives = [...html.matchAll(/class="life" d="([^"]+)"/g)].map(([, path]) => path);
    const end = html.match(/<li>/g)!.length * 26;
    expect(lives).toEqual([
      `M40 ${y(seqOf('node.registered'))}V${y(seqOf('node.closed', 1))}`,
      `M40 ${y(seqOf('node.opened', 1))}V${end}`,
      `M120 ${y(seqOf('node.registered', 1))}V${end}`,
      `M200 0V${end}`,
    ]);
  });

  it('marks faults and broken rules', async () => {
    const { html } = await page([op(5, 'a', 'buy')], {
      network: { faults: [{ policy: delay({ minMs: 9, maxMs: 9 }), match: { leg: 'request' } }] },
      invariants: [{ name: 'never', when: 'final', check: () => 'no' }],
    });
    // The server changes because of the late request, but nothing went wrong there.
    expect(html.match(/<button[^>]*class="fault"/g)).toHaveLength(1);
    expect(html).toMatch(/class="fault"[^>]*><time>14ms<\/time><span><b>server<\/b> answers POST/);
    expect(html.match(/<button[^>]*class="broken"/g)).toHaveLength(1);
    expect(html).toContain('<li><b>never</b> no</li>');
  });

  it('shows text of the app as text', async () => {
    const evil = `</script><script>alert(1)</script><img src=x onerror='a'>&"`;
    const { html, data } = await page([op(5, 'a', 'say', evil)], {
      name: evil,
      nodes: ['a', evil],
      invariants: [{ name: evil, when: 'final', check: () => evil }],
    });
    expect(html.match(/<\/?script/g)).toHaveLength(4);
    expect(html).not.toContain('<img');
    expect(data.lanes).toContain(evil);
  });

  it('works for a run that never started', async () => {
    const { html } = await page([], { nodes: [] });
    expect(html).toContain('class="verdict errored"');
    expect(html).toContain('<ul class="problems"><li>');
  });
});
