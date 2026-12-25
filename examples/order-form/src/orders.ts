const ANSWER_WITHIN_MS = 1000;
const TRY_AGAIN_AFTER_MS = 1000;

/** Places an order, however many attempts it takes. Resolves with its number. */
export type PlaceOrder = (customer: string, item: string) => Promise<number>;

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

/**
 * Sends the same order again. Broken: if only the answer was lost or late, the server takes it
 * for a new order.
 */
const resend: PlaceOrder = (customer, item) => sendUntilAnswered(customer, item, {});

/** Gives every order a key that all its attempts share, so the server knows it again. */
const keyed: PlaceOrder = (customer, item) =>
  sendUntilAnswered(customer, item, { 'idempotency-key': crypto.randomUUID() });

export function createPlaceOrder(variant: string): PlaceOrder {
  switch (variant) {
    case 'resend':
      return resend;
    case 'keyed':
      return keyed;
    default:
      throw new Error(`Unknown order variant: ${variant}`);
  }
}
