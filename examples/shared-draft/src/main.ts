import { createDraft } from './drafts.js';

const SAVE_AFTER_MS = 300;
const RESEND_EVERY_MS = 2000;

const params = new URLSearchParams(location.search);
const variant = params.get('variant') ?? 'merged';
const draft = createDraft(variant, params.get('tab') ?? crypto.randomUUID());
const channel = new BroadcastChannel('draft');
const list = document.querySelector('ol')!;
const input = document.querySelector('input')!;

const render = () => {
  list.replaceChildren(
    ...draft.lines.map((text) => {
      const item = document.createElement('li');
      item.textContent = text;
      return item;
    }),
  );
};
const save = () => channel.postMessage(draft.save());

let pause: ReturnType<typeof setTimeout> | undefined;
document.querySelector('form')!.addEventListener('submit', (event) => {
  event.preventDefault();
  draft.add(input.value);
  input.value = '';
  render();
  // Save once the writer pauses, not after every line.
  clearTimeout(pause);
  pause = setTimeout(save, SAVE_AFTER_MS);
});
channel.onmessage = ({ data }) => {
  draft.receive(data);
  render();
};
// Makes up for lost messages. Only safe when receiving an old draft does no harm.
if (variant === 'merged') setInterval(save, RESEND_EVERY_MS);
