// First import: masks passwords in all console output
import "./secrets";
import { chromium, type Request } from "playwright";
import { htmlSuccessEmail, plainTextSuccessEmail, successSubject } from "./email-templates";
import { notify, notifyAll, userNumber } from "./notify";

const { SHEET_URL, PORT } = Bun.env as Record<"SHEET_URL" | "PORT", string>;
const TIMEOUT = 15000;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
// The club opens each court 72 h before it starts: Sunday 13:00 opens Thursday 13:00
const OPENS_DAYS_BEFORE = 3;
// Courts start (and open) at :00 and :30; a :30 row needs a trigger at :26
const SLOT_MINUTES = 30;
// Click this long after the court opens, in case the club's clock is slightly behind ours
const OPEN_BUFFER_MS = 250;
// Log in at most this long before opening (= the :56 call): the club's site is slow right before
// the hour, but logs you out after 10 min idle
const LOGIN_BEFORE_MS = 240_000;
// Ignore /book calls earlier than this before an opening (avoids accidental bookings)
const MAX_WAIT_MS = 10 * 60_000;
// Not needed to book: skipped so pages load faster
const TRACKERS =
  /tiktok|facebook|google-analytics|googletagmanager|cloudflareinsights|cookieyes|fonts\.googleapis/;
const SKIP_TYPES = ["image", "media", "font"];

type Login = { email: string; password: string };

