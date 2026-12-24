import { startTransition, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';

const channel = new BroadcastChannel('c');

/** Shows the latest ping and acknowledges it from an effect, two renders later. */
function App() {
  const [ping, setPing] = useState(0);
  const [shown, setShown] = useState(0);
  const sent = useRef(0);

  useEffect(() => {
    channel.onmessage = ({ data }) => {
      if (data.ping) startTransition(() => setPing(data.ping));
    };
  }, []);
  useEffect(() => setShown(ping), [ping]);
  useEffect(() => {
    if (shown > 0) channel.postMessage({ ack: shown });
  }, [shown]);

  return (
    <>
      <button onClick={() => channel.postMessage({ ping: ++sent.current })}>Ping</button>
      <output>{shown}</output>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
