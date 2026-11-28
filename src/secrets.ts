// Never print or email a password.
// Playwright errors include what the bot was typing (e.g. `fill("<the password>")`), so printing an
// error can leak it. This file replaces every METRO_PASSWORD_<n> value with *** in every console line,
// and notify.ts runs every email through redact() too. Import it before anything else logs.
const PASSWORDS = Object.entries(Bun.env)
  .filter(([key, value]) => /^METRO_PASSWORD_\d+$/.test(key) && value)
  .map(([, value]) => value!);

export const redact = (text: string) =>
  PASSWORDS.reduce((t, password) => t.split(password).join("***"), text);

for (const level of ["log", "info", "warn", "error"] as const) {
  const print = console[level].bind(console);
  console[level] = (...args: unknown[]) =>
    print(redact(args.map((a) => (typeof a === "string" ? a : Bun.inspect(a))).join(" ")));
}
