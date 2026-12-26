import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/bin.ts", "src/index.ts"],
  format: "esm",
  platform: "node",
  target: "node24",
  minify: true,
  sourcemap: false,
  dts: false,
  clean: true,
  fixedExtension: false,
});
