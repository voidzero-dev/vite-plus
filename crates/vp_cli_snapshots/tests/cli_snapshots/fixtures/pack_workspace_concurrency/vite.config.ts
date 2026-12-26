import fs from 'node:fs';

// The number of Rolldown builds that run now, and the highest number seen.
let active = 0;
let peak = 0;

export default {
  pack: {
    workspace: ['packages/*'],
    plugins: [
      {
        name: 'count-active-builds',
        async buildStart() {
          active++;
          peak = Math.max(peak, active);
          // Wait for the other build, so builds without a limit overlap. With
          // a limit of 1, the other build cannot start, and the wait stops at
          // the deadline.
          const deadline = Date.now() + 2000;
          while (active < 2 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        },
        buildEnd() {
          active--;
          fs.writeFileSync('peak-builds.txt', `${peak}\n`);
        },
      },
    ],
  },
};
