import { defineConfig } from 'vite'

// `base: './'` keeps packaged asset paths relative to index.html, which is what
// the Even Hub packer expects inside the .ehpk bundle.
//
// `build.target: 'es2022'` is required because the app bootstraps with
// top-level await (`await waitForEvenAppBridge()`), which Vite's default
// browser target rejects. The Even App WebView is a modern Chromium/WKWebView,
// and the official quickstart uses the same pattern.
export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
  },
})
