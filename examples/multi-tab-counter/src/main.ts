import { createCounter } from './counters.js';

const params = new URLSearchParams(location.search);
const counter = createCounter(
  params.get('variant') ?? 'gcounter',
  params.get('tab') ?? crypto.randomUUID(),
);
const channel = new BroadcastChannel('counter');
const total = document.querySelector('output')!;

const render = () => {
  total.textContent = String(counter.total);
};

channel.onmessage = ({ data }) => {
  counter.receive(data);
  render();
};
document.querySelector('#increment')!.addEventListener('click', () => {
  channel.postMessage(counter.increment());
  render();
});
document.querySelector('#sync')!.addEventListener('click', () => {
  if (counter.sync) channel.postMessage(counter.sync());
});
