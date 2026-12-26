import { defineConfig } from "vite";

export default defineConfig({
  base: "./", // the build in dist/ works in any directory of a web server
  server: { fs: { allow: [".."] } }, // ../sql and ../data
  build: { target: "es2022", chunkSizeWarningLimit: 1000 },
});
