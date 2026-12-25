import { defineConfig } from 'vite'

const host = process.env.TAURI_DEV_HOST

export default defineConfig(() => ({
  clearScreen: false,
  server: {
    port: 1420,
    host: host || false,
  },
}))
