export interface Order {
  readonly customer: string;
  readonly item: string;
}

/** What the server knows. The tests use it too, with a new one for every run. */
export class OrderBook {
  readonly orders: Order[] = [];
  readonly #numbers = new Map<string, number>();

  /** Returns the number of the order. The same key always gives the same order. */
  place(order: Order, key?: string): number {
    const known = key === undefined ? undefined : this.#numbers.get(key);
    if (known !== undefined) return known;
    const number = this.orders.push(order);
    if (key !== undefined) this.#numbers.set(key, number);
    return number;
  }
}
