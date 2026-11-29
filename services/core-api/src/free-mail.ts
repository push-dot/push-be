import { HttpError } from "./http.ts";

export const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "naver.com", "daum.net", "hanmail.net", "kakao.com",
  "outlook.com", "hotmail.com", "icloud.com", "yahoo.com",
]);

// A company's domain comes from its employer accounts' emails, so employer emails must be company mail.
export const requireCompanyMail = (email: string): void => {
  if (FREE_MAIL.has(email.slice(email.lastIndexOf("@") + 1).toLowerCase())) {
    throw new HttpError(422, "FREE_MAIL_DOMAIN", "company email required", { field: "email" });
  }
};
