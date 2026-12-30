import { ApiTokenProvider } from "./auth/apiTokenProvider.js";
import { OAuthRefreshTokenProvider } from "./auth/oauthTokenProvider.js";
import { DevTokenProvider } from "./auth/tokenProvider.js";
import type { TokenProvider } from "./auth/tokenProvider.js";
import { connectCatalogWs } from "./catalog/ws.js";
import { loadConfig } from "./config.js";
import { DuckDBEngine } from "./duckdb/engine.js";
import { startHealthServer } from "./health.js";
import { createIdleMonitor } from "./idleMonitor.js";
import { createLogger } from "./logger.js";
import { connectSession } from "./session/ws.js";

const logger = createLogger("main");

function buildTokenProvider(config: ReturnType<typeof loadConfig>): TokenProvider {
  if (config.authMode === "dev-token") {
    // config.devToken is guaranteed set by loadConfig() when authMode is "dev-token".
    return new DevTokenProvider(config.devToken as string);
  }
  if (config.authMode === "token") {
    // config.apiToken is guaranteed set by loadConfig() when authMode is "token".
    return new ApiTokenProvider(config.apiToken as string);
  }
  return new OAuthRefreshTokenProvider(config.workerBase, config.credentialsPath);
}

async function main(): Promise<void> {
  const config = loadConfig();
  logger.info(`starting — worker=${config.workerBase} authMode=${config.authMode}`);

  // Started before anything else so a Cloudflare Containers readiness probe
  // (if the platform requires one for this container's start() to resolve)
  // succeeds immediately, rather than waiting on DuckDB/WS setup below.
  const health = startHealthServer(config.healthPort);

  const tokenProvider = buildTokenProvider(config);

  const engine = new DuckDBEngine(config.duckdbPath, config.duckdbExtensionDir);
  await engine.init();

  let getCatalogReady: (sql?: string) => Promise<void> = () => Promise.resolve();

  if (config.enableCatalogViews) {
    const catalog = connectCatalogWs({
      workerBase: config.workerBase,
      tokenProvider,
      engine,
      onCommit: (event) => logger.info(`catalog commit: ${event.table}`),
    });
    getCatalogReady = catalog.getCatalogReady;
  } else {
    logger.info("catalog view registration disabled (ENABLE_CATALOG_VIEWS=false)");
  }

  // Self-exit when idle (see idleMonitor.ts). Declared before shutdown/session
  // because both reference it; `onIdle` calls shutdown lazily.
  const idle =
    config.idleExitMs > 0
      ? createIdleMonitor({
          idleMs: config.idleExitMs,
          onIdle: () => {
            const idleFor = Math.round(config.idleExitMs / 1000);
            // Tell the Session DO why we're leaving (it logs it with the exit),
            // so an idle self-exit is distinguishable from a platform kill.
            const snap = idle?.snapshot();
            const sent = session.send(
              JSON.stringify({
                type: "goodbye",
                reason: "idle",
                idleMs: config.idleExitMs,
                ...snap,
              }),
            );
            logger.info(
              `idle for ${idleFor}s (last activity: ${snap?.lastActivityKind} ${Math.round((snap?.lastActivityAgoMs ?? 0) / 1000)}s ago; goodbye ${sent ? "sent" : "not sent"})`,
            );
            // Let the goodbye flush before the process ends.
            setTimeout(() => shutdown(`idle for ${idleFor}s`), sent ? 500 : 0);
          },
        })
      : undefined;

  const session = connectSession({
    workerBase: config.workerBase,
    tokenProvider,
    engine,
    getCatalogReady,
    idle,
  });

  function shutdown(reason: string): void {
    logger.info(`shutting down: ${reason}`);
    session.close();
    health.close();
    process.exit(0);
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  if (idle) {
    logger.info(`self-exit enabled: idle for ${config.idleExitMs}ms with no work`);
    const timer = setInterval(() => idle.check(), Math.min(30_000, config.idleExitMs));
    timer.unref();
  }
}

main().catch((err) => {
  logger.error("fatal startup error", err);
  process.exit(1);
});
