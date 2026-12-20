import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { classifyByRules, classifyWithAi } from "../../src/mail-classification.ts";
import type { MailCategory, MailMessage } from "../../src/mail-classification.ts";
import { ctxFor, parseJson } from "../../test-support/recorder.ts";
import { checkEvalEnvironment, UnsafeEvalEnvironment } from "../safety.ts";

type EvalMessage = MailMessage & { expected: MailCategory };
type EvalCases = { messages: Array<EvalMessage>; fakeAi: Record<string, MailCategory> };

type Recall = { expected: number; hit: number; missed: Array<string>; recall: number };

export type MailEvalResult = {
  total: number;
  interview: Recall;
  result: Recall;
  ruleOnly: { interview: number; result: number };
  passed: boolean;
};

const CASES = parseJson<EvalCases>(
  readFileSync(new URL("./cases.json", import.meta.url), "utf8"),
);

const recallOf = (
  messages: Array<EvalMessage>,
  predicted: Map<string, MailCategory | null>,
  category: MailCategory,
): Recall => {
  const wanted = messages.filter((message) => message.expected === category);
  const missed: Array<string> = [];
  for (const message of wanted) {
    if (predicted.get(message.id) !== category) {missed.push(message.id);}
  }
  return {
    expected: wanted.length,
    hit: wanted.length - missed.length,
    missed,
    recall: wanted.length === 0 ? 1 : (wanted.length - missed.length) / wanted.length,
  };
};

const fakeAiFetch = (fakeAi: Record<string, MailCategory>): typeof fetch =>
  async (input, init) => {
    if (String(input) !== "https://ai.test/internal/mail/classify") {
      return new Response("{}", { status: 404 });
    }
    const body = parseJson<{ messages?: Array<{ id?: string }> }>(String(init?.body ?? "{}"));
    const categories: Record<string, MailCategory> = {};
    for (const message of body.messages ?? []) {
      const id = String(message.id ?? "");
      if (fakeAi[id]) {categories[id] = fakeAi[id];}
    }
    return Response.json({ data: { categories } });
  };

/**
 * X-02: 100 Korean messages through the production rules, with ambiguous mail going to the
 * light-model endpoint's fixture answers. Pass line: INTERVIEW and RESULT recall >= 0.95.
 */
export const runMailEval = async (env: NodeJS.ProcessEnv = process.env): Promise<MailEvalResult> => {
  checkEvalEnvironment(env);
  const messages = CASES.messages;
  const ruleVerdicts = new Map(messages.map((message) => [message.id, classifyByRules(message)]));
  const ambiguous = messages.filter((message) => !ruleVerdicts.get(message.id)?.certain);
  const ctx = ctxFor(
    {
      query: async () => ({ rows: [], rowCount: 0 }),
      fetch: fakeAiFetch(CASES.fakeAi),
    },
    { APP_ENV: "test", AI_ORIGIN: "https://ai.test", AI_SHARED_SECRET: "eval" },
    new Date("2026-12-19T00:00:00Z"),
  );
  const fromAi = await classifyWithAi(ctx, ambiguous);
  const predicted = new Map<string, MailCategory | null>();
  const ruleOnly = new Map<string, MailCategory | null>();
  for (const message of messages) {
    const verdict = ruleVerdicts.get(message.id);
    ruleOnly.set(message.id, verdict?.certain ? verdict.category : null);
    predicted.set(message.id, verdict?.certain ? verdict.category : fromAi.get(message.id) ?? null);
  }
  const interview = recallOf(messages, predicted, "INTERVIEW");
  const result = recallOf(messages, predicted, "RESULT");
  const ruleInterview = recallOf(messages, ruleOnly, "INTERVIEW");
  const ruleResult = recallOf(messages, ruleOnly, "RESULT");
  return {
    total: messages.length,
    interview,
    result,
    ruleOnly: { interview: ruleInterview.recall, result: ruleResult.recall },
    passed:
      messages.length >= 100 && interview.recall >= 0.95 && result.recall >= 0.95,
  };
};

const main = async (): Promise<void> => {
  try {
    const result = await runMailEval();
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    process.exit(result.passed ? 0 : 1);
  } catch (error) {
    if (error instanceof UnsafeEvalEnvironment) {
      process.stderr.write(`eval safety: ${error.message}\n`);
      process.exit(2);
    }
    throw error;
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}