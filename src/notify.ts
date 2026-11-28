// Emails via Resend: RESEND_API_KEY. User n's address is NOTIFY_EMAIL_<n> if set (several
// addresses separated by commas), otherwise their club login METRO_EMAIL_<n>.
import { redact } from "./secrets";

const { RESEND_API_KEY, NOTIFY_FROM } = Bun.env;

// Sender on the domain verified in Resend (NOTIFY_FROM overrides it)
const DEFAULT_FROM = "bookBot <bot@paravosotrosjugadores.xyz>";

// User "jorge - 3" → "3" (a bare "3" works too)
export const userNumber = (user: string) => user.split("-").pop()!.trim();

// User n's email addresses (none if they have neither variable)
const addressesOf = (n: string) =>
  (Bun.env[`NOTIFY_EMAIL_${n}`] || Bun.env[`METRO_EMAIL_${n}`] || "")
    .split(",")
    .map((a) => a.trim())
    .filter(Boolean);

// Email only user n (used for /test results). Returns true if Resend accepted it.
export function notify(user: string, subject: string, text: string, html?: string) {
  const n = userNumber(user);
  return send(addressesOf(n), `user ${n}`, subject, text, html);
}

// Email every user (everyone with a METRO_EMAIL_<n> or NOTIFY_EMAIL_<n>) in ONE email, all of them
// in the same `to:`. Used for every booking email (confirmed or failed), so everyone knows what happened.
export function notifyAll(subject: string, text: string, html?: string) {
  const users = new Set(
    Object.keys(Bun.env).flatMap((k) => k.match(/^(?:METRO|NOTIFY)_EMAIL_(\d+)$/)?.[1] ?? []),
  );
  const to = [...new Set([...users].flatMap(addressesOf))];
  return send(to, `users ${[...users].sort().join(", ")}`, subject, text, html);
}

// Send one email to all addresses in `to`. Never throws: a failed email must not stop a booking.
// Everything is run through redact(), so a password can never end up in an email.
async function send(to: string[], who: string, subject: string, text: string, html?: string) {
  if (to.length === 0) {
    console.log(`No email for ${who} (no NOTIFY_EMAIL_<n> or METRO_EMAIL_<n>)`);
    return false;
  }
  if (!RESEND_API_KEY) {
    console.log(`No email sent to ${who}: missing RESEND_API_KEY`);
    return false;
  }
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: NOTIFY_FROM || DEFAULT_FROM,
        to,
        subject: redact(subject),
        text: redact(text),
        html: html && redact(html),
      }),
    });
    if (res.ok) {
      console.log(`Email sent to ${who}: ${subject}`);
      return true;
    }
    console.error(`Email to ${who} failed: ${res.status} ${await res.text()}`);
  } catch (err) {
    console.error(`Email to ${who} failed:`, err);
  }
  return false;
}
