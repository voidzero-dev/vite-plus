import { defineConfig } from 'vite-plus';

export default defineConfig(({ mode }) => {
  const dev = mode === 'development';

  return {
    build: { minify: !dev },
  };
});
