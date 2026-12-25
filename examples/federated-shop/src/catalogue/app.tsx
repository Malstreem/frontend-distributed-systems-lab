import { createRoot } from 'react-dom/client';

const PRODUCTS = ['Tea', 'Coffee', 'Cocoa'];
const variant = new URLSearchParams(location.search).get('variant') ?? 'resend';
const added: string[] = [];

const send = (name: string) => window.dispatchEvent(new CustomEvent('cart:add', { detail: name }));

function add(name: string) {
  added.push(name);
  send(name);
}

// In the variant `once` this is missing. It is broken: an item is lost if the cart has not
// loaded yet, because nobody hears the event.
if (variant === 'resend') window.addEventListener('cart:ready', () => added.forEach(send));

function Catalogue() {
  return PRODUCTS.map((name) => (
    <button key={name} onClick={() => add(name)}>
      Add {name}
    </button>
  ));
}

createRoot(document.querySelector('#catalogue')!).render(<Catalogue />);
