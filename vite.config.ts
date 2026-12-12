/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(({ mode }) => ({
  // GitHub Pages (`vite build --mode pages`) sert le site sous /obd-logger/ ; en local on reste à la racine.
  base: mode === 'pages' ? '/obd-logger/' : '/',
  plugins: [
    VitePWA({
      // Le SW est mis à jour sur demande de l'utilisateur (bannière dans l'UI),
      // pour ne jamais recharger la page au milieu d'un enregistrement.
      registerType: 'prompt',
      injectRegister: false,
      includeAssets: ['favicon.svg', 'icons/*.png'],
      manifest: {
        name: 'OBD Logger — enregistreur OBD-II',
        short_name: 'OBD Logger',
        description: "Enregistrement hors ligne des données moteur via un dongle ELM327 BLE (Vgate iCar Pro).",
        lang: 'fr',
        start_url: '.',
        scope: '.',
        display: 'standalone',
        orientation: 'any',
        background_color: '#0b0d10',
        theme_color: '#0b0d10',
        icons: [
          { src: 'icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icons/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Précache de TOUT ce qui est servi : l'app doit démarrer sans réseau.
        globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest,woff2}'],
        navigateFallback: 'index.html',
        cleanupOutdatedCaches: true,
        // Le SW prend le contrôle dès la première visite : l'app est utilisable hors ligne
        // sans rechargement. Les mises à jour suivantes attendent l'accord de l'utilisateur.
        clientsClaim: true,
      },
      devOptions: {
        // Active le SW aussi en `npm run dev` pour pouvoir tester le hors-ligne.
        enabled: true,
        type: 'module',
        navigateFallback: 'index.html',
      },
    }),
  ],
  build: {
    target: 'es2022',
    sourcemap: true,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
}));
