export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { validateEnv } = await import("@/lib/env");
    validateEnv();
    const { hydratePersistenceOnBoot } = await import("@/lib/persistenceStore");
    await hydratePersistenceOnBoot().catch(() => {});
    const { ensureLiveBotRunning } = await import("@/lib/liveBotDaemon");
    ensureLiveBotRunning();
  }
}
