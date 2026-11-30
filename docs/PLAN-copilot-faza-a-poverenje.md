# Spec: Copilot upravljanje — Faza A „Poverenje"

Datum: 2026-11-13 · Status: SPEC (kod nije menjan) · Repo: Senka (ovaj) + Stvorio (`~/Documents/GitHub/stvorio-development`)

Izvor faza: objavljena analiza „Copilot upravljanje sadržajem" (2026-11-13), sekcija „Predloženi redosled":
**Faza A — poverenje: predlozi 1, 2 i 3.** Sledeće: [Faza B](PLAN-copilot-faza-b-proizvodni-krug.md), [Faza C](PLAN-copilot-faza-c-skaliranje.md).

**Cilj:** posle svakog Copilot poteza korisnik i Senka ZNAJU šta je stvarno primenjeno u generatoru, gde je
posao u svakom trenutku, i koliko će sledeći klik koštati — pre nego što se potroši ijedan kredit.

---

## 1. Izmereno stanje (iz koda, 2026-11-13)

| Šta | Gde | Kako radi danas |
|---|---|---|
| Senka javlja uspeh pre nego što pročita odbijene akcije | Senka `src/copilot-bridge.ts` 1814–1817 | `observe({ ok: true ... })` se zove PRE čitanja `dropped` i `saveError`; oba idu samo u daemon log. |
| Server samo čisti akcije, ne primenjuje ih | Stvorio `supabase/functions/copilot-agent-bridge/index.ts` 302–399 | `sanitizeCopilotResult` → `dropped` = akcije koje allowlist ne poznaje. Stanje generatora server ne menja. |
| Akcije primenjuje BROWSER i već zna ishod po akciji | Stvorio `src/hooks/useGeneratorChat.ts` 39 (`ActionApplyResult`), `src/lib/copilot-agent/useCopilotActions.ts` 76 | Rezultat po akciji (primenjeno / razlog) postoji i crta se u panelu, ali se NE vraća serveru ni Senki. |
| Statusi poteza | Stvorio migracija `20260928120000_copilot_agent_bridge.sql` (`copilot_agent_turns.status`, `copilot_agent_events.kind IN status/action/done/error`); Senka `copilot-bridge.ts` 1662 | Senka šalje slobodan tekst („Senka is working on it…"). Nema imenovanih stanja; potez se završava na `done` — pre klika i rendera. |
| „Run it" dugme | Senka `copilot-bridge.ts` 166 (`propose_generate {note?}`) | Nudi dugme bez cene i bez provere da li je setup izvodljiv. |
| Cena i posao rendera | Stvorio `model_pricing` + `pricing_settings`, kroz `_shared/pricing-service.ts` → `generation-billing.ts` | `quoteCredits` čita aktivni red modela, rezoluciju, audio i globalnu maržu; isti tok puni `quoted_credits` i `pricing_version` kad posao nastane. Nema još bezbednog preflight ulaza bez posla. |
| Kreditno stanje u briefu | Senka `copilot-bridge.ts` 961–967 (`copilotContext`, `contextErrors`) | Saldo stiže; cena konkretnog setupa ne. |

---

## 2. Obim

**U obimu**
1. **Action receipt** (predlog 1): browser vraća ishod svake akcije; Senka ga čita pre nego što potez proglasi uspešnim.
2. **Jedinstven statusni tok** (predlog 2): imenovana stanja od poruke do „čeka klik", sa jednim `correlationId`.
3. **Preflight** (predlog 3): provera izvodljivosti i cena setupa pre „Run it".

**Van obima** (druge faze): praćenje rendera posle klika i rezultat u thread-u (B/4) · jedinstvena approval
politika (B/5) · ocena rezultata (B/8) · handoff paket, capability contract, dashboard (C).
Stanja `rendering / ready / failed` se u Fazi A samo REZERVIŠU u rečniku; puni ih Faza B.

---

## 3. Zahtevi

### A1 — Action receipt
- A1.1 Browser posle primene akcija šalje receipt: po akciji `{ index, type, outcome: applied | rejected | skipped, reason? }` + `stateHash` stanja generatora posle primene.
- A1.2 Receipt se čuva uz potez (novo polje na `copilot_agent_turns`, npr. `receipt jsonb`, `receipt_at`).
- A1.3 Senka čita receipt novom bridge akcijom (`receipt`, po `turnId`) sa kratkim čekanjem (predlog: do 10 s posle `complete`). Isteklo čekanje = `receipt: missing`, nikad „uspeh".
- A1.4 `observe()` se zove TEK posle receipta; observation nosi `applied` / `rejected` po akciji. Serverski `dropped` i `saveError` ulaze u isti zapis umesto u log.
- A1.5 Ako je ijedna akcija `rejected`, chat dobija jedan iskren red („Nisam uspela da postavim X: razlog") — kao nova poruka/događaj u istom thread-u, ne tiha ispravka stare.
- A1.6 Sledeći potez istog thread-a dobija u briefu poslednji receipt („prošli put odbijeno: …").
- A1.7 Stari browser (bez receipta) i stari Senka klijent nastavljaju da rade: receipt je opcioni dodatak, verzionisan (`receiptVersion: 1`).

### A2 — Statusni tok
- A2.1 Rečnik stanja: `queued → claimed → preparing → answered → actions_applied | actions_partial → awaiting_run` (+ `failed`, `fallback`, `cancelled`). Rezervisano za Fazu B: `rendering`, `ready`, `render_failed`.
- A2.2 Svaki `event` kind `status` nosi i `state` (iz rečnika) pored slobodnog `text`; nepoznat `state` server odbija (400).
- A2.3 `correlationId` = `turnId` poteza; nosi ga svaki događaj, receipt i (Faza B) `generation_jobs.correlation_id`.
- A2.4 Stvorio panel prikazuje stanje, ne samo tekst; Senkin rail za Copilot sesiju prikazuje isto stanje.
- A2.5 „Gotovo" u UI znači tačno jedno od: `actions_applied` (setup gotov) ili `awaiting_run` (čeka klik). Nikad za asset.

### A3 — Preflight
- A3.1 Nova provera na Stvoriju (bridge akcija ili MCP alat `preflight_generation`): ulaz = generator + trenutni setup (model, trajanje, rezolucija, broj izlaza, reference, dužina prompta); izlaz = `{ ok, problems[], quote: { credits, pricingVersion, validUntil }, balance, unlimited }`.
- A3.2 Cena dolazi iz `model_pricing` i `pricing_settings` kroz postojeći Stvorio `quoteCredits` tok, isti onaj koji `generation-billing.ts` koristi za `generation_jobs.quoted_credits`; ne iz skill teksta i ne iz procene modela.
- A3.3 `propose_generate` se nudi samo uz svež `ok` preflight; dugme prikazuje cenu („Run it · 42 kredita"). Bez preflighta ili sa `problems` → dugmeta nema, a razlog se kaže.
- A3.4 Quote ima rok (predlog: 5 min). Istekao quote na kliku → preflight se ponavlja; ako se cena promenila, korisnik to vidi pre trošenja.
- A3.5 Preflight NE rezerviše kredite i NE pravi `generation_jobs` red.
- A3.6 Klik ostaje korisnikov (pravilo iz `kit/room/stvorio-core/SKILL.md`: Copilot nikad sam ne troši kredite).

---

## 4. Interfejsi i podaci

| Interfejs | Strana | Promena |
|---|---|---|
| `POST copilot-agent-bridge { action: "receipt", turnId }` | Stvorio (novo) | Vraća `{ receipt \| null, receiptVersion }`. |
| Browser → server: upis receipta | Stvorio (`useGeneratorChat.ts`, RPC ili insert pod RLS-om vlasnika poteza) | Novo; koristi postojeći `ActionApplyResult[]`. |
| `event.payload` | oba | + `state`, + `correlationId`. |
| `claim` odgovor | Stvorio | + `lastReceipt` (za A1.6), + `bridgeContract: { receipt: 1, states: 1, preflight: 1 }` da Senka zna šta sme da očekuje. |
| `preflight_generation` | Stvorio (novo), Senka ga zove iz Copilot poteza | Vidi A3.1. |
| `propose_generate` | Senka `COPILOT_ACTIONS` + Stvorio vocabulary | + `quote { credits, pricingVersion, validUntil }`. |
| `RoomObservation` | Senka `src/cloud.ts` 180 + Senka Cloud tabela | + `receipt` (sažet: brojevi applied/rejected + razlozi), `outcome` dobija `partial`. |
| Migracija | Stvorio | `copilot_agent_turns.receipt`, `receipt_at`; provera `state` u događajima. Migracija + ship manifest kao par (odluka „Migracija i ship manifest nastaju kao jedan par pre commita"). |

---

## 5. Zavisnosti

- Nema prethodne faze. Faza A je preduslov za B (lineage koristi `correlationId` i receipt) i C (dashboard broji receipt ishode).
- Redosled unutar faze: A2 (rečnik + `correlationId`) → A1 (receipt) → A3 (preflight). A3 može paralelno sa A1.
- Posao dira dva repoa: nije gotov dok oba nisu pomerena (odluka „Posao koji dira više repoa je jedan posao").
- Produkcija (migracija, edge funkcija, frontend) ide tek na `ship it`.

---

## 6. Kriterijumi prihvatanja (proverljivi)

1. Test (Senka, `copilot-bridge.test.ts`): `complete` vrati `dropped: ["x"]` → observation ima `outcome: 'partial'` i NEMA observation `done` pre čitanja receipta.
2. Test: receipt sa jednom `rejected` akcijom → u chat ode tačno jedna dodatna poruka sa razlogom; sledeći brief sadrži „prošli put odbijeno".
3. Test: receipt ne stigne u roku → zapis `receipt: missing`, potez nije „done/applied".
4. Test (Stvorio): browser bez receipt podrške + nova Senka, i novi browser + stara Senka — oba poteza se završavaju kao danas.
5. Test: `event` sa `state` van rečnika → 400; svaki događaj jednog poteza nosi isti `correlationId`.
6. Uživo (preview): u panelu se vidi niz `claimed → preparing → actions_applied → awaiting_run` za jedan image potez.
7. Test: `propose_generate` bez `quote` ili sa isteklim `validUntil` se ne crta kao dugme.
8. Uživo: cena na dugmetu = `quoted_credits` posla koji nastane posle klika (isti setup, isti `pricingVersion`), mereno na 3 modela (slika, video, audio).
9. Preflight ne menja saldo i ne pravi red u `generation_jobs` (upit pre/posle).
10. Ciljani Senka testovi (`copilot-bridge`, `copilot-session`, `copilot-kind`, `copilot-dispatch`, `room-loop`) ostaju zeleni.

---

## 7. Otvorena pitanja

1. ~~Gde tačno živi cena po modelu na serveru?~~ **PROVERENO 2026-11-13:** `quoteCredits` u `_shared/pricing-service.ts` čita aktivni `model_pricing` red i `pricing_settings`; `generation-billing.ts` njime puni `quoted_credits` i `pricing_version`. **Ostaje implementaciono pitanje:** izdvojiti isti tok u preflight bez stvaranja posla i bez rezervacije kredita.
2. Receipt upisuje browser direktno (RLS) ili kroz edge funkciju? Predlog: edge/RPC, da validacija bude na jednom mestu.
3. Koliko Senka čeka receipt (10 s predlog) — i da li zatvoren tab znači `missing` ili `cancelled`?
4. ~~Dodatna poruka o odbijenoj akciji (A1.5): ko je piše?~~ **ODLUČENO 2026-11-13 (vlasnik): browser je sastavlja iz receipta, bez modela.** Predlog zamene ide uz sledeći korisnikov potez, kad Copilot u briefu vidi „prošli put odbijeno" (A1.6).
5. ~~Da li ugrađeni (ne-Senkin) Copilot dobija isti receipt i statuse?~~ **ODLUČENO 2026-11-13 (vlasnik): za sada samo Senkin tok;** ugrađeni se proširuje u zasebnom koraku posle merenja. Ograničenje: kad browser pređe na ugrađeni Copilot, receipt i imenovana stanja nestaju — izmeriti koliko je to često pre proširenja.
