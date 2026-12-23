import { populateGlobal } from 'vitest/environments';
const { originals } = populateGlobal(global, window);
originals.forEach((value, key) => { global[key] = value; });
