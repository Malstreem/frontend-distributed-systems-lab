import 'react';
import 'react-dom/client';
window.go = { catalogue: () => import('catalogue/app'), cart: () => import('cart/app') };
if (location.search.includes('auto')) {
  window.go.catalogue();
  window.go.cart();
}
