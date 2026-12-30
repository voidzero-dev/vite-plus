import assert from 'node:assert';
import test from 'node:test';

import { pick } from './pick.ts';

test('only one branch', () => assert.equal(pick(true), 'yes'));
