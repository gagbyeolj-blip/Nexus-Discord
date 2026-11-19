import { promises as dns } from "node:dns";
import { Agent, buildConnector } from "undici";

// HTTP agent for Discord REST calls.
//
// Found in the 2026-11-19 live test: a NEW connection to discord.com sometimes stalls for seconds, and a slash command
// must be acknowledged within 3 s. Measured on that PC: the operating system's name lookup (dns.lookup / getaddrinfo)
// hung for more than 8 s now and then, while a direct DNS query, TCP and TLS worked at the same moment. So:
//  - names are resolved with a direct DNS query and cached (cachedLookup); the OS lookup is only the last resort;
//  - connections are kept open and a light request keeps one warm (startRestKeepWarm);
//  - a connection attempt gives up quickly and is tried again. Only connecting is retried: nothing has been sent yet,
//    so no Discord request can run twice.

export const CONNECT_TIMEOUT_MS = 2_000;
export const CONNECT_ATTEMPTS = 3;
export const KEEP_WARM_INTERVAL_MS = 15_000;

type Callback<S> = (err: Error | null, socket: S | null) => void;
type Connect<O, S> = (options: O, callback: Callback<S>) => void;

export const DNS_CACHE_TTL_MS = 300_000;
export const DNS_QUERY_TIMEOUT_MS = 1_500;

export interface LookupDeps {
  /** direct DNS query (A records) */
  resolve: (hostname: string) => Promise<string[]>;
  /** the operating system's lookup: last resort */
  system: (hostname: string) => Promise<string[]>;
  now: () => number;
}

const realLookupDeps: LookupDeps = {
  resolve: (hostname) => dns.resolve4(hostname),
  system: async (hostname) => [(await dns.lookup(hostname, { family: 4 })).address],
  now: Date.now,
};

type LookupCallback = (err: Error | null, address: string | { address: string; family: number }[], family?: number) => void;

/**
 * A `lookup` for net/tls connections: fresh cache → direct DNS query → the last known address (even if expired) →
 * the OS lookup. Addresses are never invented: with no answer from any source the connection fails with the error.
 */
export function cachedLookup(deps: LookupDeps = realLookupDeps, ttlMs: number = DNS_CACHE_TTL_MS, queryTimeoutMs: number = DNS_QUERY_TIMEOUT_MS) {
  const cache = new Map<string, { addresses: string[]; at: number }>();
  const withTimeout = <T>(p: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout;
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("DNS query timed out")), queryTimeoutMs);
    });
    return Promise.race([p, limit]).finally(() => clearTimeout(timer));
  };
  const addressesOf = async (hostname: string): Promise<string[]> => {
    const known = cache.get(hostname);
    if (known && deps.now() - known.at < ttlMs) return known.addresses;
    try {
      const addresses = await withTimeout(deps.resolve(hostname));
      if (addresses.length === 0) throw new Error("no address");
      cache.set(hostname, { addresses, at: deps.now() });
      return addresses;
    } catch (e) {
      if (known) return known.addresses;
      try {
        return await deps.system(hostname);
      } catch {
        throw e;
      }
    }
  };
  return (hostname: string, options: { all?: boolean }, callback: LookupCallback): void => {
    addressesOf(hostname).then(
      (addresses) => (options.all ? callback(null, addresses.map((address) => ({ address, family: 4 }))) : callback(null, addresses[0]!, 4)),
      (err: Error) => callback(err, ""),
    );
  };
}

/** Wraps a connector: a connect TIMEOUT is tried again, up to `attempts` in total. Other errors are returned at once. */
export function retryingConnector<O, S>(connect: Connect<O, S>, attempts: number = CONNECT_ATTEMPTS): Connect<O, S> {
  return (options, callback) => {
    let tried = 0;
    const attempt = () => {
      tried++;
      connect(options, (err, socket) => {
        if (err && (err as NodeJS.ErrnoException).code === "UND_ERR_CONNECT_TIMEOUT" && tried < attempts) return attempt();
        callback(err, socket);
      });
    };
    attempt();
  };
}

export function createRestAgent(): Agent {
  return new Agent({
    connect: retryingConnector(buildConnector({ timeout: CONNECT_TIMEOUT_MS, lookup: cachedLookup() } as never)) as never,
    keepAliveTimeout: 60_000,
    keepAliveMaxTimeout: 600_000,
  });
}

/** Keeps a REST connection open with a light unauthenticated-style read. Failures are only logged. Returns a stop function. */
export function startRestKeepWarm(ping: () => Promise<unknown>, onProblem: (error: string, ms: number) => void, intervalMs: number = KEEP_WARM_INTERVAL_MS): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    const started = performance.now();
    try {
      await ping();
    } catch (e) {
      onProblem(String((e as Error)?.message ?? e), Math.round(performance.now() - started));
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
