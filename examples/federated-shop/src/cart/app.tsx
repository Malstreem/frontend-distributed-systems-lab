import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

function Cart() {
  const [items, setItems] = useState<readonly string[]>([]);

  useEffect(() => {
    const receive = ({ detail: name }: CustomEvent<string>) => setItems((old) => [...old, name]);
    window.addEventListener('cart:add', receive);
    window.dispatchEvent(new CustomEvent('cart:ready'));
    return () => window.removeEventListener('cart:add', receive);
  }, []);

  return (
    <>
      <h2>Cart</h2>
      <ul>
        {items.map((name, i) => (
          <li key={i}>{name}</li>
        ))}
      </ul>
    </>
  );
}

createRoot(document.querySelector('#cart')!).render(<Cart />);
