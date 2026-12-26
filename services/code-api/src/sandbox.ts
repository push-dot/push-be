/**
 * The Code session's container. CodeSession is a container-enabled Durable Object (wrangler.jsonc
 * "containers", scheduling_policy durable_object), so each session gets its own Linux sandbox from
 * container/Dockerfile. Nothing secret is passed when it starts; a secret goes only into the one
 * command that needs it.
 */

import { CODE_MACHINES_OFF_MESSAGE } from "./plan.ts";
import type { KeyCompany } from "./models.ts";
import { ignored } from "./ignored.ts";

/** Container sizes start() takes (workers-types ContainerStartupOptions.instance). */
export type Instance = "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";

/** Used when CODE_INSTANCE is unset or not one core-api can bill. */
const DEFAULT_INSTANCE: Instance = "standard-1";
/** The sizes core-api prices container time for (core-api code-run-prices.ts CONTAINER_MICRO_PER_100_SECONDS). */
const BILLED_INSTANCES: ReadonlyArray<Instance> = ["standard-1", "standard-2"];

/** CODE_INSTANCE, or DEFAULT_INSTANCE when it is unset or names a size core-api does not bill. */
export function instanceOf(value: string | undefined): Instance {
  const name = value?.trim() ?? "";
  return BILLED_INSTANCES.find((item) => item === name) ?? DEFAULT_INSTANCE;
}

/** Idle sleep bounds (ms): CODE_IDLE_MS is clamped to them. The upper bound is also the default. */
const MIN_IDLE_MS = 5 * 60_000;
const MAX_IDLE_MS = 10 * 60_000;
export const DEFAULT_IDLE_MS = MAX_IDLE_MS;

/** CODE_IDLE_MS clamped to MIN_IDLE_MS..MAX_IDLE_MS, or DEFAULT_IDLE_MS when it is unset or not a number. */
export function idleMsOf(value: string | undefined): number {
  const ms = Number(value?.trim());
  if (!value?.trim() || !Number.isFinite(ms)) {return DEFAULT_IDLE_MS;}
  return Math.min(MAX_IDLE_MS, Math.max(MIN_IDLE_MS, Math.round(ms)));
}

/** A `ctx.exports.<Class>({ props })` entrypoint stub (workers-types Fetcher). */
export interface EgressBinding {
  fetch(request: Request): Promise<Response>;
}

/** The parts of the runtime's `ctx.container` (workers-types `Container`) this file uses. */
export interface ContainerLike {
  readonly running: boolean;
  readonly images: Record<string, string>;
  start(options: {
    image: string;
    enableInternet: boolean;
    instance: Instance;
    env?: Record<string, string>;
  }): void;
  setInactivityTimeout(durationMs: number): Promise<void>;
  /** Sends the container's outbound HTTPS to `addr` through a Worker entrypoint. Register before start() so the CA file exists. */
  interceptOutboundHttps(addr: string, binding: EgressBinding): Promise<void>;
  /** Sends all the container's plain HTTP (port 80) through a Worker entrypoint. */
  interceptAllOutboundHttp(binding: EgressBinding): Promise<void>;
  exec(cmd: Array<string>, options?: {
    cwd?: string;
    env?: Record<string, string>;
    user?: string;
    signal?: AbortSignal;
    stdin?: ReadableStream;
    stdout?: "pipe" | "ignore";
    stderr?: "pipe" | "ignore" | "combined";
  }): Promise<{
    readonly stdout: ReadableStream | null;
    readonly exitCode: Promise<number>;
    kill(signal?: number): void;
  }>;
}

export interface SandboxProcess {
  /** stdout and stderr together, one line at a time, without the newline. */
  lines: AsyncIterable<string>;
  exitCode: Promise<number>;
  kill(): void;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Written to the command's stdin, then closed. */
  stdin?: string;
  /** Default AGENT_USER. */
  user?: string;
}

/**
 * Keeps the model key out of the container: the container's HTTPS to openrouter.ai goes through a Worker
 * that adds the key (egress.ts), so the agent only sees a dummy key.
 */
export interface KeyProxy {
  /** Makes the proxy use `key` ("" stops it) and checks the container trusts the proxy's CA. Throws SandboxError if it cannot. */
  setKey(key: string, runId?: string): Promise<void>;
  /** Lets the container make the model calls of `run` on the user's own key (own-key.ts). Null stops it. */
  setOwnRun(run: OwnRun | null): Promise<void>;
}

/** A run on the user's own API key, as the proxy knows it. `token` is all the container gets. */
export interface OwnRun {
  runId: string;
  userId: string;
  token: string;
  company: KeyCompany;
  /** The company's own id of the run's model. */
  model: string;
}

