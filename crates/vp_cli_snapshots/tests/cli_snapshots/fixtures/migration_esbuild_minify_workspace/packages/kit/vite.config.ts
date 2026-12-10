import shared from '../shared/vite.config.ts';

export default { ...shared, esbuild: { drop: ['console'] } };
