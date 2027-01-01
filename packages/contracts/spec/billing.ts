import type { Route, Schema } from "./shared.ts";
import {
  get, post, ref, nullable, obj, arr, str, int, bool, uuid, dateTime, enumOf, body, ok, okPage, okList, noContent, query, pageParams,
  accountType,
} from "./shared.ts";
import { notModified } from "./account.ts";

const usageWindow = [
  query("from", str, "Inclusive start; a date or date-time Date.parse accepts"),
  query("to", str, "Inclusive end"),
  query("bucket", { ...enumOf("day", "week", "month"), default: "month" }, "day and week buckets start in tz; month uses the periods billing uses"),
  query("tz", { type: "string", default: "Asia/Seoul" }, "IANA time zone for day and week buckets. bucket=month ignores it and uses the periods billing uses."),
];

export const routes: Array<Route> = [
  get("core", "/api/v1/billing", {
    tag: "billing",
    summary: "Billing status and credit balance",
    description: "EMPLOYER accounts get the company plan and balance (404 without a company). When a billing write holds the billing row for more than 3 s, the read skips writing this month's plan credits and answers without them; the next read or job writes them. creditsRefillAt is the date to show for the next plan credits; a client must not derive it from the calendar.",
    responses: { 200: ok(ref("BillingStatus")) },
  }),
  post("core", "/api/v1/billing/toss/billing-auth", {
    tag: "billing",
    summary: "Start a Toss Payments card registration",
    description: "EMPLOYER company ADMIN only (403 otherwise), 503 PAYMENTS_DISABLED while payments are closed, 503 NOT_CONFIGURED without TOSS_SECRET_KEY. Returns the company's customerKey (created once, reused) and the price for the Toss SDK requestBillingAuth. Charges nothing.",
    body: body(obj({ planId: enumOf("BASIC", "PRO", "ULTRA") })),
    responses: { 200: ok(obj({ customerKey: str, planId: enumOf("BASIC", "PRO", "ULTRA"), amount: int, orderName: str })) },
  }),
  post("core", "/api/v1/billing/toss/billing-confirm", {
    tag: "billing",
    summary: "Issue a Toss billing key and charge the first month",
    description: "EMPLOYER company ADMIN only. customerKey must be the company's own (403 FORBIDDEN otherwise; 409 INVALID_TRANSITION before billing-auth). Issues the billing key from authKey, charges the plan price now, sets the plan with a one-month period, grants that plan's credits and schedules the next charge at the period end. A plan change charges the new plan at once and restarts the period (no proration). 402 PAYMENT_FAILED (details.code) when Toss declines, 502 PROVIDER_ERROR when the outcome is unknown (the order stays pending and is reconciled with Toss; retrying with the same authKey reuses it and never charges twice). Before a new charge, an earlier attempt whose outcome is unknown is looked up at Toss: paid → that result is returned; still open → 409 PAYMENT_IN_PROGRESS. 409 INVALID_TRANSITION when a newer plan order superseded this one (refunded by an operator).",
    body: body(obj({ authKey: str, customerKey: str, planId: enumOf("BASIC", "PRO", "ULTRA") })),
    responses: { 200: ok(obj({ plan: enumOf("BASIC", "PRO", "ULTRA"), amount: int, receiptUrl: nullable(str) })) },
  }),
  post("core", "/api/v1/billing/toss/topup", {
    tag: "billing",
    summary: "Create a Toss credit top-up order",
    description: "EMPLOYER company ADMIN only. One pack is 1,500 credits for 14,000 KRW; 1 to 20 packs (400 VALIDATION_ERROR, field packs, otherwise). Creates a PENDING order for the Toss SDK requestPayment.",
    body: body(obj({ packs: { type: "integer", minimum: 1, maximum: 20 } })),
    responses: { 200: ok(obj({ orderId: uuid, amount: int, orderName: str, customerKey: str })) },
  }),
  post("core", "/api/v1/billing/toss/topup-confirm", {
    tag: "billing",
    summary: "Confirm a Toss top-up payment",
    description: "EMPLOYER company ADMIN only. 404 NOT_FOUND when the order is not the company's, 400 VALIDATION_ERROR (field amount) when amount differs from the order. Confirms the payment with Toss and grants the credits once per orderId: repeating a confirmed order returns the same result without a second charge or grant. 402 PAYMENT_FAILED, 502 PROVIDER_ERROR.",
    body: body(obj({ paymentKey: str, orderId: uuid, amount: int })),
    responses: { 200: ok(obj({ creditsAdded: int, receiptUrl: nullable(str) })) },
  }),
  post("core", "/api/v1/billing/toss/cancel", {
    tag: "billing",
    summary: "Stop Toss subscription renewal",
    description: "EMPLOYER company ADMIN only. The plan stays until the period end, then the hourly renewal job removes it. 409 INVALID_TRANSITION without an active Toss subscription.",
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/billing/iap/verify", {
    tag: "billing",
    summary: "Verify an App Store / Google Play purchase",
    description: "signedTransaction is required for APP_STORE, purchaseToken for GOOGLE_PLAY. A verified subscription sets the plan. A renewal, upgrade or restore of a subscription this account already holds is idempotent. An App Store purchase names the account it was made for (appAccountToken): 409 PURCHASE_OTHER_ACCOUNT while that account exists, and for a credit pack also after it is gone or asked to be deleted; a subscription of such an account moves to the caller, and a period already paid gives no second credits. A purchase without a name owned by another account is 409 CONFLICT. Top-up products only add credits, once per store transaction (a replay adds nothing); the push-bot top-up (IAP_BOT_PRODUCT_TOPUP) adds 9,000,000 micro-credits, spent after the plan credits; it never expires. 503 BILLING_MISCONFIGURED when the server cannot verify the purchase: no IAP product, an app bundle without its products (or the reverse), or a missing store key or root certificate. The purchase is not rejected; keep the transaction open and retry later. 400 VALIDATION_ERROR means the purchase itself is not valid (bad signature, other bundle, unknown product, expired, revoked). 502 PROVIDER_ERROR when the store request fails.",
    body: body(obj({
      platform: enumOf("APP_STORE", "GOOGLE_PLAY"),
      productId: str,
      signedTransaction: str,
      purchaseToken: str,
    }, ["platform", "productId"])),
    responses: { 200: ok(obj({ plan: nullable(str), periodEndsAt: nullable(dateTime) })) },
  }),
  get("core", "/api/v1/billing/ledger", {
    tag: "billing",
    summary: "Credit ledger",
    description: "EMPLOYER accounts see the company ledger. Rows with amountUsd are past Stripe payments, kept as history (Stripe is no longer offered); new rows come from Toss Payments (amountKrw) or carry only credits. Plan credits are separate rows, one per tier: monthly:YYYY-MM:BASIC|PRO|ULTRA, or period:<subscription>:<period start unix>:BASIC|PRO|ULTRA for a past Stripe period.",
    params: [...pageParams],
    responses: { 200: okPage(ref("LedgerEntry")) },
  }),

  get("core", "/api/v1/ai/usage", {
    tag: "ai",
    summary: "AI usage records",
    params: [
      ...pageParams,
      query("from", str, "Inclusive lower bound on createdAt. Any timestamp Date.parse accepts, including a date with no time."),
      query("to", str, "Inclusive upper bound on createdAt. Any timestamp Date.parse accepts, including a date with no time."),
    ],
    responses: { 200: okPage(ref("AccountAiUsage")) },
  }),
  get("core", "/api/v1/ai/usage/summary", {
    tag: "ai",
    summary: "My AI usage per day, week or month and per model",
    description: "Only the caller's rows. settledMicroCredits sums SETTLED cost_micro_credits; writeOffMicroCredits is the same period's WRITE_OFF ledger total; totalMicroCredits = max(0, settledMicroCredits - writeOffMicroCredits), so a month total equals billing spentMicroCredits. bucket=day and bucket=week start in tz (default Asia/Seoul); bucket=month uses the UTC billing periods and ignores tz. from and to are required ISO dates or date-times, at most 366 days apart. format=csv returns a usage.csv attachment with bucket, model, input_tokens, output_tokens, settled_micro_credits, managed; a cell starting with =, +, -, @, tab or CR gets a leading apostrophe, at most 50000 rows, and more sets X-Truncated: true. 400 VALIDATION_ERROR for a bad bucket, tz, format or date. managed tells whose key paid: false is a Code run on the caller's own API key, one entry per model; true is the key Push provides, one entry per bucket with the model \"Push\". settledMicroCredits of an own-key entry is the server time of its runs.",
    params: [
      ...usageWindow,
      query("format", { ...enumOf("json", "csv"), default: "json" }, "json (default) or a CSV attachment"),
    ],
    responses: {
      200: ok(obj({
        buckets: arr(obj({
          start: dateTime,
          models: arr(obj({ model: str, managed: bool, inputTokens: int, outputTokens: int, settledMicroCredits: int })),
          settledMicroCredits: int,
          writeOffMicroCredits: int,
          totalMicroCredits: int,
        })),
      })),
      400: { description: "VALIDATION_ERROR" },
    },
  }),
  get("core", "/api/v1/ai/usage/export", {
    tag: "ai",
    summary: "My AI usage as CSV",
    description: "Same window as /ai/usage/summary, including tz for day and week buckets and billing periods for month. Columns period_start, model, input_tokens, output_tokens, cost_micro_credits, then one write_off row per period. A cell starting with = + - @ tab or CR gets a leading '. At most 50000 rows; more sets X-Truncated: true.",
    planned: true,
    params: usageWindow,
    responses: {
      200: {
        description: "CSV attachment",
        headers: { "X-Truncated": { schema: { type: "string", enum: ["true"] } }, "Content-Disposition": { schema: str } },
        content: { "text/csv": { schema: str } },
      },
      400: { description: "VALIDATION_ERROR" },
    },
  }),
  get("gateway", "/api/v1/ai/models", {
    tag: "ai",
    summary: "AI model catalog",
    params: [query("provider", enumOf("OPENAI", "OPENROUTER", "CLAUDE", "GEMINI", "GROK"))],
    responses: { 200: okList(ref("AiModel")), 304: notModified },
  }),
];

