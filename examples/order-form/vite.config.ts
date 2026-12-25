import { text } from 'node:stream/consumers';
import { defineConfig, type Connect } from 'vite';
import { OrderBook, type Order } from './server/order-book.js';

/** Serves the API, so that the form also works by hand. */
function serveOrders({ middlewares }: { middlewares: Connect.Server }): void {
  const book = new OrderBook();
  middlewares.use('/api/orders', (request, response, next) => {
    if (request.method !== 'POST') return next();
    text(request)
      .then((body) => {
        const key = request.headers['idempotency-key'] as string | undefined;
        const number = book.place(JSON.parse(body) as Order, key);
        response.writeHead(201, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ number }));
      })
      .catch(next);
  });
}

export default defineConfig({
  plugins: [{ name: 'orders', configureServer: serveOrders, configurePreviewServer: serveOrders }],
});
