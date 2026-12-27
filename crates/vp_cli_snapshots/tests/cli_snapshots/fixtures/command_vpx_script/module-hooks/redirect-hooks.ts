import type { ResolveHook } from 'node:module';

// Node.js cannot strip the types of an enum: the loader compiles this file.
enum Target {
  client = './message.js',
}

export const resolve: ResolveHook = (specifier, context, nextResolve) =>
  nextResolve(specifier === 'client' ? Target.client : specifier, context);
