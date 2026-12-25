// The fixed lines of a queued chat job. They follow the language of the app that sent it (`payload.lang`,
// core's `langOf`), never that of the message: the AI service says its own lines the same way.

export type Lang = "en" | "ko";

export const waitingText = (lang: Lang): string => (lang === "en" ? "Waiting" : "대기 중");

export const aheadText = (lang: Lang, ahead: number): string =>
  lang === "en" ? `${ahead} ahead of you` : `앞에 ${ahead}개 대기`;