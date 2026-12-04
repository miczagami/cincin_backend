import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// VITE_API_URL: the API's public URL, without /api (https://api.playcincin.com). Local dev: the API on :4000.
export default defineConfig({
  plugins: [react()],
  server: { port: 5174 },
  build: { sourcemap: false },
});