// Book the first free court at `hour`, daysAhead days from today, clicking right after opensAt.
// Without opensAt it's a dry run: find the court, never book. Throws a short reason on failure.
async function book(
  login: Login,
  hour: string,
  daysAhead: number,
  opensAt?: number,
): Promise<{ message: string; date: string; pista: string }> {
  const browser = await chromium.launch({
    headless: true,
    args: ["--disable-gpu", "--disable-dev-shm-usage"], // no GPU; /dev/shm is tiny in Docker
  });
  const page = await browser.newPage();
  await page.route("**/*", (route) => {
    const req = route.request();
    const skip =
      SKIP_TYPES.includes(req.resourceType()) || TRACKERS.test(new URL(req.url()).hostname);
    return skip ? route.abort() : route.continue();
  });
  // Status + server time of each club page and data request, to tell a slow club (200 after 25 s)
  // apart from a block (403/429). Path only: query strings can carry session tokens.
  const sentAt = new Map<Request, number>();
  const isClub = (req: Request) =>
    ["document", "xhr", "fetch"].includes(req.resourceType()) &&
    new URL(req.url()).hostname.includes("clubmetropolitan");
  const describe = (req: Request) => {
    const { hostname, pathname } = new URL(req.url());
    return `${req.method()} ${hostname}${pathname} ${Date.now() - (sentAt.get(req) ?? Date.now())} ms`;
  };
  page.on("request", (req) => {
    if (isClub(req)) sentAt.set(req, Date.now());
  });
  page.on("response", (res) => {
    if (isClub(res.request())) console.log(`HTTP ${res.status()} ${describe(res.request())}`);
  });
  page.on("requestfailed", (req) => {
    if (isClub(req)) console.log(`HTTP failed (${req.failure()?.errorText}) ${describe(req)}`);
  });
  try {
    // The club's site can hang just before a court opens, so retry the login while there's time.
    // Logged in = the bookings button, which is only on the profile page.
    const bookingsBtn = page.locator(".botonarea-item.bookings");
    for (let attempt = 1; ; attempt++) {
      try {
        await page.goto("https://clubmetropolitan.com/socios/login?referer=%2Fsocios%2Fperfil%2F", {
          waitUntil: "domcontentloaded",
          timeout: TIMEOUT * 2,
        });
        // A slow earlier try may have logged in after all: then this shows the profile, not the form
        const emailField = page.locator("#email");
        await emailField.or(bookingsBtn).first().waitFor({ state: "visible", timeout: TIMEOUT });
        if (!(await bookingsBtn.isVisible())) {
          await emailField.fill(login.email, { timeout: TIMEOUT });
          await page.fill("#pwd", login.password, { timeout: TIMEOUT });
          await page.click("#wp-submit", { timeout: TIMEOUT });
        }
        await bookingsBtn.waitFor({ state: "visible", timeout: TIMEOUT * 3 });
        break;
      } catch (err) {
        const tooLate = opensAt !== undefined && Date.now() > opensAt - 90_000;
        if (attempt >= 3 || tooLate) throw err;
        const reason = String((err as Error)?.message ?? err).split("\n")[0];
        console.log(`Login try ${attempt} failed (${reason}), trying again`);
      }
    }
    console.log(`Logged in: ${page.url()}`);

    // The booking site's cookie banner can cover buttons
    await page.addLocatorHandler(page.locator("#btnCookiesTodas"), (btn) => btn.click());

    // This button carries the session over to the booking site; #liReservas is on all its pages
    await bookingsBtn.click();
    await page.locator("#liReservas").waitFor({ state: "attached", timeout: TIMEOUT * 3 });
    // The padel page's full load can hang, and sometimes it never shows the date field: reload
    const dateField = page.locator("#dateAALL");
    for (let attempt = 1; ; attempt++) {
      const shown = await page
        .goto(
          "https://clubmetropolitan.provis.es/Reservas/ActividadesLibresHorariosZonas?idActividadLibre=137&integration=False&publico=False&idtipoCliente=0",
          { waitUntil: "commit", timeout: TIMEOUT },
        )
        .then(() => console.log(`On booking site: ${page.url()}`))
        .then(() => dateField.waitFor({ state: "visible", timeout: TIMEOUT }))
        .then(
          () => true,
          () => false,
        );
      if (shown) break;
      const tooLate = opensAt !== undefined && Date.now() > opensAt - 20_000;
      if (attempt >= 4 || tooLate) {
        throw new Error(`Padel page never showed the date field (${attempt} tries)`);
      }
      console.log(`Padel page stuck without the date field, reloading (try ${attempt + 1})`);
    }
    console.log("On booking paddle page");

    // The calendar's script may not be ready yet, so click until it opens
    const today = page.locator("td.day.today");
    for (let i = 0; i < 15 && !(await today.isVisible()); i++) {
      await dateField.click({ timeout: TIMEOUT });
      await today.waitFor({ state: "visible", timeout: 2000 }).catch(() => {});
    }
    const dayCell = today.locator(`xpath=following::td[${daysAhead}]`);
    const date = await dayCell.getAttribute("data-day", { timeout: TIMEOUT });
    await dayCell.click();
    await page.waitForSelector(".hour-collapse", { timeout: TIMEOUT });
    console.log(`Date selected: ${date}`);

    const hourBtn = page
      .locator(`[data-content="${hour}"]:not([disabled]):not(.disabled):visible`)
      .first();
    const pista = await hourBtn.innerHTML({ timeout: TIMEOUT }).then(
      (html) => html.trim(),
      async (err) => {
        // Tells "no free court" apart from "wrong selector"
        const hours = await page
          .locator("[data-content]")
          .evaluateAll((els) =>
            els.map(
              (el) =>
                `${el.getAttribute("data-content")}${el.matches("[disabled], .disabled") ? " (taken)" : ""}`,
            ),
          );
        console.error(`No free ${hour} button. Hours on page: ${hours.join(", ") || "none"}`);
        throw err;
      },
    );

    if (opensAt === undefined) {
      const message = `Test OK: found free court ${date} ${hour} (${pista}). Not booking.`;
      console.log(message);
      return { message, date: date ?? "", pista };
    }

    const msToOpen = Math.max(0, opensAt + OPEN_BUFFER_MS - Date.now());
    console.log(
      `Waiting ${(msToOpen / 1000).toFixed(3)}s until it opens at ${madridTime(opensAt)}`,
    );
    await Bun.sleep(msToOpen);
    console.log(`Booking at ${madridTime(Date.now())} Madrid`);

    await hourBtn.click();
    await page.click("#btnReserva", { timeout: TIMEOUT });
    await page.click("#btnConfirmar", { timeout: TIMEOUT });
    await page.waitForSelector('.swal-text:has-text("Reserva gratuita realizada")', {
      timeout: TIMEOUT,
    });
    const message = `Booked ${date} ${hour} (${pista})`;
    console.log(message);
    return { message, date: date ?? "", pista };
  } catch (err) {
    console.error("Book failed:", err);
    const title = await page.title().catch(() => "?");
    const text = await page
      .locator("body")
      .innerText({ timeout: 3000 })
      .catch(() => "");
    console.error(`Failed at: ${page.url()} | title: ${title}`);
    console.error(`Page text: ${text.replace(/\s+/g, " ").slice(0, 1000)}`);
    await page.screenshot({ path: "/tmp/fail.png", fullPage: true }).catch(() => {});
    process.exitCode = 1;
    // For the email: the error's first line + what the club page says
    const reason = String((err as Error)?.message ?? err).split("\n")[0];
    const pageText = text.replace(/\s+/g, " ").trim().slice(-300);
    throw new Error(`${reason}\nClub page: ${pageText || "(empty)"}\nAt: ${page.url()}`, {
      cause: err,
    });
  } finally {
    await browser.close();
  }
}

