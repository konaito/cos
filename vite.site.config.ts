import { resolve } from "node:path";
import { defineConfig } from "vite";
import { voidPlugin } from "void";

export default defineConfig({
  plugins: [voidPlugin()],
  publicDir: resolve(import.meta.dirname, "dist/site-web"),
});
