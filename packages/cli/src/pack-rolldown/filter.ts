import type { RolldownEntries } from './load.ts';
import { loadRolldown } from './load.ts';

type Filter = RolldownEntries['rolldown/filter'];

const filter: Filter = loadRolldown('rolldown/filter');

export const and: Filter['and'] = filter.and;
export const exactRegex: Filter['exactRegex'] = filter.exactRegex;
export const id: Filter['id'] = filter.id;
export const importerId: Filter['importerId'] = filter.importerId;
export const include: Filter['include'] = filter.include;
