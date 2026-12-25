import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { emit as busEmit } from 'tiny-bus';
window.cartBus = () => {
  const run = () => busEmit('shared bus called by cart');
  run();
};
function Cart() {
  const [n, set] = useState(0);
  useEffect(() => {
    const f = async (e) => {
      set((x) => x + 1);
      if (e.detail === 'click') {
        window.dispatchEvent(new CustomEvent('cart:changed', { detail: 'listener' }));
        await null;
        window.dispatchEvent(new CustomEvent('cart:changed', { detail: 'listener after await' }));
      }
    };
    window.addEventListener('cart:add', f);
    return () => window.removeEventListener('cart:add', f);
  }, []);
  return React.createElement('output', { id: 'cart' }, n);
}
createRoot(document.body.appendChild(document.createElement('div'))).render(
  React.createElement(Cart),
);
