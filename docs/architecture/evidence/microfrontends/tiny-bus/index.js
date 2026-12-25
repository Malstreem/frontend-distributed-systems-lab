const l = new Set();
exports.on = (f) => l.add(f);
exports.emit = (d) => window.dispatchEvent(new CustomEvent('cart:add', { detail: d }));
