import { HttpError } from "./http.ts";

/**
 * Milliseconds a service outside may take to answer, body included. Each is well above a normal slow answer:
 * these calls usually end in under 3 s. Tests lower them.
 */
export const LIMIT_MS = {
  // The AI service only takes the job id and answers.
  wake: 5000,
  // One batched light-model call.
  classify: 30_000,
  github: 10_000,
  // Google's token, Gmail, Calendar and Drive metadata endpoints.
  google: 10_000,
  mail: 10_000,
  // Apple and Google Play.
  store: 10_000,
  notion: 10_000,
  // Apple and the other sign-in providers.
  signIn: 10_000,
  modelKey: 10_000,
  // The National Tax Service registration check.
  nts: 10_000,
  // Expo takes the messages and answers. A push that fails only logs.
  expo: 10_000,
  // code-api opens a session without waiting for its container, but a stop waits for the running turn to end.
  codeSession: 30_000,
  // GitHub and Notion give a new refresh token and end the old one: giving up on an exchange they
  // finished loses the connection.
  tokenChange: 30_000,
  // A file's content: a run's usage file or a Drive file.
  download: 30_000,
};

/**
 * `fetchImpl` with a time limit. A hang or a cut connection is thrown as the given 502, not as a raw error.
 * The body is read here, so a connection cut inside it is the same fault, and `json()` of a broken one throws the 502.
 */
export const outside = (fetchImpl: typeof fetch, limit: keyof typeof LIMIT_MS, code = "PROVIDER_ERROR"): typeof fetch =>
  async (input, init) => {
    const ms = LIMIT_MS[limit];
    const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
    try {
      const res = await fetchImpl(input, { ...init, signal });
      const body = res.status === 204 || res.status === 304 ? null : await res.arrayBuffer();
      const answer = new Response(body, res);
      // A body that is not the JSON it should be is the service's fault too, for every caller at once.
      answer.json = () => new Response(body).json().catch(() => {
        throw new HttpError(502, code, "outside service answered with a broken body");
      });
      return answer;
    } catch {
      throw new HttpError(502, code, "outside service did not answer");
    }
  };

/** GitHub's REST and token endpoints. */
export const github = (ctx: { deps: { fetch?: typeof fetch } }): typeof fetch =>
  outside(ctx.deps.fetch ?? fetch, "github", "GITHUB_API_ERROR");
