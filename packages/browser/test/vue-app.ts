import { createApp, h, ref } from 'vue';

/** Two nested elements that both react to a click. */
createApp({
  setup() {
    const [outer, inner] = [ref(0), ref(0)];
    return () =>
      h('div', { onClick: () => outer.value++ }, [
        h('button', { onClick: () => inner.value++ }, 'Go'),
        h('output', `${inner.value} ${outer.value}`),
      ]);
  },
}).mount('#root');
