import { checkedKinds } from "../../../packages/contracts/src/sensitive-kinds.ts";
import { PICTURE_REFUSALS } from "../../../packages/contracts/src/upload-messages.ts";
import type { SensitiveKind } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { pictureReaderDue } from "../../code-api/src/picture-from.ts";
import { HttpError, data } from "./http.ts";
import { langOf } from "./reply-lang.ts";
import { readObject } from "./routes/recruiting-shared.ts";
import type { CoreEnv, Ctx } from "./types.ts";

// The AI service gives the reader 60 s.
const TIMEOUT_MS = 65_000;

/** A picture others will see is read first, from one minute before PICTURE_READER_FROM, so a clock a few seconds ahead cannot store it unread. */
export const readsPictures = (env: CoreEnv, now: Date = new Date()): boolean => pictureReaderDue(env.PICTURE_READER_FROM, now);

const unavailable = (): HttpError =>
  new HttpError(503, "TEMPORARILY_UNAVAILABLE", "the picture could not be checked right now", { retryAfterSec: 5 });

/** What the AI service answers about a picture. `kinds` is checked where it is used. */
interface PictureAnswer {
  state: string;
  kinds?: unknown;
  image?: unknown;
}

const isAnswer = (value: unknown): value is PictureAnswer => typeof value === "object" && value !== null && "state" in value && typeof value.state === "string";

/** Null when there is no answer about this picture. */
const askAi = async (ctx: Ctx, route: "check" | "mask", mime: string, bytes: Uint8Array): Promise<PictureAnswer | null> => {
  const origin = (ctx.env.AI_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin) {throw unavailable();}
  const headers = new Headers({ "content-type": mime, "x-push-internal": "1", "x-request-id": ctx.rid });
  const secret = (ctx.env.AI_SHARED_SECRET || "").trim();
  if (secret) {headers.set("x-push-ai-secret", secret);}
  const answer: unknown = await (ctx.deps.fetch ?? fetch)(`${origin}/internal/image/${route}`, {
    // A painted picture is read twice.
    method: "POST", headers, body: new Uint8Array(bytes), signal: AbortSignal.timeout(route === "mask" ? 2 * TIMEOUT_MS : TIMEOUT_MS),
  }).then((res) => (res.ok ? res.json() : null)).catch(() => null);
  const found = typeof answer === "object" && answer !== null && "data" in answer ? answer.data : null;
  return isAnswer(found) ? found : null;
};

/** Returns when the picture holds no number that the reader can see; throws the refusal otherwise, so nothing is stored. */
export const assertCleanPicture = async (ctx: Ctx, mime: string, bytes: Uint8Array): Promise<void> => {
  const language = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  const refused = (code: keyof typeof PICTURE_REFUSALS, details: { maskedKinds?: Array<SensitiveKind> } = {}): HttpError =>
    new HttpError(422, code, PICTURE_REFUSALS[code][language], { field: "file", ...details });
  // The reader takes JPEG, PNG and WEBP, and nothing here converts HEIC.
  if (mime === "image/heic") {throw refused("PICTURE_NOT_READABLE");}
  const found = await askAi(ctx, "check", mime, bytes);
  if (found?.state === "CLEAN") {return;}
  if (found?.state === "UNREADABLE") {throw refused("PICTURE_NOT_READABLE");}
  if (found?.state !== "NUMBER") {throw unavailable();}
  throw refused("PICTURE_HOLDS_NUMBER", { maskedKinds: checkedKinds(found.kinds, false) });
};

export const PICTURE_MASK = "/api/v1/internal/picture-mask";

/** POST /api/v1/internal/picture-mask {picture: base64}: for code-api, which can neither reach the AI service nor paint. */
export const answerPictureMask = async (ctx: Ctx): Promise<Response> => {
  const { picture } = await readObject(ctx.request);
  if (typeof picture !== "string") {throw new HttpError(400, "VALIDATION_ERROR", "invalid request body", { field: "picture" });}
  const found = await askAi(ctx, "mask", "application/octet-stream", Uint8Array.from(atob(picture), (char) => char.charCodeAt(0)));
  if (!found) {throw unavailable();}
  return data(200, found, ctx.rid);
};
