import type { CoreEnv } from "../types.ts";

export interface SmsSender {
  send(phone: string, code: string): Promise<void>;
}

type SmsEnv = Pick<CoreEnv, "APP_ENV" | "PHONE_SMS_MODE" | "SENS_ACCESS_KEY" | "SENS_SECRET_KEY" | "SENS_SERVICE_ID" | "SMS_FROM">;

type SensKeys = { accessKey: string; secretKey: string; serviceId: string; from: string };

const SENS_ORIGIN = "https://sens.apigw.ntruss.com";
const KR_PREFIX = "+82";
const SENS_TIMEOUT_MS = 5000;
const SERVICE_ID_RE = /^[\w:-]+$/;

const sensKeys = (env: SmsEnv): SensKeys | null => {
  const accessKey = (env.SENS_ACCESS_KEY ?? "").trim();
  const secretKey = (env.SENS_SECRET_KEY ?? "").trim();
  const serviceId = (env.SENS_SERVICE_ID ?? "").trim();
  const from = (env.SMS_FROM ?? "").replaceAll(/\D/g, "");
  return accessKey && secretKey && SERVICE_ID_RE.test(serviceId) && from ? { accessKey, secretKey, serviceId, from } : null;
};

const logMode = (env: SmsEnv): boolean => env.PHONE_SMS_MODE === "log" && env.APP_ENV === "development";

const maskPhone = (phone: string): string => `${phone.slice(0, 4)}****${phone.slice(-2)}`;

export const smsConfigured = (env: SmsEnv): boolean => logMode(env) || sensKeys(env) !== null;

const domesticNumber = (phone: string): string => {
  if (!phone.startsWith(KR_PREFIX)) {throw new Error("sens sends to +82 numbers only");}
  return `0${phone.slice(KR_PREFIX.length)}`;
};

const sign = async (secretKey: string, message: string): Promise<string> => {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secretKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(signature)));
};

const sendSens = async (keys: SensKeys, phone: string, code: string, fetchImpl: typeof fetch): Promise<void> => {
  // The service id keeps its colons: SENS signs the path as written in its docs, and a %3A could change what the gateway verifies.
  const path = `/sms/v2/services/${keys.serviceId}/messages`;
  const timestamp = String(Date.now());
  const res = await fetchImpl(`${SENS_ORIGIN}${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(SENS_TIMEOUT_MS),
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "x-ncp-apigw-timestamp": timestamp,
      "x-ncp-iam-access-key": keys.accessKey,
      "x-ncp-apigw-signature-v2": await sign(keys.secretKey, `POST ${path}\n${timestamp}\n${keys.accessKey}`),
    },
    body: JSON.stringify({
      type: "SMS",
      contentType: "COMM",
      countryCode: "82",
      from: keys.from,
      content: `[Push] 인증번호 ${code}`,
      messages: [{ to: domesticNumber(phone) }],
    }),
  });
  if (res.status !== 202) {
    console.error(`[sms] sens status ${res.status} to ${maskPhone(phone)}`);
    throw new Error("sens failed");
  }
};

export const createSmsSender = (env: SmsEnv, fetchImpl?: typeof fetch): SmsSender => ({
  send: async (phone, code) => {
    const keys = sensKeys(env);
    if (keys) {
      try {
        return await sendSens(keys, phone, code, fetchImpl ?? fetch);
      } catch (error) {
        if (error instanceof Error && error.name !== "Error") {console.error(`[sms] sens ${error.name} to ${maskPhone(phone)}`);}
        throw error;
      }
    }
    if (!logMode(env)) {throw new Error("sms not configured");}
    console.info(`[sms] ${phone} ${code}`);
  },
});
