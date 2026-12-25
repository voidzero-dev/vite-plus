import type { RolldownEntries } from './load.ts';
import { loadRolldown } from './load.ts';

type Experimental = RolldownEntries['rolldown/experimental'];

const experimental: Experimental = loadRolldown('rolldown/experimental');

export const ResolverFactory: Experimental['ResolverFactory'] = experimental.ResolverFactory;
export const importGlobPlugin: Experimental['importGlobPlugin'] = experimental.importGlobPlugin;
export const isolatedDeclarationSync: Experimental['isolatedDeclarationSync'] =
  experimental.isolatedDeclarationSync;

export type { IsolatedDeclarationsOptions } from 'vite/rolldown/experimental';
