import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    global: 'globalThis',
  },
  optimizeDeps: {
    include: [
      'maplibre-gl',
      '@deck.gl/core',
      '@deck.gl/layers',
      '@deck.gl/geo-layers',
      '@deck.gl/react',
      '@luma.gl/core',
      '@luma.gl/webgl',
    ],
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
    rolldownOptions: {
      output: {
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              name: 'react-vendor',
              priority: 30,
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler|lucide-react)[\\/]/,
            },
            {
              name: 'maplibre',
              priority: 20,
              test: /[\\/]node_modules[\\/]maplibre-gl[\\/]/,
            },
            {
              name: 'h3',
              priority: 20,
              test: /[\\/]node_modules[\\/]h3-js[\\/]/,
            },
            {
              name: 'deckgl',
              priority: 10,
              test: /[\\/]node_modules[\\/]/,
            },
          ],
        },
      },
    },
  },
})