function madridParts(t: number) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Madrid",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(t);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

function madridTime(t: number) {
  return new Date(t).toLocaleTimeString("en-GB", {
    timeZone: "Europe/Madrid",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    fractionalSecondDigits: 3,
  });
}

const pad = (n: number) => String(n).padStart(2, "0");

// The next opening and the court it opens, e.g. Thursday 12:56 → opens 13:00, court Sunday 13:00
function nextOpening(now = Date.now()) {
  const m = madridParts(now);
  const secOfDay = m.hour * 3600 + m.minute * 60 + m.second;
  const openSec = (Math.floor(secOfDay / (SLOT_MINUTES * 60)) + 1) * SLOT_MINUTES * 60;
  const opensAt = now - (now % 1000) + (openSec - secOfDay) * 1000;
  // UTC date math, so month ends roll over correctly
  const court = new Date(Date.UTC(m.year, m.month - 1, m.day + OPENS_DAYS_BEFORE) + openSec * 1000);
  return {
    opensAt,
    day: DAYS[court.getUTCDay()]!,
    hour: `${pad(court.getUTCHours())}:${pad(court.getUTCMinutes())}`,
    // 4 when it opens at 00:00 tomorrow
    daysAhead: OPENS_DAYS_BEFORE + (openSec >= 24 * 3600 ? 1 : 0),
  };
}

function loginFor(user: string): Login {
  const n = userNumber(user);
  const email = Bun.env[`METRO_EMAIL_${n}`];
  const password = Bun.env[`METRO_PASSWORD_${n}`];
  if (!email || !password) {
    throw new Error(`Missing METRO_EMAIL_${n} or METRO_PASSWORD_${n} in Railway Variables`);
  }
  return { email, password };
}

// Sheet rows: user,day,hour (e.g. "jorge - 3,Sunday,13:00")
async function readSheet() {
  const csv = await (await fetch(SHEET_URL.replace(/\/edit.*$/, "/export?format=csv"))).text();
  return csv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => {
      const [user = "", day = "", hour = ""] = line.split(",").map((cell) => cell.trim());
      return { user, day, hour: hour.padStart(5, "0") }; // "7:00" → "07:00"
    });
}

