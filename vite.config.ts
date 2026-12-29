import { cloudflare } from "@cloudflare/vite-plugin"
import { devtools } from "@tanstack/devtools-vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite-plus"

export default defineConfig({
  lint: {
    plugins: ["typescript", "react"],
    ignorePatterns: [
      "node_modules/**",
      "dist/**",
      ".wrangler/**",
      ".output/**",
      ".tanstack/**",
      "worker-configuration.d.ts",
      "src/routeTree.gen.ts",
      "**/dist/**",
      "**/node_modules/**",
    ],
  },
  fmt: {
    semi: false,
    printWidth: 80,
    ignorePatterns: [
      "node_modules/**",
      "dist/**",
      ".wrangler/**",
      ".output/**",
      ".tanstack/**",
      "worker-configuration.d.ts",
      "src/routeTree.gen.ts",
      "drizzle/meta/**",
      ".vscode/**",
      "AGENTS.md",
      "**/dist/**",
      "**/node_modules/**",
      "**/*.md",
      "**/*.mdx",
      "**/*.yaml",
      "**/*.yml",
      "**/package-lock.json",
      "**/*.lock",
      "**/.beads/**",
    ],
    sortPackageJson: false,
  },

  resolve: {
    tsconfigPaths: true,
  },
  plugins: [
    devtools(),
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tailwindcss(),
    tanstackStart(),
    viteReact(),
  ],
})
