import { createPlaceOrder } from './orders.js';

const params = new URLSearchParams(location.search);
const placeOrder = createPlaceOrder(params.get('variant') ?? 'keyed');
const customer = params.get('customer') ?? 'me';
const list = document.querySelector('ul')!;
const input = document.querySelector('input')!;

document.querySelector('form')!.addEventListener('submit', (event) => {
  event.preventDefault();
  const item = input.value;
  input.value = '';
  const row = document.createElement('li');
  row.textContent = `${item}: sending`;
  list.append(row);
  void placeOrder(customer, item).then((number) => {
    row.textContent = `${item}: order ${number}`;
  });
});
