/**
 * The Code session's container. CodeSession is a container-enabled Durable Object (wrangler.jsonc
 * "containers", scheduling_policy durable_object), so each session gets its own Linux sandbox from
 * container/Dockerfile. Nothing secret is passed when it starts; a secret goes only into the one
 * command that needs it.
 */

/** Container sizes start() takes (workers-types ContainerStartupOptions.instance). */
export type Instance = "lite" | "basic" | "standard-1" | "standard-2" | "standard-3" | "standard-4";

/** Used when CODE_INSTANCE is unset or not one core-api can bill. */
export const DEFAULT_INSTANCE: Instance = "standard-1";
/** The sizes core-api prices container time for (core-api code-run-prices.ts CONTAINER_MICRO_PER_100_SECONDS). */
const BILLED_INSTANCES: ReadonlyArray<Instance> = ["standard-1", "standard-2"];

/** CODE_INSTANCE, or DEFAULT_INSTANCE when it is unset or names a size core-api does not bill. */
export function instanceOf(value: string | undefined): Instance {
  const name = value?.trim() ?? "";
  return BILLED_INSTANCES.find((item) => item === name) ?? DEFAULT_INSTANCE;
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
}

/** How long ready() spent starting the container, then waiting until it ran a command. */
export interface ReadyTiming {
  startMs: number;
  readyMs: number;
}

export interface Sandbox {
  /** The size the container is started with. */
  readonly instance: Instance;
  /** Starts the container if it is not running and waits until it runs commands. */
  ready(signal: AbortSignal): Promise<ReadyTiming>;
  exec(argv: Array<string>, options?: ExecOptions): Promise<SandboxProcess>;
}

/** The image name in wrangler.jsonc containers[].images. */
export const AGENT_IMAGE = "agent";
/** Commands run as this user (container/Dockerfile), not root. */
export const AGENT_USER = "agent";
/** The container sleeps after this long without a request, and the workspace goes with it. */
const INACTIVITY_MS = 10 * 60_000;
const READY_TIMEOUT_MS = 120_000;
/** A line longer than this is cut. The agent prints one JSON event per line, far below it. */
const MAX_LINE = 1_000_000;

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

export function containerSandbox(container: ContainerLike, instance: Instance = DEFAULT_INSTANCE, nowMs: () => number = Date.now): Sandbox {
  return {
    instance,
    async ready(signal) {
      const begun = nowMs();
      if (!container.running) {
        const image = container.images[AGENT_IMAGE];
        if (!image) {throw new SandboxError("SANDBOX_UNAVAILABLE", "the agent image is not deployed");}
        container.start({ image, enableInternet: true, instance });
      }
      await container.setInactivityTimeout(INACTIVITY_MS);
      const polling = nowMs();
      // start() returns before the container takes commands. Poll with a no-op until it does.
      const deadline = polling + READY_TIMEOUT_MS;
      let wait = 250;
      for (;;) {
        try {
          const probe = await container.exec(["true"], { stdout: "ignore", stderr: "ignore", signal });
          if (await probe.exitCode === 0) {return { startMs: polling - begun, readyMs: nowMs() - polling };}
        } catch (error) {
          if (signal.aborted) {throw error;}
        }
        if (nowMs() >= deadline) {throw new SandboxError("SANDBOX_START_FAILED", "the sandbox did not start");}
        await pause(wait, signal);
        wait = Math.min(wait * 2, 4000);
      }
    },
    async exec(argv, options = {}) {
      const proc = await container.exec(argv, {
        cwd: options.cwd,
        env: options.env,
        user: AGENT_USER,
        signal: options.signal,
        stdin: options.stdin === undefined ? undefined : new Response(options.stdin).body ?? undefined,
        stdout: "pipe",
        stderr: "combined",
      });
      return {
        lines: linesOf(proc.stdout as ReadableStream<Uint8Array> | null),
        exitCode: proc.exitCode,
        kill: () => {
          try { proc.kill(9); } catch { /* already exited */ }
        },
      };
    },
  };
}
