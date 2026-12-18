import { summarizeBadges } from '../src/index.ts';

enum InspectMode {
  Summary = 'summary',
}

console.log(
  `INSPECT:${InspectMode.Summary}:${summarizeBadges([{ label: 'build', level: 'ok' }])}`,
);
