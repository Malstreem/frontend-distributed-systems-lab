/** What the apps agree on. They share nothing else, apart from React. */
interface WindowEventMap {
  /** From the catalogue: put the product with this name in the cart. */
  'cart:add': CustomEvent<string>;
  /** From the cart: it is empty, and listens from now on. */
  'cart:ready': CustomEvent<null>;
}
