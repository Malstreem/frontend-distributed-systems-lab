import { createOrderForm } from './orders.js';

const params = new URLSearchParams(location.search);
const customer = params.get('customer') ?? 'me';
const form = createOrderForm(params.get('variant') ?? 'remembered-key', customer);
const list = document.querySelector('ul')!;
const input = document.querySelector('input')!;

function show(item: string, order: Promise<number>): void {
  const row = document.createElement('li');
  row.textContent = `${item}: sending`;
  list.append(row);
  void order.then((number) => {
    row.textContent = `${item}: order ${number}`;
  });
}

document.querySelector('form')!.addEventListener('submit', (event) => {
  event.preventDefault();
  const item = input.value;
  input.value = '';
  show(item, form.place(item));
});

for (const { item, number } of form.resume()) show(item, number);
