import type { NodeEffects } from '@frontquake/core/protocol';
import { expect, logged, openNode, runCase, type Cases, type Node } from './pages.js';
import { test } from './server.js';

type Watch = (name: string, xhr: XMLHttpRequest, log: (...values: unknown[]) => void) => void;
declare const watch: Watch;

/** Logs every event with what the app can see at that moment. */
const watchSource = `window.watch = (name, xhr, log) => {
  const types = ['readystatechange', 'loadstart', 'progress', 'load', 'error', 'abort', 'timeout', 'loadend'];
  for (const type of types) {
    xhr.addEventListener(type, (event) => {
      const size = event instanceof ProgressEvent ? [event.loaded, event.total, event.lengthComputable] : [];
      let body = xhr.response;
      if (typeof body === 'string') body = body.length;
      log(name, type, ...size, 'state', xhr.readyState, xhr.status, xhr.statusText, body, xhr.getResponseHeader('x-extra'));
    });
  }
};`;

const fetchCases: Cases = {
  'fetch: gives the answer': async (log) => {
    const response = await fetch('/json?q=1');
    log(response.status, response.ok, response.type, response.redirected, response.url.slice(-9));
    log(response.headers.get('x-extra'), response.bodyUsed, response instanceof Response);
    log(await response.json(), response.bodyUsed);
    await response.json().catch((error: Error) => log(error.name));
  },
  'fetch: treats an error status as an answer': async (log) => {
    const response = await fetch('/missing');
    log(response.ok, response.status, response.statusText, await response.text());
  },
  'fetch: follows redirects, unless told not to': async (log) => {
    const response = await fetch('/redirect');
    log(response.redirected, new URL(response.url).search, await response.text());
    const manual = await fetch('/redirect', { redirect: 'manual' });
    log(manual.type, manual.status);
    await fetch('/redirect', { redirect: 'error' }).catch((e: Error) => log(e.name, e.message));
  },
  'fetch: sends method, headers and body': async (log) => {
    const echo = async (init: RequestInit) => log(await (await fetch('/echo', init)).text());
    await echo({ method: 'post', body: 'text' });
    await echo({ method: 'PUT', body: '{}', headers: { 'content-type': 'a/b', 'x-mine': '1' } });
    await echo({ method: 'POST', body: new URLSearchParams({ a: '1' }) });
    await echo({ method: 'PATCH', body: new Blob(['blob'], { type: 'c/d' }) });
    const form = new FormData();
    form.append('a', '1');
    await echo({ method: 'POST', body: form });
  },
  'fetch: accepts URL and Request objects': async (log) => {
    const request = new Request('/echo', { method: 'POST', body: 'x' });
    const sending = fetch(request, { headers: { 'x-mine': '2' } });
    log(request.bodyUsed);
    log(await (await sending).text());
    log(await (await fetch(new URL('/text', location.href))).text());
  },
  'fetch: sends what the body was at the time of the call': async (log) => {
    const bytes = new Uint8Array([97, 98]);
    const sending = fetch('/echo', { method: 'POST', body: bytes });
    bytes[0] = 99;
    log(await (await sending).text());
  },
  'fetch: rejects invalid calls with the same errors': async (log) => {
    const attempt = (...args: unknown[]) =>
      (fetch as (...all: unknown[]) => Promise<Response>)(...args).catch((error: Error) =>
        log(error.name, error.message),
      );
    await attempt();
    await attempt('http://');
    await attempt('/text', { method: 'GET', body: 'no' });
    await attempt('/text', { method: 'a b' });
    log(fetch.name, fetch.length);
  },
  'fetch: rejects if there is no answer': async (log) => {
    await fetch('/broken').catch((error: Error) => log(error.name, error.message));
  },
  'fetch: tells about a broken body only when it is read': async (log) => {
    const response = await fetch('/cut');
    log(response.status);
    await response.text().catch((error: Error) => log(error.name));
  },
  'fetch: stops when aborted': async (log) => {
    const controller = new AbortController();
    const waiting = fetch('/slow?ms=500', { signal: controller.signal }).catch((error: Error) =>
      log('rejected', error.name, error.message),
    );
    controller.abort();
    log('aborted');
    await waiting;
    const why = new AbortController();
    const other = fetch(new Request('/slow?ms=500', { signal: why.signal }));
    why.abort('my reason');
    await other.catch((reason) => log(reason));
    await fetch('/text', { signal: AbortSignal.abort('before') }).catch((reason) => log(reason));
  },
  'fetch: stops at a time limit': async (log) => {
    const limit = AbortSignal.timeout(50);
    log(limit.aborted);
    await fetch('/slow?ms=400', { signal: limit }).catch((error: Error) =>
      log(error.name, error.message),
    );
    log(limit.aborted, await (await fetch('/text', { signal: AbortSignal.timeout(300) })).text());
    try {
      AbortSignal.timeout(-1);
    } catch (error) {
      log((error as Error).message);
    }
  },
  'fetch: reads large, slow and empty bodies': async (log) => {
    log((await (await fetch('/big')).blob()).size);
    log(await (await fetch('/halves')).text());
    const empty = await fetch('/empty');
    log(empty.status, empty.body, await empty.text());
    const response = await fetch('/text');
    log(await response.clone().text(), await response.text());
  },
  'fetch: reads data and blob URLs': async (log) => {
    log(await (await fetch('data:text/plain,hi')).text());
    const url = URL.createObjectURL(new Blob(['blob']));
    const reading = fetch(url);
    log(await (await reading).text());
  },
  'fetch: works when many run at once': async (log) => {
    const all = ['/text', '/json', '/missing', '/big'].map(async (path) => {
      const response = await fetch(path);
      return [path, response.status, (await response.text()).length];
    });
    log(await Promise.all(all));
  },
};

