// The upload check of the AI service, as the database tests fake it.
export type CheckAnswer = { readable: boolean; scannedPage: boolean; residentNumber: boolean; holdsFiles?: boolean; scanText?: string; text: string | null; notRead: string | null };

/** A readable file without a number. */
export const CLEAN: CheckAnswer = { readable: true, scannedPage: false, residentNumber: false, text: null, notRead: null };

export const checkResponse = (answer: CheckAnswer = CLEAN): Response => Response.json({ data: answer });
