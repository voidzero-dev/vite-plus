import type { RolldownEntries } from './load.ts';
import { loadRolldown } from './load.ts';

type Utils = RolldownEntries['rolldown/utils'];

const utils: Utils = loadRolldown('rolldown/utils');

export const Visitor: Utils['Visitor'] = utils.Visitor;
export const parse: Utils['parse'] = utils.parse;
export const parseSync: Utils['parseSync'] = utils.parseSync;