/** The hosts OwnKeyEgress serves. Not in EGRESS_ALLOWLIST: without a run on an own key they are refused like any other. */
export const OWN_KEY_HOSTS: Readonly<Record<KeyCompany, string>> = { ANTHROPIC: "api.anthropic.com", OPENAI: "api.openai.com" };

/** How long ready() spent starting the container, then waiting until it ran a command. */
export interface ReadyTiming {
  startMs: number;
  readyMs: number;
}

/** Why a container may start: a run, or the approval of a publish. Logged when ready() really starts it. */
export interface StartWhy {
  sessionId: string;
  reason: "run" | "publish";
}

export interface Sandbox {
  /** The size the container is started with. */
  readonly instance: Instance;
  /** Starts the container if it is not running and waits until it runs commands. */
  ready(signal: AbortSignal, why: StartWhy): Promise<ReadyTiming>;
  /** Present only when the key proxy is enabled (CODE_KEY_PROXY=1). */
  readonly keyProxy?: KeyProxy;
  /** True when the container has no internet except through the EgressGate (CODE_EGRESS_ALLOWLIST=1). */
  readonly allowlist?: boolean;
  exec(argv: Array<string>, options?: ExecOptions): Promise<SandboxProcess>;
  /** False when the container is gone: it stopped, or runs no command any more. */
  alive?(): Promise<boolean>;
}

/** The image name in wrangler.jsonc containers[].images. */
const AGENT_IMAGE = "agent";
/** Commands run as this user (container/Dockerfile), not root. */
const AGENT_USER = "agent";
const READY_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;
/** A line longer than this is cut. The agent prints one JSON event per line, far below it. */
const MAX_LINE = 1_000_000;

/** The host the proxy serves, and where Cloudflare writes the CA it signs the intercepted TLS with. */
export const PROXIED_HOST = "openrouter.ai";
export const CA_SOURCE = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const CA_TRUSTED = "/usr/local/share/ca-certificates/cloudflare-containers-ca.crt";

/**
 * With the allowlist on, every tool in the container talks HTTPS through Cloudflare's CA. After update-ca-certificates the system
 * store holds it; these point each tool at that store (node also gets the CA file itself, for its own bundled roots).
 */
const SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
export const CA_ENV = {
  NODE_EXTRA_CA_CERTS: CA_SOURCE,
  SSL_CERT_FILE: SYSTEM_BUNDLE,
  GIT_SSL_CAINFO: SYSTEM_BUNDLE,
  CURL_CA_BUNDLE: SYSTEM_BUNDLE,
  PIP_CERT: SYSTEM_BUNDLE,
  REQUESTS_CA_BUNDLE: SYSTEM_BUNDLE,
  CARGO_HTTP_CAINFO: SYSTEM_BUNDLE,
} as const satisfies Record<string, string>;

/** Builds the proxy's entrypoint stub for a key (ctx.exports.OpenRouterEgress({ props: { key } })). */
export type EgressFactory = (key: string, runId?: string) => EgressBinding;
/** Builds the own-key proxy's entrypoint stub for a run (ctx.exports.OwnKeyEgress({ props: { sessionId, run } })). */
export type OwnKeyFactory = (run: OwnRun | null) => EgressBinding;

export class SandboxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal.aborted) {
    reject(signal.reason);
    return;
  }
  const timer = setTimeout(() => {
    signal.removeEventListener("abort", stop);
    resolve();
  }, ms);
  const stop = (): void => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  signal.addEventListener("abort", stop, { once: true });
});

export async function* linesOf(stream: ReadableStream<Uint8Array> | null): AsyncIterable<string> {
  if (!stream) {return;}
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {break;}
      buffer += decoder.decode(value, { stream: true });
      let cut = buffer.indexOf("\n");
      while (cut >= 0) {
        yield buffer.slice(0, cut).replace(/\r$/, "");
        buffer = buffer.slice(cut + 1);
        cut = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_LINE) {
        yield buffer.slice(0, MAX_LINE);
        buffer = "";
      }
    }
    buffer += decoder.decode();
    if (buffer) {yield buffer;}
  } finally {
    reader.releaseLock();
  }
}

