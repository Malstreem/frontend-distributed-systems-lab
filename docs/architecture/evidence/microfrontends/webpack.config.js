const { ModuleFederationPlugin } = require('webpack').container;
const path = require('path');
const shared = {
  react: { singleton: true },
  'tiny-bus': { singleton: true },
  'react-dom': { singleton: true },
  'react-dom/client': { singleton: true },
};
const one = (variant, mode, devtool) => (name, entry, opts) => ({
  name: variant + name,
  mode,
  devtool,
  target: 'web',
  entry,
  cache: false,
  output: {
    path: path.resolve(__dirname, 'out', variant, name),
    publicPath: `/${variant}/${name}/`,
    uniqueName: name,
  },
  plugins: [new ModuleFederationPlugin({ name, shared, ...opts })],
  performance: { hints: false },
});
module.exports = [
  ['prod', 'production', false],
  ['eval', 'development', 'eval'],
].flatMap(([v, m, d]) => {
  const c = one(v, m, d);
  return [
    c('shell', './src/shell.js', {
      remotes: {
        catalogue: `catalogue@/${v}/catalogue/remoteEntry.js`,
        cart: `cart@/${v}/cart/remoteEntry.js`,
      },
    }),
    c(
      'catalogue',
      {},
      {
        filename: 'remoteEntry.js',
        exposes: { './app': { import: './src/catalogue.js', name: 'catalogue-app' } },
      },
    ),
    c(
      'cart',
      {},
      {
        filename: 'remoteEntry.js',
        exposes: { './app': { import: './src/cart.js', name: 'cart-app' } },
      },
    ),
  ];
});
