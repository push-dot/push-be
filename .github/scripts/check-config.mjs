const SECRET_NAMES = [
  "AI_SHARED_SECRET",
  "INTERNAL_API_SECRET",
  "CODE_HMAC_SECRET",
  "INTERNAL_JOB_TOKEN",
  "DISPATCH_SECRET",
  "ADMIN_TOKEN",
];

export function configProblems(env) {
  const problems = [];
  for (const name of SECRET_NAMES) {
    const value = env[name]?.trim();
    if (value && value.length < 16) {
      problems.push(`${name}: must be at least 16 characters; set a longer secret`);
    }
  }
  const origin = env.CORE_ORIGIN?.trim();
  if (origin) {
    let url;
    try {
      url = new URL(origin);
    } catch {
      url = null;
    }
    if (!url || url.protocol !== "https:" || !url.hostname) {
      problems.push("CORE_ORIGIN: must be an https URL with a host");
    }
  }
  return problems;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const problems = configProblems(process.env);
  if (problems.length === 0) {
    process.stdout.write("config formats ok\n");
  } else {
    const level = process.env.STAGE === "production" ? "warning" : "error";
    for (const problem of problems) {
      process.stdout.write(`::${level} title=Deploy config::${problem}\n`);
    }
    process.exit(level === "warning" ? 0 : 1);
  }
}