async function run() {
  try {
    const next = nextOpening();
    const rows = await readSheet();
    const matches = rows.filter(
      (r) => r.day.toLowerCase() === next.day.toLowerCase() && r.hour === next.hour,
    );
    console.log({ rows, matches });

    if (!matches.length) {
      return console.log(`Nothing to do: no ${next.day} ${next.hour} row in the sheet`);
    }
    for (const r of matches) {
      console.log(`Target: ${r.user}, ${r.day} at ${r.hour} (opens ${madridTime(next.opensAt)})`);
    }

    // Called before :56: wait, or the club logs the idle session out
    const msToLogin = next.opensAt - LOGIN_BEFORE_MS - Date.now();
    if (msToLogin > 0) {
      console.log(`Waiting ${(msToLogin / 1000).toFixed(1)}s to log in`);
      await Bun.sleep(msToLogin);
    }

    // Several users at the same time: book them all at once
    await Promise.all(
      matches.map(async (r) => {
        const court = `${r.day} ${r.hour}`;
        try {
          const { date, pista } = await book(
            loginFor(r.user),
            r.hour,
            next.daysAhead,
            next.opensAt,
          );
          const vars = { name: r.user.split("-")[0]!.trim(), pista, date, hour: r.hour };
          await notifyAll(
            successSubject(vars),
            plainTextSuccessEmail(vars),
            htmlSuccessEmail(vars),
          );
        } catch (err) {
          const reason = (err as Error).message ?? String(err);
          console.error(`Book failed for ${r.user}: ${reason}`);
          await notifyAll(`❌ Booking failed: ${r.user.split("-")[0]!.trim()}, ${court}`, reason);
        }
      }),
    );
  } catch (err) {
    console.error("Run failed:", err);
  }
}

function isJustBeforeOpening() {
  return nextOpening().opensAt - Date.now() <= MAX_WAIT_MS;
}

// Dry run as user n: tomorrow 07:00 is usually free. Emails the result, to check emails too.
const TEST_HOUR = "07:00";
// Test emails only go to user 3 (jorge runs the tests), so the others aren't spammed
const TEST_EMAIL_USER = "3";
const test = async (n: string) => {
  try {
    const { message } = await book(loginFor(n), TEST_HOUR, 1);
    await notify(TEST_EMAIL_USER, `🧪 bookBot test OK (user ${n})`, message);
  } catch (err) {
    const reason = (err as Error).message ?? String(err);
    console.error(`Test failed: ${reason}`);
    await notify(TEST_EMAIL_USER, `🧪 bookBot test failed (user ${n})`, reason);
  }
};

// Local runs: --now (skips the time check), --test <n>
if (Bun.argv.includes("--now")) {
  await run();
  process.exit();
}
if (Bun.argv.includes("--test")) {
  await test(Bun.argv[Bun.argv.indexOf("--test") + 1] ?? "");
  process.exit();
}

// cron-job.org calls /book every hour at :56 Madrid. It wakes the service (Railway serverless);
// we answer at once and book in the background.
let running = false;
Bun.serve({
  port: Number(PORT) || 3000,
  routes: {
    "/book": () => {
      if (!isJustBeforeOpening()) return new Response("Skip: no court opens in the next 10 min");
      if (running) return new Response("Already running");

      running = true;
      // A run hung for 20 min: exit (Railway restarts us) so the next hour isn't blocked
      const killer = setTimeout(() => process.exit(1), 20 * 60 * 1000);
      run().finally(() => {
        clearTimeout(killer);
        running = false;
      });
      return new Response("Started");
    },
    "/test": (req) => {
      const n = new URL(req.url).searchParams.get("user") ?? "";
      try {
        loginFor(n);
      } catch (err) {
        return new Response(`${(err as Error).message}. Use /test?user=<n>`);
      }
      if (running) return new Response("Already running");
      running = true;
      test(n).finally(() => (running = false));
      return new Response(`Test started for user ${n}`);
    },
  },
  fetch: () => new Response("OK"), // health check
});
console.log(`Listening on port ${Number(PORT) || 3000}`);

// TEST_ON_START=<n> tests on every boot. Remove it after: a boot during a :56 call skips that booking.
if (Bun.env.TEST_ON_START && !running) {
  running = true;
  test(Bun.env.TEST_ON_START).finally(() => (running = false));
}
