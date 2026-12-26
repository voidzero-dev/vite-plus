const api = import.meta.env.VITE_API_URL;

if (import.meta.env.PROD && process.env.NODE_ENV === "production") {
  console.log(import.meta.env.MODE, import.meta.env.BASE_URL, api);
}