const xhrCases: Cases = {
  'XMLHttpRequest: goes through all states': (log) => {
    const xhr = new XMLHttpRequest();
    watch('text', xhr, log);
    log(xhr.readyState, xhr.status, xhr.response, xhr.responseURL);
    xhr.open('GET', '/text?q');
    xhr.send();
    log('sent', xhr.readyState, xhr.getAllResponseHeaders());
    xhr.addEventListener('loadend', () => {
      log(xhr.responseText, xhr.responseURL.slice(-7));
      log(xhr.getAllResponseHeaders().includes('x-extra: yes'));
    });
  },
  'XMLHttpRequest: calls handlers in the order of listeners': (log) => {
    const xhr = new XMLHttpRequest();
    xhr.onreadystatechange = () => log('onreadystatechange', xhr.readyState);
    xhr.addEventListener('load', () => log('first'));
    xhr.onload = function (event) {
      log('onload', this === xhr, event.target === xhr, event.type);
    };
    xhr.addEventListener('load', { handleEvent: () => log('object') });
    xhr.onloadend = () => log('onloadend');
    xhr.open('GET', '/text');
    xhr.send(null);
  },
  'XMLHttpRequest: converts the answer': (log) => {
    const get = (path: string, type: XMLHttpRequestResponseType, show: (r: never) => unknown) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', path);
      xhr.responseType = type;
      const read = () => {
        try {
          return xhr.responseText;
        } catch (error) {
          return (error as Error).name;
        }
      };
      log(xhr.response, read());
      return new Promise<void>((resolve) => {
        xhr.onload = () => {
          log(path, type, show(xhr.response as never), read());
          resolve();
        };
        xhr.send();
        log(xhr.response, read());
      });
    };
    return get('/json', 'json', (value) => value)
      .then(() => get('/text', 'json', (value) => value))
      .then(() => get('/text', 'arraybuffer', (b: ArrayBuffer) => b.byteLength))
      .then(() => get('/text', 'blob', (b: Blob) => [b.size, b.type]))
      .then(() => get('/xml', 'document', (d: Document) => d.documentElement.nodeName))
      .then(() => get('/xml', '', (value) => value));
  },
  'XMLHttpRequest: shows XML only at the end': (log) => {
    const xhr = new XMLHttpRequest();
    xhr.onreadystatechange = () => log(xhr.readyState, xhr.responseXML?.documentElement.nodeName);
    xhr.open('GET', '/xml');
    xhr.send();
  },
  'XMLHttpRequest: handles an empty answer and an error status': (log) => {
    for (const path of ['/empty', '/missing']) {
      const xhr = new XMLHttpRequest();
      if (path === '/empty') watch(path, xhr, log);
      else setTimeout(() => (watch(path, xhr, log), xhr.open('GET', path), xhr.send()), 100);
      if (path === '/missing') continue;
      xhr.open('GET', path);
      xhr.send();
    }
  },
  'XMLHttpRequest: reports a broken connection': (log) => {
    const xhr = new XMLHttpRequest();
    watch('broken', xhr, log);
    xhr.open('GET', '/broken');
    xhr.send();
    xhr.addEventListener('loadend', () => log(xhr.getAllResponseHeaders(), xhr.responseURL));
  },
  'XMLHttpRequest: can be aborted while waiting': (log) => {
    const xhr = new XMLHttpRequest();
    watch('aborted', xhr, log);
    xhr.open('GET', '/slow?ms=300');
    xhr.send();
    xhr.abort();
    log('after', xhr.readyState);
    xhr.abort();
    const idle = new XMLHttpRequest();
    watch('idle', idle, log);
    idle.abort();
    idle.open('GET', '/text');
    idle.abort();
    log('idle', idle.readyState);
  },
  'XMLHttpRequest: can be aborted by its own listener': (log) => {
    const xhr = new XMLHttpRequest();
    watch('own', xhr, log);
    xhr.addEventListener('readystatechange', () => {
      if (xhr.readyState === 2) xhr.abort();
    });
    xhr.open('GET', '/text');
    xhr.send();
  },
  'XMLHttpRequest: can be started again while it is aborted': (log) => {
    const xhr = new XMLHttpRequest();
    watch('restarted', xhr, log);
    xhr.onabort = () => {
      xhr.open('GET', '/json');
      xhr.send();
    };
    xhr.open('POST', '/slow?ms=300');
    xhr.send('body');
    xhr.abort();
    log('after', xhr.readyState);
  },
  'XMLHttpRequest: can be aborted when done': (log) => {
    const xhr = new XMLHttpRequest();
    xhr.onload = () => {
      xhr.abort();
      log(xhr.readyState, xhr.status, xhr.responseText);
    };
    xhr.onabort = () => log('never');
    xhr.open('GET', '/text');
    xhr.send();
  },
  'XMLHttpRequest: can be used again': (log) => {
    const xhr = new XMLHttpRequest();
    let left = 2;
    watch('again', xhr, log);
    xhr.addEventListener('loadend', () => {
      if (--left === 0) return;
      xhr.open('POST', '/echo');
      xhr.setRequestHeader('x-mine', 'second');
      xhr.send('body');
    });
    xhr.open('GET', '/text');
    xhr.send();
  },
  'XMLHttpRequest: can be started again by its own listener': async (log) => {
    const restart = (path: string) =>
      new Promise<void>((resolve) => {
        const xhr = new XMLHttpRequest();
        let isFirst = true;
        watch(path, xhr, log);
        xhr.addEventListener('readystatechange', () => {
          if (xhr.readyState !== 4 || !isFirst) return;
          isFirst = false;
          xhr.open('GET', '/json');
          xhr.send();
        });
        xhr.addEventListener('loadend', () => {
          if (xhr.readyState === 4) resolve();
        });
        xhr.open('GET', path);
        xhr.send();
      });
    await restart('/text');
    await restart('/broken');
  },
  'XMLHttpRequest: can be opened again while waiting': (log) => {
    const xhr = new XMLHttpRequest();
    watch('reopened', xhr, log);
    xhr.open('GET', '/slow?ms=200');
    xhr.send();
    xhr.open('GET', '/json');
    log(xhr.readyState);
    xhr.send();
  },
  'XMLHttpRequest: stops at its time limit': (log) => {
    const xhr = new XMLHttpRequest();
    watch('late', xhr, log);
    xhr.open('GET', '/slow?ms=400');
    xhr.timeout = 50;
    log(xhr.timeout);
    xhr.send();
    const quick = new XMLHttpRequest();
    quick.open('GET', '/text');
    quick.timeout = 300;
    quick.ontimeout = () => log('never');
    quick.send();
  },
  'XMLHttpRequest: sends headers and bodies': async (log) => {
    const echo = (method: string, body: XMLHttpRequestBodyInit | null, header?: string) =>
      new Promise<void>((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, '/echo');
        if (header) xhr.setRequestHeader('x-mine', header);
        xhr.onload = () => (log(xhr.responseText), resolve());
        xhr.send(body);
      });
    await echo('post', 'text', '1');
    await echo('PUT', new URLSearchParams({ a: '1' }));
    await echo('GET', 'ignored');
    await echo('POST', new Blob(['blob'], { type: 'c/d' }));
    const form = new FormData();
    form.append('a', '1');
    await echo('POST', form);
  },
  'XMLHttpRequest: sends what the body was at the time of the call': (log) => {
    const send = (body: XMLHttpRequestBodyInit) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/echo');
      xhr.send(body);
      return new Promise((resolve) => (xhr.onload = () => resolve(xhr.responseText)));
    };
    const bytes = new Uint8Array([97, 98]);
    const params = new URLSearchParams({ a: '1' });
    const form = new FormData();
    form.append('a', '1');
    const all = [send(bytes), send(bytes.buffer), send(params), send(form)];
    bytes[0] = 99;
    params.set('a', '2');
    form.set('a', '2');
    return Promise.all(all).then((texts) => log(texts));
  },
  'XMLHttpRequest: reports the upload': async (log) => {
    const send = (path: string, body: string | null, act?: (xhr: XMLHttpRequest) => void) =>
      new Promise<void>((resolve) => {
        const xhr = new XMLHttpRequest();
        for (const type of ['loadstart', 'load', 'error', 'abort', 'loadend'] as const) {
          xhr.upload.addEventListener(type, () => log(path, 'upload', type));
          xhr.addEventListener(type, () => log(path, type));
        }
        xhr.onloadend = () => resolve();
        xhr.open('POST', path);
        xhr.send(body);
        act?.(xhr);
      });
    await send('/echo', 'body');
    await send('/text', null);
    await send('/slow?ms=100', 'body', (xhr) => xhr.abort());
    const get = new XMLHttpRequest();
    get.upload.onloadstart = () => log('never');
    get.open('GET', '/text');
    get.send('ignored');
    log(new XMLHttpRequest().upload instanceof XMLHttpRequestUpload);
  },
  'XMLHttpRequest: refuses what comes too early or too late': (log) => {
    const attempt = (work: () => void) => {
      try {
        work();
        log('fine');
      } catch (error) {
        log((error as Error).name, (error as Error).message);
      }
    };
    const xhr = new XMLHttpRequest();
    attempt(() => xhr.send());
    attempt(() => xhr.setRequestHeader('a', 'b'));
    attempt(() => (xhr.open as (...args: unknown[]) => void)('GET'));
    attempt(() => xhr.open('a b', '/text'));
    attempt(() => xhr.open('GET', 'http://'));
    xhr.open('GET', '/text');
    xhr.send();
    attempt(() => xhr.send());
    attempt(() => xhr.setRequestHeader('a', 'b'));
    attempt(() => ((xhr as { responseType: string }).responseType = 'json'));
  },
  'XMLHttpRequest: looks like the original': (log) => {
    const xhr = new XMLHttpRequest();
    log(XMLHttpRequest.name, String(xhr), xhr instanceof XMLHttpRequest, XMLHttpRequest.DONE);
    log(xhr.DONE, xhr instanceof EventTarget, xhr.upload === xhr.upload, 'onload' in xhr);
    log(Object.keys(xhr));
    class Special extends XMLHttpRequest {
      twice = 2;
    }
    const special = new Special();
    special.onload = () => log(special.responseText, special.twice);
    special.open('GET', '/text');
    special.send();
  },
};

