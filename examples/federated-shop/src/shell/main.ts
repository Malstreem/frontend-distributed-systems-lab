import './index.html';

// Both load at once, so the network decides which app is there first.
void import('catalogue/app');
void import('cart/app');
