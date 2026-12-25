import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { test as base } from './pages.js';

export interface Server {
  readonly origin: string;
  /** Requests for anything but the page itself, as `METHOD path`. */
  readonly seen: string[];
  /** What `/echo` answered. */
  readonly echoed: string[];
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  echoed: string[],
): Promise<void> {
  const { pathname, searchParams } = new URL(request.url!, 'http://localhost');
  const send = (body: string, type = 'text/plain', status = 200) =>
    response.writeHead(status, { 'content-type': type, 'x-extra': 'yes' }).end(body);
  switch (pathname) {
    case '/':
      return void send('<!doctype html><title>test</title>', 'text/html');
    case '/json':
      return void send('{"a":[1]}', 'application/json');
    case '/xml':
      return void send('<a><b/></a>', 'text/xml');
    case '/missing':
      return void send('gone', 'text/plain', 404);
    case '/empty':
      return void response.writeHead(204).end();
    case '/redirect':
      return void response.writeHead(302, { location: '/text?after' }).end();
    case '/slow':
      await sleep(Number(searchParams.get('ms')));
      return void send('slow');
    case '/big':
      return void send('x'.repeat(3_000_000));
    case '/halves':
      response.writeHead(200, { 'content-type': 'text/plain' }).write('one');
      await sleep(60);
      return void response.end('two');
    case '/broken':
      return void response.destroy();
    case '/cut':
      response.writeHead(200, { 'content-length': '100' }).write('half');
      await sleep(30);
      return void response.destroy();
    case '/stream':
      response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n');
      return;
    case '/echo': {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { 'content-type': type = 'none', 'x-mine': mine = 'none' } = request.headers;
      // The boundary of a form is random.
      const text = `${type}|${mine}|${body}`.replace(/-{4,}\w+/g, 'boundary');
      echoed.push(`${request.method}|${text}`);
      return void send(`${request.method}|${text}`);
    }
    default:
      return void send('text');
  }
}

/** A real server, since mocks cannot redirect or break off halfway. */
export const test = base.extend<{ server: Server }>({
  // Playwright requires this pattern.
  // eslint-disable-next-line no-empty-pattern
  server: async ({}, use) => {
    const seen: string[] = [];
    const echoed: string[] = [];
    const server = createServer((request, response) => {
      if (request.url !== '/') seen.push(`${request.method} ${request.url}`);
      void handle(request, response, echoed);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await use({ origin: `http://127.0.0.1:${port}`, seen, echoed });
    server.closeAllConnections();
    server.close();
  },
});
