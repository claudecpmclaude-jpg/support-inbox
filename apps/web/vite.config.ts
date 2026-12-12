import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In development the API runs on :3000 and Vite proxies to it, so the
// browser sees one origin and the session cookie just works.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3000",
      "/ws": { target: "ws://localhost:3000", ws: true },
    },
  },
});
