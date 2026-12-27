import { execSync } from 'node:child_process';

execSync('npm run --silent runtime', { stdio: 'inherit' });
