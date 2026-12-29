// The fixed lines of a queued chat job. They follow the language of the app that sent it (`payload.lang`,
// core's `langOf`), never that of the message: the AI service says its own lines the same way.

import type { Ctx } from "./types.ts";

export type Lang = "en" | "ko";

export type Text = string | { ko: string; en: string };

export const said = (text: Text, lang: Lang): string => (typeof text === "string" ? text : text[lang]);

export const waitingText = (lang: Lang): string => (lang === "en" ? "Waiting" : "대기 중");

export const aheadText = (lang: Lang, ahead: number): string =>
  lang === "en" ? `${ahead} ahead of you` : `앞에 ${ahead}개 대기`;

export const langOf = (acceptLanguage: string | null, userLocale: string | null | undefined): Lang => {
  const first = (acceptLanguage ?? "").split(",")[0]?.trim().toLowerCase() ?? "";
  if (first.startsWith("ko")) {return "ko";}
  if (first === "" || first.startsWith("*")) {return (userLocale ?? "").toLowerCase().startsWith("en") ? "en" : "ko";}
  return "en";
};

export const requestLang = (ctx: Pick<Ctx, "request" | "user">): Lang =>
  langOf(ctx.request.headers.get("accept-language"), ctx.user?.locale);
