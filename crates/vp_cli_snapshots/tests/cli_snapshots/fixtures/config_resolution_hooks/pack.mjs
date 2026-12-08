import { lazyPlugins } from 'vite-plus';

import { pack } from './settings.mjs';

export default {
  pack: {
    ...pack,
    plugins: [
      {
        name: 'pack-transform',
        transform(code) {
          return code.replace('fixture', 'packed');
        },
      },
      ...lazyPlugins(() => {
        console.log('Creating the pack transform');
        return [
          {
            name: 'lazy-pack-transform',
            transform(code) {
              return code + '\nexport const fromLazyPack = true;';
            },
          },
        ];
      }),
    ],
  },
  plugins: [
    {
      name: 'reject-config-hooks',
      config() {
        throw new Error('vp pack must not run Vite config hooks');
      },
    },
    ...lazyPlugins(() => {
      console.log('Creating the Vite transform');
      return [
        {
          name: 'vite-transform',
          transform(code) {
            return code + '\nexport const fromVite = true;';
          },
        },
      ];
    }),
  ],
};
