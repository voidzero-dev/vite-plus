import { ENV } from 'varlock/env';

document.body.textContent = `${ENV.VITE_API_URL}:${ENV.API_PORT} ${import.meta.env.VITE_SECRET_TOKEN}`;
