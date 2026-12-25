import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { emit as busEmit } from 'tiny-bus';
window.catalogueBus = () => {
  const run = () => busEmit('shared bus called by catalogue');
  run();
};
const emit = (via) => window.dispatchEvent(new CustomEvent('cart:add', { detail: via }));
function App() {
  const [n, set] = useState(0);
  useEffect(() => {
    if (n) emit('effect');
  }, [n]);
  return React.createElement(
    'button',
    {
      id: 'add',
      onClick: async () => {
        emit('click');
        set((x) => x + 1);
        await null;
        emit('after await');
        setTimeout(() => emit('timer'));
        fetch('/')
          .then((r) => r.text())
          .then(() => emit('fetch'));
      },
    },
    'Add',
  );
}
createRoot(document.body.appendChild(document.createElement('div'))).render(
  React.createElement(App),
);
