const ANSWER_WITHIN_MS = 1000;
const TRY_AGAIN_AFTER_MS = 1000;

/** Places an order, however many attempts it takes. Resolves with its number. */
export type PlaceOrder = (item: string) => Promise<number>;

export interface OrderForm {
  readonly place: PlaceOrder;
  /** Sends the orders again that had no answer when the page went away. */
  resume(): { readonly item: string; readonly number: Promise<number> }[];
}

async function sendUntilAnswered(
  customer: string,
  item: string,
  headers: Record<string, string>,
): Promise<number> {
  for (;;) {
    try {
      const response = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ customer, item }),
        signal: AbortSignal.timeout(ANSWER_WITHIN_MS),
      });
      if (response.ok) return ((await response.json()) as { number: number }).number;
    } catch {
      // Either the order never arrived, or only the answer is missing. We cannot tell.
    }
    await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_AFTER_MS));
  }
}

/** Orders without an answer yet. They survive a crash. */
class Unfinished {
  readonly #name: string;

  constructor(customer: string) {
    this.#name = `unfinished orders of ${customer}`;
  }

  /** The items, by the key of their order. */
  all(): Record<string, string> {
    return JSON.parse(localStorage.getItem(this.#name) ?? '{}') as Record<string, string>;
  }

  add(key: string, item: string): void {
    this.#save({ ...this.all(), [key]: item });
  }

  remove(key: string): void {
    const others = Object.entries(this.all()).filter(([other]) => other !== key);
    this.#save(Object.fromEntries(others));
  }

  #save(orders: Record<string, string>): void {
    localStorage.setItem(this.#name, JSON.stringify(orders));
  }
}

/** Remembers each order until its answer comes. `send` gets the key it is remembered by. */
function remembering(
  customer: string,
  send: (item: string, key: string) => Promise<number>,
): OrderForm {
  const unfinished = new Unfinished(customer);
  const finish = async (item: string, key: string) => {
    const number = await send(item, key);
    unfinished.remove(key);
    return number;
  };
  return {
    place(item) {
      const key = crypto.randomUUID();
      unfinished.add(key, item);
      return finish(item, key);
    },
    resume: () =>
      Object.entries(unfinished.all()).map(([key, item]) => ({ item, number: finish(item, key) })),
  };
}

export function createOrderForm(variant: string, customer: string): OrderForm {
  const send = (item: string, key?: string) =>
    sendUntilAnswered(customer, item, key === undefined ? {} : { 'idempotency-key': key });
  const forgetting = (place: PlaceOrder): OrderForm => ({ place, resume: () => [] });

  switch (variant) {
    // Sends the same order again. Broken: if only the answer was lost or late, the server takes
    // it for a new order.
    case 'resend':
      return forgetting((item) => send(item));
    // Gives every order a key that all its attempts share, so the server knows it again. Broken
    // if the tab goes away: nobody sends the order again.
    case 'keyed':
      return forgetting((item) => send(item, crypto.randomUUID()));
    // Remembers unfinished orders, but not their keys. Broken: after a crash, the server takes
    // the order for a new one.
    case 'remembered':
      return remembering(customer, (item) => send(item, crypto.randomUUID()));
    // Remembers the key too, so the server knows the order again even after a crash.
    case 'remembered-key':
      return remembering(customer, send);
    default:
      throw new Error(`Unknown order variant: ${variant}`);
  }
}
