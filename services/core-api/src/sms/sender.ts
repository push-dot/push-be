import type { CoreEnv } from "../types.ts";

export interface SmsSender {
  /** `sendId` names the send in the logs, here and in sms-api; the number never does. */
  send(phone: string, code: string, sendId: string): Promise<void>;
}

type SmsEnv = Pick<CoreEnv, "APP_ENV" | "PHONE_SMS_MODE" | "SMS_API_ORIGIN" | "DISPATCH_SECRET">;

type SmsApi = { url: string; secret: string };

const SMS_API_TIMEOUT_MS = 8000;

const smsApi = (env: SmsEnv): SmsApi | null => {
  const origin = (env.SMS_API_ORIGIN ?? "").trim().replace(/\/+$/, "");
  const secret = env.DISPATCH_SECRET ?? "";
  return origin && secret ? { url: `${origin}/sms-api/send`, secret } : null;
};

const logMode = (env: SmsEnv): boolean => env.PHONE_SMS_MODE === "log" && env.APP_ENV === "development";

export const smsConfigured = (env: SmsEnv): boolean => logMode(env) || smsApi(env) !== null;

const sendViaApi = async (api: SmsApi, phone: string, code: string, sendId: string, fetchImpl: typeof fetch): Promise<void> => {
  const res = await fetchImpl(api.url, {
    method: "POST",
    signal: AbortSignal.timeout(SMS_API_TIMEOUT_MS),
    headers: { "content-type": "application/json", "x-push-sms-api-secret": api.secret },
    body: JSON.stringify({ to: phone, text: `[Push] 인증번호 ${code}`, id: sendId }),
  });
  if (!res.ok) {
    console.error(`[sms] sms-api status ${res.status} for send ${sendId}`);
    throw new Error("sms-api failed");
  }
};

export const createSmsSender = (env: SmsEnv, fetchImpl?: typeof fetch): SmsSender => ({
  send: async (phone, code, sendId) => {
    const api = smsApi(env);
    if (api) {
      try {
        return await sendViaApi(api, phone, code, sendId, fetchImpl ?? fetch);
      } catch (error) {
        if (error instanceof Error && error.name !== "Error") {console.error(`[sms] sms-api ${error.name} for send ${sendId}`);}
        throw error;
      }
    }
    if (!logMode(env)) {throw new Error("sms not configured");}
    console.info(`[sms] ${phone} ${code}`);
  },
});
