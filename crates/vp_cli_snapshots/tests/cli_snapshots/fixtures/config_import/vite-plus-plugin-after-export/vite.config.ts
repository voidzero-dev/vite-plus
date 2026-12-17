import './dist/not-built.js';
import { defineConfig } from 'vite-plus';

export default defineConfig({ plugins: [myPlugin()] });

function myPlugin() {
  return { name: 'my-plugin' };
}
