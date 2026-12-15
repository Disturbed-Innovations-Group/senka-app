# Page design brief

The house style for every page Senka publishes — whichever model writes it.
Read once before writing a page; follow it unless the person asked for
something else. The goal: pages from Claude, Astra, Kimi or DeepSeek look like
one family, and every one of them reads well on a phone, in the dark, and
printed.

## The page

- One self-contained HTML document: `<!doctype html>`, `<meta charset="utf-8">`,
  `<meta name="viewport" content="width=device-width, initial-scale=1">`, and a
  `<title>` of two to four words naming the thing ("Weekly cost report", not
  "Report: an overview of…").
- All CSS and JS inline. Fonts only from Google Fonts; scripts only from
  `cdnjs.cloudflare.com` or `cdn.jsdelivr.net/npm/` and only when they earn it
  (a chart library, not a framework for a static report).
- The page runs sandboxed: no cookies, no `localStorage`, no access to Senka.
  Shared state goes through `window.senkaPage` (see the `publish_page` tool).
  Online, that data is a read-only snapshot — design so the page still reads
  when `set` fails.
- No secrets, keys, internal hostnames or personal data the person did not ask
  to publish. An online page is visible to anyone who has its link.

## Poziv tekstualnog modela

Primer je namenjen verziji stranice kojoj je vlasnik uključio model i čiji
Senka okvir podržava `askModel`. Okvir proverava timsku prijavu i traži
potvrdu za korišćenje dodeljene kvote čitaoca. Anonimni gost može da čita
stranicu. Za objavu predvidi da model može biti nedostupan.

```html
<form id="model-question">
  <label for="model-prompt">Pitanje za model</label>
  <input id="model-prompt" required>
  <button type="submit">Pitaj model</button>
  <p id="model-answer" role="status"></p>
</form>
<script>
  const form = document.querySelector('#model-question');
  const prompt = document.querySelector('#model-prompt');
  const button = form.querySelector('button');
  const answer = document.querySelector('#model-answer');

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    if (typeof window.senkaPage?.askModel !== 'function') {
      answer.textContent = 'Model nije dostupan u ovom prikazu.';
      return;
    }

    const text = prompt.value.trim();
    if (text === '') {
      answer.textContent = 'Upiši pitanje za model.';
      return;
    }

    button.disabled = true;
    answer.textContent = 'Čekam odgovor modela…';
    try {
      answer.textContent = await window.senkaPage.askModel({ text });
    } catch (error) {
      answer.textContent = error instanceof Error
        ? error.message
        : 'Model trenutno nije dostupan.';
    } finally {
      button.disabled = false;
    }
  });
</script>
```

Ako je potrebna prijava, dnevni limit je popunjen ili je model nedostupan,
primer prikazuje poruku okvira. Koristi `textContent` za odgovor i grešku,
jer oba stižu kao običan tekst.

## Tokens first

Define colour, type and space once on `:root`, then use only the variables.

```css
:root {
  --bg: #fafaf9; --surface: #ffffff; --ink: #18181b; --ink-2: #52525b; --ink-3: #8a8a93;
  --line: #e4e4e7; --accent: #c2410c; --good: #15803d; --bad: #b91c1c; --warn: #a16207;
  --f-sans: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
  --f-serif: "Instrument Serif", Georgia, serif;   /* headings only, optional */
  --f-mono: "JetBrains Mono", ui-monospace, Consolas, monospace;
  --r: 8px; --gap: 16px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0c0c0e; --surface: #151518; --ink: #f4f4f5; --ink-2: #a1a1aa; --ink-3: #71717a;
    --line: #27272a; --accent: #fb923c; --good: #4ade80; --bad: #f87171; --warn: #facc15;
  }
}
:root[data-theme="dark"] { /* the same dark values */ }
body { background: var(--bg); color: var(--ink); }
```

- `body` always gets an explicit background — a transparent page looks broken
  in a dark viewer.
- One accent. It marks the ONE thing to look at (the key number, the
  recommended option), never decoration.
- Status colours (`--good`, `--bad`, `--warn`) only for status, always with a
  word or icon too — colour alone is not information.

## Type

- Scale: 12 / 14 / 16 (body) / 20 / 28 / 40. Nothing in between.
- Body 16px, line-height 1.55, measure 60–72 characters (`max-width: 68ch`).
- Headings tighter (line-height 1.15–1.25, letter-spacing −0.01 to −0.02em).
- Numbers that are compared: `font-variant-numeric: tabular-nums`.
- Two families at most: one sans for everything, optionally a serif or mono
  for headings or figures.

## Layout

- One centred column, `max-width` 880–1100px, 16px side gutter on phones.
  No horizontal scroll at 360px wide — wide tables scroll inside their own box.
- Built from space and type, not boxes: generous margins, one hairline where a
  card border would go. A card only when the content is a card (a set of
  comparable options).
- Lead with the answer. The first screen says what the page concludes or what
  the reader must do; detail follows.
- Grids collapse to one column under ~640px.

## Content

- A kicker line (small caps, accent) + a headline that says the finding + a
  one-paragraph lede. Then sections.
- Tables for comparisons, with the column that matters right-aligned and
  bolded. Charts only when the shape of the data is the point; label the axis
  and the unit, start bars at zero.
- Dates absolute (2026-10-05), units always.
- Write for the reader, not about yourself: no "I analysed…", no "As an AI".

## Motion and interaction

- Interaction only where it helps (a filter, a checkbox that saves). Every
  control has a visible focus style and a label.
- Respect `prefers-reduced-motion`; transitions ≤ 200ms, no autoplay.

## Print

- `@media print`: white background, black ink, no fixed elements, links shown
  as text, `break-inside: avoid` on cards and table rows.

## Visual work

A page that shows visual work (3D, images, video, how a screen looks) is made
with `publish_page`'s `gallery`, never by hand: every new picture on top, then
per item the new pictures beside the old ones, what changed, what is not done.
One job is one page: the same `id` again is a new version of the same link.

## Before publishing — check

1. 360px wide: nothing overflows, nothing is cut.
2. Dark mode: every text has contrast (4.5:1 body, 3:1 large).
3. The title is a name, the first screen gives the answer.
4. Nothing on the page is secret or personal unless the person asked.
