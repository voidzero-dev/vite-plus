/**
 * The `rolldown` module of the bundled tsdown. `build/bundle-tsdown.ts` resolves
 * `rolldown` and its subpaths to the files in this directory. List each export
 * that tsdown imports: the bundle step fails when one is missing.
 *
 * The types come from the `Rolldown` namespace that both core and upstream Vite
 * export, so a plugin from `vite` always matches `pack.plugins`.
 */
import type { Rolldown } from 'vite';

import { loadRolldown } from './load.ts';

const rolldown = loadRolldown('rolldown');

/** All exports of Rolldown, for the `Rolldown` export of `vite-plus/pack`. */
export const namespace: typeof Rolldown = rolldown;

export const RUNTIME_MODULE_ID: typeof Rolldown.RUNTIME_MODULE_ID = rolldown.RUNTIME_MODULE_ID;
export const RolldownMagicString: typeof Rolldown.RolldownMagicString =
  rolldown.RolldownMagicString;
export const VERSION: typeof Rolldown.VERSION = rolldown.VERSION;
export const build: typeof Rolldown.build = rolldown.build;
export const watch: typeof Rolldown.watch = rolldown.watch;

export type BuildOptions = Rolldown.BuildOptions;
export type ChecksOptions = Rolldown.ChecksOptions;
export type ExternalOption = Rolldown.ExternalOption;
export type InputOptions = Rolldown.InputOptions;
export type InternalModuleFormat = Rolldown.InternalModuleFormat;
export type MinifyOptions = Rolldown.MinifyOptions;
export type ModuleFormat = Rolldown.ModuleFormat;
export type ModuleTypes = Rolldown.ModuleTypes;
export type OutputAsset = Rolldown.OutputAsset;
export type OutputChunk = Rolldown.OutputChunk;
export type OutputOptions = Rolldown.OutputOptions;
export type RollupError = Rolldown.RollupError;
export type SourceMapInput = Rolldown.SourceMapInput;
export type TreeshakingOptions = Rolldown.TreeshakingOptions;

/* oxlint-disable typescript/no-explicit-any -- Rolldown declares the same defaults. */
export type Plugin<A = any> = Rolldown.Plugin<A>;
export type RolldownPlugin<A = any> = Rolldown.RolldownPlugin<A>;
/* oxlint-enable typescript/no-explicit-any */
