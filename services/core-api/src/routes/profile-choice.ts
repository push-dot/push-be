import { fieldError } from "../http.ts";

/** The optional `profilePublic` of a sign-in step. It counts only when the request makes a new personal account. */
export const profilePublicOf = (body: { profilePublic?: unknown }): boolean | undefined => {
  const value = body.profilePublic;
  if (value !== undefined && typeof value !== "boolean") {throw fieldError("profilePublic", "must be a boolean");}
  return value;
};

/** The account insert and its setting as one statement, so no account is made without it. */
export const withProfileChoice = (insertUser: string, param: number): string =>
  `WITH made AS (${insertUser} RETURNING id), setting AS (INSERT INTO user_settings (user_id, profile_public) SELECT id, $${param}::boolean FROM made) SELECT id FROM made`;
