import webpack from 'webpack';

/** Used by both apps, but loaded once, from whichever app the page picks. */
const shared = Object.fromEntries(
  ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client'].map((name) => [
    name,
    { singleton: true },
  ]),
);

/** Each app is a build of its own, as if another team deployed it. */
const app = (name, entry, federation) => ({
  name,
  mode: 'production',
  entry,
  output: {
    path: `${import.meta.dirname}/dist/${name}`,
    publicPath: `/${name}/`,
    uniqueName: name,
    clean: true,
  },
  resolve: { extensions: ['.tsx', '.ts', '.js'] },
  module: {
    rules: [
      { test: /\.tsx?$/, loader: 'esbuild-loader', options: { target: 'es2022' } },
      { test: /\.html$/, type: 'asset/resource', generator: { filename: '../index.html' } },
    ],
  },
  plugins: [new webpack.container.ModuleFederationPlugin({ name, ...federation })],
});

const remote = (name) =>
  app(
    name,
    {},
    {
      filename: 'remoteEntry.js',
      // The name makes the file that holds only this app's code easy to find.
      exposes: { './app': { import: `./src/${name}/app.tsx`, name: `${name}-app` } },
      shared,
    },
  );

export default [
  app('shell', './src/shell/main.ts', {
    remotes: {
      catalogue: 'catalogue@/catalogue/remoteEntry.js',
      cart: 'cart@/cart/remoteEntry.js',
    },
  }),
  remote('catalogue'),
  remote('cart'),
];