export const schemas = {
  BillingStatus: obj({
    subscriptionStatus: enumOf("NONE", "ACTIVE", "CANCELED", "PAST_DUE"),
    plan: nullable({ type: "string", enum: ["FREE", "PRO", "ULTRA", "BASIC"], description: "PERSONAL: FREE, PRO or ULTRA. EMPLOYER: BASIC, PRO, ULTRA or null" }),
    periodEndsAt: nullable(dateTime),
    balanceMicroCredits: int,
    reservedMicroCredits: int,
    monthlyMicroCredits: int,
    spentMicroCredits: { type: "integer", description: "Settled usage this UTC month, less what was written off (WRITE_OFF rows), so what was charged" },
    usageByBot: { type: "array", description: "PERSONAL only: this UTC month's settled usage of each Bot, from the jobs that ran in its thread, biggest first. Usage outside a Bot thread and deleted Bots are not listed, so the sum can be below spentMicroCredits. Empty when no Bot used credits.", items: obj({ id: uuid, name: str, usedMicroCredits: int }, ["id", "name", "usedMicroCredits"]) },
    topupMicroCredits: { type: "integer", description: "PERSONAL only: the part of balanceMicroCredits that is push-bot App Store top-up credits (IAP_BOT_PRODUCT_TOPUP, 9,000,000 per purchase). Plan credits are spent first, then top-ups oldest first, so this is the balance up to the unspent top-ups. Purchased credits never expire. 0 without any." },
    audience: accountType,
    source: nullable(enumOf("STRIPE", "TOSS", "APP_STORE", "GOOGLE_PLAY")),
    sourceBundleId: { ...nullable(str), description: "PERSONAL only: the app the store subscription in source was bought in (app.push.mobile for the Push app, app.push.bot for push-bot). Null when source is STRIPE or null. A client whose own bundle differs can say the plan comes from another app instead of offering a second store subscription." },
    paymentsEnabled: { type: "boolean", description: "False while payments are closed (PAYMENTS_ENABLED off): Toss checkout, top-up and iap/verify answer 503 PAYMENTS_DISABLED. Hide every buy button then; a store purchase would charge before verify refuses it." },
    creditsRefillAt: { ...dateTime, description: "When the plan credits are granted next: the first instant of the next UTC calendar month. The first read or AI job from then on writes them. A PERSONAL subscriber whose App Store or Google Play subscription drives the plan gets them per paid store period instead, so this is the end of that period, when its renewal grants the next ones. Absent when there is no such date: a store period end that has passed, a company whose credits follow its Stripe billing period gets them when a renewal invoice is paid, and a company without a plan gets none." },
    provider: { type: "string", enum: ["toss"], description: "EMPLOYER only: the web payment provider." },
    currency: { type: "string", enum: ["KRW"], description: "EMPLOYER only: currency of prices." },
    prices: { ...obj({ BASIC: int, PRO: int, ULTRA: int, pack: int }), description: "EMPLOYER only: KRW per month for each plan, and per 1,500-credit pack." },
    renewsAt: { ...nullable(dateTime), description: "EMPLOYER on a Toss subscription: the next charge. Null when canceled or there is no Toss subscription." },
    canceled: { type: "boolean", description: "EMPLOYER: true when the Toss subscription stops at the end of the period." },
  }, ["subscriptionStatus", "plan", "periodEndsAt", "balanceMicroCredits", "reservedMicroCredits", "monthlyMicroCredits", "spentMicroCredits", "audience", "source", "paymentsEnabled"]),
  LedgerEntry: obj({
    id: uuid,
    type: { type: "string", description: "PURCHASE; REFUND: a refunded credit top-up, negative, at most the credits still unspent, its referenceId is the purchase's; or WRITE_OFF: positive, the credits an AI job used past its hold and the balance, not charged (referenceId writeoff:<jobId>, then writeoff:<jobId>:<n> for a retried job written off again). Not a payment: amountUsd is null." },
    amountMicroCredits: int,
    balanceAfter: int,
    referenceId: nullable(str),
    createdAt: dateTime,
    description: { ...nullable(str), description: "Payment label: {Plan} 월 구독, 크레딧 구매, 크레딧 구매 환불, or 요금제 변경 환급. Null for credit grants and rows written before 2026-11." },
    amountUsd: { ...nullable({ type: "number" }), description: "Amount in USD (cents / 100), negative for a refund to the Stripe balance. Null when the row is not a Stripe payment or the payment was not in USD." },
    receiptUrl: { ...nullable(str), description: "Stripe hosted invoice or charge receipt. Null when unknown." },
    amountKrw: { type: "integer", description: "Present only on a Toss Payments charge: the amount in KRW, with currency KRW. amountUsd is null then." },
    currency: { type: "string", enum: ["KRW"], description: "Present only with amountKrw." },
  }, ["id", "type", "amountMicroCredits", "balanceAfter", "referenceId", "createdAt", "description", "amountUsd", "receiptUrl"]),
  AccountAiUsage: obj({
    id: uuid,
    operationId: nullable(uuid),
    provider: { type: "string", description: "ANTHROPIC or OPENAI for a Code run on the caller's own API key, else \"Push\"." },
    model: { type: "string", description: "The model id for a Code run on the caller's own API key, else \"Push\"." },
    managed: { type: "boolean", description: "true: the key Push provides; false: the caller's own API key." },
    inputTokens: int,
    outputTokens: int,
    costMicroCredits: int,
    status: { type: "string", enum: ["RESERVED", "SETTLED", "RELEASED"] },
    createdAt: dateTime,
  }),
  AiModel: obj({
    provider: {
      ...enumOf("OPENAI", "OPENROUTER", "CLAUDE", "GEMINI", "GROK"),
      description: "Model family routed through OpenRouter. The only key is OPENROUTER_API_KEY.",
    },
    model: str,
    label: str,
    available: bool,
    supportedEfforts: arr(enumOf("LOW", "MEDIUM", "HIGH", "MAX")),
  }),
} satisfies Record<string, Schema>;