/** Sends, answers and fires in the order the coordinator would. `ms` in a URL is the delay. */
async function runAll({ runtime }: Node): Promise<void> {
  interface Entry {
    readonly due: number;
    readonly id: string;
    readonly how: 'send' | 'answer' | 'fail' | 'fire';
  }
  const queue: Entry[] = [];
  const delays = new Map<string, number>();
  let now = 0;
  const drop = (id: string) => queue.splice(0, queue.length, ...queue.filter((e) => e.id !== id));
  const apply = (effects: NodeEffects) => {
    for (const action of effects) {
      expect(action.stray).toBeUndefined();
      if (action.type === 'request') {
        const { id, url } = action.request;
        delays.set(id, Number(/ms=(\d+)/.exec(url)?.[1] ?? 0));
        queue.push({ due: now, id, how: 'send' });
      } else if (action.type === 'request-handled') {
        const how = action.status === null ? 'fail' : 'answer';
        queue.push({ due: now + delays.get(action.request)!, id: action.request, how });
      } else if (action.type === 'timer-set') {
        queue.push({ due: now + action.timer.delayMs, id: action.timer.id, how: 'fire' });
      } else if (action.type === 'request-abort') drop(action.request);
      else if (action.type === 'timer-clear') drop(action.timer);
      else throw new Error(`Unexpected action: ${JSON.stringify(action)}`);
    }
  };
  let step = 1;
  apply(await runtime.endStep(step));
  while (queue.length > 0) {
    expect(step).toBeLessThan(100);
    queue.sort((a, b) => a.due - b.due);
    const { due, id, how } = queue.shift()!;
    now = due;
    apply(await runtime[how](++step, id, now));
  }
}

for (const [name, code] of Object.entries({ ...fetchCases, ...xhrCases })) {
  test(name, async ({ context, server }) => {
    const native = await context.newPage();
    await native.goto(server.origin);
    await native.evaluate(watchSource);
    await runCase(native, code);
    await native.waitForTimeout(800);
    const expected = await logged(native);
    await native.close();
    expect(expected).not.toEqual([]);
    const seen = server.seen.splice(0);

    const node = await openNode(context, 'a', { network: {} }, server.origin);
    await node.page.evaluate(watchSource);
    await node.runtime.endStep(0);
    await node.runtime.beginStep(1, 0);
    await runCase(node.page, code);
    await runAll(node);
    expect(await logged(node.page)).toEqual(expected);
    // What the app aborts before it is sent never reaches the server here.
    for (const request of server.seen) expect(seen).toContain(request);
  });
}
