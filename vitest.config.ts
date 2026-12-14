// Picked up by vitest runs rooted at the repository (`vitest run --root ..`
// from website/, `--root ../..` from packages/chat-ui). The app bundles with
// @vitejs/plugin-react, i.e. the automatic JSX runtime; without this, esbuild
// compiles tsconfig-less packages (brand-icons) with the classic runtime and
// throws "React is not defined" for files that never import React. TypeScript
// sources resolve before JavaScript, matching the app bundles
// (RADIUS_VITE_RESOLVE_EXTENSIONS); Vite's default order would pick a stray
// .js next to a .ts. No imports: both vitest installs must be able to load it.
export default {
  esbuild: { jsx: 'automatic' },
  resolve: { extensions: ['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.json'] },
}
