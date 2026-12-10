import { bindings, defineConfig, defineWorker, exports } from 'cf/config';

export default defineConfig({
  worker: defineWorker({
    name: 'yardmaster-cloud',
    entrypoint: './src/worker.ts',
    compatibilityDate: '2026-12-04',
    compatibilityFlags: ['nodejs_compat'],
    workersDev: true,
    previewUrls: false,
    assets: {
      htmlHandling: 'none',
      notFoundHandling: 'none',
      runWorkerFirst: true,
    },
    exports: {
      HubRelayDO: exports.durableObject({ storage: 'sqlite' }),
      CodeDirectoryDO: exports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      ASSETS: bindings.assets(),
      HUB_RELAY: bindings.durableObject({ worker: 'yardmaster-cloud', exportName: 'HubRelayDO' }),
      CODE_DIRECTORY: bindings.durableObject({ worker: 'yardmaster-cloud', exportName: 'CodeDirectoryDO' }),
    },
  }),
});
