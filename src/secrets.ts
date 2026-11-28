// Playwright errors include typed text (`fill("<password>")`), so mask every METRO_PASSWORD_<n>
// as *** in all console output (and in emails, via redact()). Import before anything logs.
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
