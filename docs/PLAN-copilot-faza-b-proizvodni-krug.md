# Spec: Copilot upravljanje — Faza B „Zatvoren proizvodni krug"

Datum: 2026-11-13 · Status: SPEC (kod nije menjan) · Repo: Senka (ovaj) + Stvorio (`~/Documents/GitHub/stvorio-development`)

Izvor faza: objavljena analiza „Copilot upravljanje sadržajem" (2026-11-13), sekcija „Predloženi redosled":
**Faza B — zatvoren proizvodni krug: predlozi 4, 5 i 8.** Prethodna: [Faza A](PLAN-copilot-faza-a-poverenje.md). Sledeća: [Faza C](PLAN-copilot-faza-c-skaliranje.md).

**Cilj:** svaki render ima poznato poreklo (koji Copilot potez ga je pripremio), svaka akcija ima isti nivo
kontrole na svakom ulazu, i ocena gotovog rezultata se vraća u ono iz čega tim uči.

---

## 1. Izmereno stanje (iz koda, 2026-11-13)

| Šta | Gde | Kako radi danas |
|---|---|---|
| Observation ne zna za render | Senka `src/room-observer.ts` 89 (`observationFrom`), `src/cloud.ts` 180 (`RoomObservation`) | Polja: zahtev, odgovor, akcije, `outcome: done / failed / corrected`. Nema posla, asseta, cene, trajanja ni ocene. |
| Posao rendera ima mesto za vezu | Stvorio `generation_jobs` (`correlation_id uuid`, `request_snapshot`, `quoted_credits`, `status`, `asset_id`, `error_code`) | Svaki canonical image zahtev obavezno šalje UUID; današnji Image Generator stavlja isti nov UUID u `idempotencyKey` i `correlationId`. Polje je slobodno za Copilot `turnId`, ali idempotency mora ostati poseban. |
| Potez se završava pre klika | Stvorio `copilot-agent-bridge/index.ts` 302–399 | `copilot_agent_turns.status = done` na odgovoru; ništa posle toga ne stiže u thread ni Senki. |
| Pravila o potvrdi su rasuta | Senka `copilot-bridge.ts` (brief: „Do NOT generate… unless asked"), `COPILOT_ACTIONS` 111–230 (`shown` tekstovi), `kit/room/stvorio-core/SKILL.md` („You never start a generation"), `src/prompt-page.ts` (pregled pre slanja), `src/copilot-tools.ts` 35–48 (allowlist alata) | Pet mesta, delom protivrečna (brief dozvoljava generisanje na izričit zahtev; core skill ga zabranjuje uvek). |
| Pregled prompta samo za dva generatora | Senka `src/prompt-page.ts` 135 | Slanje prihvata samo `image` i `video`. |
| Ocena rezultata | — | U Stvorio migracijama nije nađena tabela ocena asseta; digest (`src/room-digest.ts`) uči samo iz razgovora. |

---

## 2. Obim

**U obimu**
1. **Lineage** (predlog 4): Copilot potez → klik → `generation_jobs` → asset → ishod nazad u thread i u observation.
2. **Jedna approval politika** (predlog 5): tabela klasa akcija, jedno mesto, sprovedena kodom na obe strane.
3. **Ocena rezultata** (predlog 8): kratak razlog na assetu, vezan za lineage, ulazi u dnevni digest.

**Van obima:** handoff paket (C/6) · kreativna pravila po folderu ili eventu (predlog 7, izbačen) · mašinski capability contract za modele i limite
(C/9; ovde se uvodi samo polje klase akcije) · dashboard (C/10) · automatski izbor modela na osnovu ocena
(ova faza samo SAKUPLJA) · Copilot koji sam pokreće render (ostaje zabranjeno).

---

## 3. Zahtevi

