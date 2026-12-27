import type { Rolldown } from 'vite';

import type { RolldownEntries } from './load.ts';
import { loadRolldown } from './load.ts';

type Experimental = RolldownEntries['rolldown/experimental'];

const experimental: Experimental = loadRolldown('rolldown/experimental');

export const ResolverFactory: Experimental['ResolverFactory'] = experimental.ResolverFactory;
export const importGlobPlugin: Experimental['importGlobPlugin'] = experimental.importGlobPlugin;
export const isolatedDeclarationSync: Experimental['isolatedDeclarationSync'] =
  experimental.isolatedDeclarationSync;

// Upstream Vite does not export this type by name.
export type IsolatedDeclarationsOptions = NonNullable<
  NonNullable<Rolldown.TransformOptions['typescript']>['declaration']
>;
