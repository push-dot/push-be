/** Why the upload check could not read a file whole. Such a file is refused, so nothing is stored that nobody has looked at. */
export type NotRead = "LOCKED_OR_DAMAGED" | "TOO_LONG";

const NOT_READ = {
  LOCKED_OR_DAMAGED: {
    ko: "파일을 열 수 없어요. 암호를 풀고 다시 저장해서 올려 주세요.",
    en: "We couldn't open this file. Save it again without a password and upload it.",
  },
  TOO_LONG: {
    ko: "파일이 너무 길어서 끝까지 읽지 못했어요. 나눠서 올려 주세요.",
    en: "This file is too long to read to the end. Split it and upload the parts.",
  },
} as const;

/** A file with a page that is a picture of text: nobody has looked at what that page holds. */
const SCANNED_PAGE = {
  ko: "그림으로만 된 페이지가 있어서 그 내용을 읽지 못했어요. 모든 페이지에 글자가 있는 파일로 올려 주세요.",
  en: "A page of this file is a picture that nobody could read. Upload a file with text on every page.",
} as const;

export const scannedPageMessage = (language: "ko" | "en"): string => SCANNED_PAGE[language];

export const isNotRead = (value: unknown): value is NotRead => value === "LOCKED_OR_DAMAGED" || value === "TOO_LONG";

export const notReadMessage = (reason: NotRead, language: "ko" | "en"): string => NOT_READ[reason][language];
