import helper from './name.cts';

export const resolve = (specifier, context, nextResolve) =>
  nextResolve(specifier === helper.name ? './message.js' : specifier, context);
