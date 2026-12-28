const { registerHooks } = require('node:module');

// NODE_OPTIONS loads this file before the loader, so its hook runs after the hooks of the loader.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/message.ts')) {
      console.log('the older hook gets message.ts');
    }
    return nextResolve(specifier, context);
  },
});