### B1 — Lineage
- B1.1 „Run it" i ručni Generate klik posle Copilot poteza upisuju `generation_jobs.correlation_id = correlationId` poteza (Faza A, A2.3) dok je setup isti kao posle receipta (`stateHash` iz A1.1). Ako je korisnik posle toga ručno menjao setup, veza ostaje ali nosi `modifiedAfterCopilot: true`.
- B1.2 Stanja rezervisana u Fazi A se pune: `rendering` (posao postoji), `ready` (asset), `render_failed` (sa `error_code`).
- B1.3 Ishod stiže u thread kao događaj/poruka sistema: asset, model, trajanje rendera, naplaćeni krediti, ili greška — bez novog modelskog poteza.
- B1.4 Senka dobija ishod (bridge akcija `outcomes` po `since`, ili u sledećem `claim` kao `pendingOutcomes`) i dopunjuje observation istog `turn_ref`: `job`, `asset`, `renderOutcome`, `credits`, `renderMs`, `errorCode`.
- B1.5 Sledeći potez thread-a u briefu dobija poslednji ishod („poslednji render: uspeo / pao sa X"), da Copilot ne predlaže isti setup koji je upravo pao.
- B1.6 Jedan potez može imati više poslova (broj izlaza, ponovljen klik); svi nose isti `correlationId`.
- B1.7 Lineage ne nosi sadržaj tuđeg rada članu koji nema pristup folderu (isti doseg kao `access: mine / shared / team` u `src/copilot-sessions.ts`).

### B2 — Approval politika
- B2.1 Četiri klase: `free` (bez troška, povratno → primeni odmah) · `spend` (troši kredite → samo korisnikov klik uz preflight iz Faze A) · `publish` (šalje ili premešta sadržaj van generatora, npr. `save_to_folder`, slanje prompta → primeni uz vidljiv pregled) · `forbidden` (brisanje → ne postoji kao akcija).
- B2.2 Svaka akcija u vocabulary-ju nosi `approval` klasu. Izvor istine je Stvorio (`_shared/copilot-vocabulary.ts`); Senkin `COPILOT_ACTIONS` je samo fallback i test proverava da se klase poklapaju.
- B2.3 Brief i `stvorio-core` skill dobijaju JEDNU istu rečenicu o trošenju; protivrečna formulacija „unless asked" se uklanja. Izmena room skilla ide kroz postojeći tok predloga (`room_review`), ne ručno.
- B2.4 Sprovodi kod, ne tekst: browser odbija `spend` akciju koja nije došla kroz klik; Senka odbija da u odgovor stavi akciju bez klase.
- B2.5 Ista klasa važi na sva tri ulaza: Stvorio panel, `run_in_copilot` iz Senka sesije (`src/copilot-dispatch.ts`), prompt stranica.
- B2.6 Izuzetak koji već postoji ostaje i imenuje se: vlasnikova obična Senka sesija sme da pokrene render kroz produkcijski alat (pravilo „Video generation" u `CLAUDE.md`) — to je vlasnikov nalog u Senki, ne Copilot potez.

### B3 — Ocena rezultata
- B3.1 Na assetu nastalom iz Copilot lineage-a: palac gore/dole + najviše jedan razlog iz fiksne liste (`identitet`, `kadar`, `tekst`, `pokret`, `boja`, `tehnički kvar`, `drugo`) + opcioni kratak tekst.
- B3.2 Implicitni signali se beleže bez pitanja: asset sačuvan u Library / izabran kao pobednik, ponovljen render istog setupa, ispravka u sledećem potezu.
- B3.3 Ocena se vezuje za `correlationId` i stiže Senki istim putem kao ishod (B1.4); observation dobija `rating`, `ratingReason`.
- B3.4 Dnevni digest (`src/room-digest.ts`) dobija ocene grupisane po modelu i razlogu, uz veličinu uzorka; predlog izmene skilla mora navesti uzorak („7 od 9 video rendera na modelu X: pokret").
- B3.5 Ocena je dobrovoljna, jedan klik, nikad ne blokira rad.
- B3.6 Tekst ocene prolazi isto redigovanje kao observation (`share-redact.ts`).

---

## 4. Interfejsi i podaci

| Interfejs | Strana | Promena |
|---|---|---|
| `generation_jobs.correlation_id` | Stvorio | Puni se iz Copilot `correlationId`; + `copilot_modified boolean`. |
| Događaji poteza posle `done` | Stvorio | Novi tok za `rendering / ready / render_failed` (današnji `copilot_agent_events` ima terminalni `done` — ili nova tabela `copilot_outcomes`, vidi pitanje 1). |
| `POST copilot-agent-bridge { action: "outcomes", since }` | Stvorio (novo) | `[{ correlationId, jobId, assetId?, status, credits, renderMs, errorCode?, rating?, ratingReason? }]`. |
| `claim` odgovor | Stvorio | + `lastOutcome` za thread. |
| Vocabulary stavka | Stvorio → Senka | + `approval: free / spend / publish`. |
| `RoomObservation` | Senka `src/cloud.ts` + Senka Cloud | + polja iz B1.4 i B3.3; dopuna postojećeg reda po `turn_ref` (upsert), ne novi red. |
| Tabela ocena | Stvorio (novo) | `asset_feedback(asset_id, user_id, correlation_id, verdict, reason, note, created_at)`, RLS: svoj red. |
| Digest brief | Senka `src/room-digest.ts` `digestBrief` | + sekcija ishoda i ocena. |

---

## 5. Zavisnosti

- **Od Faze A (obavezno):** `correlationId` (A2.3), rezervisana stanja (A2.1), receipt + `stateHash` (A1.1) za B1.1, preflight/quote (A3) za klasu `spend`.
- B2 ne zavisi od B1 i može prvi. B3 zavisi od B1 (ocena bez lineage-a nema za šta da se veže).
- Dva repoa + Senka Cloud šema (observation polja); produkcija tek na `ship it`.

---

## 6. Kriterijumi prihvatanja (proverljivi)

1. Uživo (DEV/preview): potez → „Run it" → red u `generation_jobs` ima `correlation_id` = id poteza (upit po objektu, ne po logu).
2. Test: ručna izmena setupa posle receipta, pa klik → `copilot_modified = true`.
3. Uživo: po završetku rendera thread dobija sistemsku poruku sa assetom i naplaćenim kreditima; kod pada — sa `error_code`. Bez modelskog poteza (broj redova u `copilot_agent_turns` nepromenjen).
4. Test (Senka): `outcomes` odgovor dopunjuje observation istog `turn_ref`; nema drugog reda.
5. Test: sledeći brief posle palog rendera sadrži red o tom padu.
6. Test (Senka): svaka stavka `COPILOT_ACTIONS` ima `approval`; test poredi sa klasom iz turn vocabulary-ja i pada na razlici.
7. Test (Stvorio): `spend` akcija koja stigne u odgovoru bez klika ne pokreće posao (`generation_jobs` broj redova isti).
8. Pretraga: u briefu i u `kit/room/stvorio-core/SKILL.md` postoji tačno jedna formulacija pravila o trošenju; „unless" varijante nema.
9. Uživo: palac dole + razlog na assetu → red u `asset_feedback` sa `correlation_id`; sutrašnji digest brief sadrži tu ocenu sa uzorkom.
10. Član bez pristupa folderu ne dobija tuđ ishod ni ocenu (test dosega).

---

## 7. Otvorena pitanja

1. Ishodi posle `done`: proširiti `copilot_agent_events` (danas ima terminalni seq) ili nova tabela `copilot_outcomes`? Predlog: nova tabela — ne dira postojeći ugovor poteza.
2. ~~Ko danas puni `generation_jobs.correlation_id`?~~ **PROVERENO 2026-11-13:** canonical image klik šalje svež UUID kao oba `idempotencyKey` i `correlationId`; edge ga obavezno prosleđuje u `create_generation_job`. **Odluka za implementaciju:** zadržati postojeću kolonu za Copilot `turnId` (oba su UUID), ali `idempotencyKey` ostaje zaseban UUID; nova kolona nije potrebna.
3. Ocena samo na assetima iz Copilot toka, ili na svim assetima? Predlog: svi, ali u digest idu samo oni sa lineage-om.
4. Koliko dugo se čuva veza potez–posao–ocena (retention) i sme li je videti admin tima za članove?
5. Klasa `publish`: da li pregled prompta (`prompt-page.ts`) treba proširiti na audio / 3D / storyboard u ovoj fazi, ili ostaje image/video?
6. Da li „pobednik" (B3.2) već postoji kao pojam u Stvoriju, ili je signal samo „sačuvano u Library"?
