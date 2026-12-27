import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "buckme",
    entrypoint: "./worker.js",
    compatibilityDate: "2026-12-17",
    env: { VAPID: bindings.secret(), LIMIT: bindings.rateLimit({ namespace: "4201", simple: { limit: 120, period: 60 } }) },
    exports: { SyncBox: exports.durableObject({ storage: "sqlite" }), PushBox: exports.durableObject({ storage: "sqlite" }), WalletBox: exports.durableObject({ storage: "sqlite" }) },
  },
});
