import { checkedKinds } from "../../../packages/contracts/src/sensitive-kinds.ts";
import type { SensitiveKind } from "../../../packages/contracts/src/sensitive-numbers.ts";
import { HttpError } from "./http.ts";
import { langOf } from "./reply-lang.ts";
import type { CoreEnv, Ctx } from "./types.ts";

// The AI service gives the reader 60 s.
const TIMEOUT_MS = 65_000;

/** A picture others will see is read first. Any value but "on" counts as off: only the test server has a reader. */
export const readsPictures = (env: CoreEnv): boolean => env.PICTURE_READER === "on";

const SENTENCES = {
  PICTURE_HOLDS_NUMBER: {
    ko: "사진에 주민등록번호나 카드 번호 같은 번호가 보여요. 번호를 가리고 다시 올려 주세요.",
    en: "This picture shows a number, such as an ID or card number. Cover it and upload it again.",
  },
  PICTURE_NOT_READABLE: {
    ko: "사진에 있는 글자를 확인하지 못했어요. 더 선명한 JPG나 PNG 사진으로 올려 주세요.",
    en: "We couldn't check what is in this picture. Upload a sharper JPG or PNG.",
  },
} as const;

const unavailable = (): HttpError =>
  new HttpError(503, "TEMPORARILY_UNAVAILABLE", "the picture could not be checked right now", { retryAfterSec: 5 });

/** Returns when the picture holds no number that the reader can see; throws the refusal otherwise, so nothing is stored. */
export const assertCleanPicture = async (ctx: Ctx, mime: string, bytes: Uint8Array): Promise<void> => {
  const language = langOf(ctx.request.headers.get("accept-language"), ctx.user.locale);
  const refused = (code: keyof typeof SENTENCES, details: { maskedKinds?: Array<SensitiveKind> } = {}): HttpError =>
    new HttpError(422, code, SENTENCES[code][language], { field: "file", ...details });
  // The reader takes JPEG, PNG and WEBP, and nothing here converts HEIC.
  if (mime === "image/heic") {throw refused("PICTURE_NOT_READABLE");}
  const origin = (ctx.env.AI_ORIGIN || "").trim().replace(/\/+$/, "");
  if (!origin) {throw unavailable();}
  const headers = new Headers({ "content-type": mime, "x-push-internal": "1", "x-request-id": ctx.rid });
  const secret = (ctx.env.AI_SHARED_SECRET || "").trim();
  if (secret) {headers.set("x-push-ai-secret", secret);}
  const answer: unknown = await (ctx.deps.fetch ?? fetch)(`${origin}/internal/image/check`, {
    method: "POST", headers, body: new Uint8Array(bytes), signal: AbortSignal.timeout(TIMEOUT_MS),
  }).then((res) => (res.ok ? res.json() : null)).catch(() => null);
  const found = typeof answer === "object" && answer !== null && "data" in answer ? answer.data : null;
  const state = typeof found === "object" && found !== null && "state" in found ? found.state : null;
  if (state === "CLEAN") {return;}
  if (state === "UNREADABLE") {throw refused("PICTURE_NOT_READABLE");}
  if (state !== "NUMBER") {throw unavailable();}
  const kinds = typeof found === "object" && found !== null && "kinds" in found ? found.kinds : undefined;
  throw refused("PICTURE_HOLDS_NUMBER", { maskedKinds: checkedKinds(kinds, false) });
};
