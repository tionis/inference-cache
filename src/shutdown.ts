import type { Server } from "bun";
import type { Database } from "bun:sqlite";

export const shutdownOptions = {
  // Podman and Docker send SIGKILL 10 s after SIGTERM by default; finish before that.
  timeoutMs: parseInt(process.env.SHUTDOWN_TIMEOUT_MS ?? "9000"),
};

/**
 * On SIGTERM/SIGINT: stop accepting connections, let in-flight requests finish
 * (so a paid upstream call still gets cached and logged), then close the
 * database and exit. A second signal, or the deadline, exits at once.
 *
 * Without a handler, SIGTERM kills Bun mid-request, and as PID 1 in a container
 * it is ignored entirely until the runtime's SIGKILL.
 */
export function installShutdown(server: Server<unknown>, db: Database, exit = (code: number) => process.exit(code)) {
  let stopping = false;
  const onSignal = async (signal: string) => {
    if (stopping) {
      console.warn(`${signal} again: exiting without waiting`);
      return exit(1);
    }
    stopping = true;
    console.log(`${signal}: finishing in-flight requests (up to ${shutdownOptions.timeoutMs} ms)`);
    const deadline = Bun.sleep(shutdownOptions.timeoutMs).then(() => "timeout" as const);
    const result = await Promise.race([server.stop().then(() => "drained" as const), deadline]);
    if (result === "timeout") console.warn("Shutdown deadline reached; abandoning requests still running");
    try {
      db.close();
    } catch (err) {
      console.error("Closing the database failed:", err);
    }
    exit(result === "drained" ? 0 : 1);
  };
  process.on("SIGTERM", () => void onSignal("SIGTERM"));
  process.on("SIGINT", () => void onSignal("SIGINT"));
  return onSignal;
}