export function containerSandbox(
  container: ContainerLike, instance: Instance = DEFAULT_INSTANCE, nowMs: () => number = Date.now, egress?: EgressFactory, idleMs: number = DEFAULT_IDLE_MS,
  gate?: EgressBinding, own?: OwnKeyFactory, off: () => boolean = () => false,
): Sandbox {
  const run = async (argv: Array<string>, options: ExecOptions = {}): Promise<SandboxProcess> => {
    const proc = await container.exec(argv, {
      cwd: options.cwd,
      env: options.env,
      user: options.user ?? AGENT_USER,
      signal: options.signal,
      stdin: options.stdin === undefined ? undefined : new Response(options.stdin).body ?? undefined,
      stdout: "pipe",
      stderr: "combined",
    });
    return {
      lines: linesOf(proc.stdout as ReadableStream<Uint8Array> | null),
      exitCode: proc.exitCode,
      kill: () => {
        try { proc.kill(9); } catch { ignored("the process has exited already"); }
      },
    };
  };
  /** As root, idempotent: a container started before the proxy existed has no CA file, which is an error, never a reason to send the key as is. */
  const trustCa = async (signal?: AbortSignal): Promise<void> => {
    const script = `test -f ${CA_TRUSTED} && exit 0; test -f ${CA_SOURCE} || exit 3; cp ${CA_SOURCE} ${CA_TRUSTED} && update-ca-certificates`;
    const proc = await run(["sh", "-c", script], { user: "root", signal });
    for await (const line of proc.lines) {void line;}
    const code = await proc.exitCode;
    if (code === 3) {throw new SandboxError("KEY_PROXY_UNAVAILABLE", "the container has no proxy CA (it started before the key proxy); start a new session");}
    if (code !== 0) {throw new SandboxError("KEY_PROXY_UNAVAILABLE", "the container could not trust the proxy CA");}
  };
  const interceptOwn = async (run: OwnRun | null): Promise<void> => {
    if (!own) {return;}
    for (const host of Object.values(OWN_KEY_HOSTS)) {await container.interceptOutboundHttps(host, own(run));}
  };
  const keyProxy: KeyProxy | undefined = egress && {
    async setKey(key, runId) {
      // Registered every time, not once: a container that outlives its Durable Object keeps the intercept, and a re-registration replaces the handler.
      await container.interceptOutboundHttps(PROXIED_HOST, egress(key, runId));
      if (key) {await trustCa();}
    },
    async setOwnRun(ownRun) {
      if (!own) {throw new SandboxError("KEY_PROXY_UNAVAILABLE", "own API keys are not available here");}
      await interceptOwn(ownRun);
      if (ownRun) {await trustCa();}
    },
  };
  return {
    instance,
    keyProxy,
    allowlist: gate !== undefined,
    async ready(signal, why) {
      const begun = nowMs();
      const cold = !container.running;
      if (cold) {
        if (off()) {throw new SandboxError("CODE_MACHINES_OFF", CODE_MACHINES_OFF_MESSAGE);}
        const image = container.images[AGENT_IMAGE];
        if (!image) {throw new SandboxError("SANDBOX_UNAVAILABLE", "the agent image is not deployed");}
        // Before start(), so Cloudflare writes its CA into the container. The empty key refuses requests until a run sets its own.
        if (egress) {await container.interceptOutboundHttps(PROXIED_HOST, egress(""));}
        await interceptOwn(null);
        // After the hostname intercepts: they must come first or they get nothing. Everything else goes to the gate.
        if (gate) {
          await container.interceptOutboundHttps("*", gate);
          await container.interceptAllOutboundHttp(gate);
        }
        console.info(JSON.stringify({ event: "code_container_start", sessionId: why.sessionId, reason: why.reason, instance }));
        container.start({ image, enableInternet: !gate, instance });
      }
      await container.setInactivityTimeout(idleMs);
      const polling = nowMs();
      // start() returns before the container takes commands. Poll with a no-op until it does.
      const deadline = polling + READY_TIMEOUT_MS;
      let wait = 250;
      for (;;) {
        try {
          const probe = await container.exec(["true"], { stdout: "ignore", stderr: "ignore", signal });
          if (await probe.exitCode === 0) {
            if (egress && cold) {await trustCa(signal);}
            return { startMs: polling - begun, readyMs: nowMs() - polling };
          }
        } catch (error) {
          if (signal.aborted || error instanceof SandboxError) {throw error;}
        }
        if (nowMs() >= deadline) {throw new SandboxError("SANDBOX_START_FAILED", "the sandbox did not start");}
        await pause(wait, signal);
        wait = Math.min(wait * 2, 4000);
      }
    },
    exec: run,
    async alive() {
      if (!container.running) {return false;}
      try {
        const probe = await container.exec(["true"], { stdout: "ignore", stderr: "ignore", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        return await probe.exitCode === 0;
      } catch {
        return false;
      }
    },
  };
}
