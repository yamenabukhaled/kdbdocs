import { defineConfig } from "vite";
import darkTheme from "./dark-theme.mjs";

export default defineConfig({
  css: { postcss: { plugins: [darkTheme()] } },
});
