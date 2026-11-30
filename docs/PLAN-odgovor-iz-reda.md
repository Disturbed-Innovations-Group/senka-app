# Plan: Odgovori tamo gde vidiš zastoj (`docs/PLAN-odgovor-iz-reda.md`)

Datum: 2026-11-28 · Status: PLAN (bez izmena koda) · Repo: Senka

---

## 1. Cilj

Omogućiti vlasniku da u listi sesija koje čekaju na njegovu odluku (gornja traka zastoja u levom rail-u i sam red sesije u rail-u) odmah vidi **tačan tekst pitanja ili zastoja** i da **odgovori ili odobri direktno iz tog reda (inline)** — bez prebacivanja fokusa i dok mu je trenutna aktivna sesija i dalje otvorena na ekranu.

Uzor je **Grok Build Agent Dashboard** (`https://docs.x.ai/build/features/dashboard.md`, pročitan 2026-11-28):
- Sesije su pregledno izdvojene po stanju (*Needs input*, *Working*, *Idle*, *Completed*, *Failed*), pri čemu red koji čeka na korisnika prikazuje poslednju aktivnost u *peek* prikazu.
- Iz samog pregleda vlasnik može odmah da otkuca odgovor ili da na *permission prompts* i pitanja sa ponuđenim opcijama odgovori direktno iz reda (uključujući brz izbor opcija tasterima sa brojevima `1`–`9`), dok `Enter` otvara celu sesiju samo kada vlasnik zaista želi da pređe u nju.

U Senki vlasnik drži 5–10 sesija otvorenih paralelno. Kada sesija B stane na pitanje ili odobrenje dok vlasnik radi u sesiji A, danas mora da klikne na sesiju B (čime napušta sesiju A, učitava transkript sesije B i gubi kontekst na ekranu), odgovori u sesiji B, pa se vrati u sesiju A. Cilj ovog plana je da sesija A ostane otvorena i netaknuta, a da se zastoj u sesiji B reši na licu mesta u rail-u.

---

## 2. Postojeće stanje

*(Napomena o fajlovima iz opisa zadatka: glob pretragom `src/*rail*` utvrđeno je da u `src/` ne postoje produkcijski `src/rail-*.ts` moduli, već isključivo test fajlovi `src/rail-*.test.ts` koji pomoću `lift()` izvlače funkcije iz `web/app.js`. Sva produkcijska logika rail-a živi u `web/app.js`, `src/session-state.ts`, `src/state.ts`, `src/owner-tools.ts`, `src/stop-card.ts` i `src/daemon.ts`.)*

### 2.1. Kako se na daemon-u računa stanje sesije i tekst poslednjeg ishoda

1. **Čitanje poslednjeg ishoda iz transkripta (`src/state.ts`, linije 1353–1437):**
   - `Store.list()` prolazi kroz `.jsonl` fajlove sesija i od kraja niza `snap.records` traži poslednji zapis `r.t === 'outcome'` koji nije sistemska beleška (`!isTurnNote(r.status)`).
   - Ako pre njega (gledano od kraja) postoji `r.t === 'user'` ili `'flush'`, potez je u toku i `lastOutcome` ostaje `undefined` (linije 1355–1369).
   - Inače `Store.list()` u `SessionListing.lastOutcome` pakuje `{ status: r.status, report: r.report, openSteps, planWaits }` (linije 1359–1366, interfejs `SessionListing` na linijama 1414–1437).
   - **Važno zapažanje:** Za `status === 'blocked'` (kada sesija čeka odobrenje alata/komande), daemon upisuje poseban zapis `t: 'approval'` sa poljima `{ fingerprint, reason, call, granted: false }` odmah posle `outcome` zapisa (`src/daemon.ts`, linije 6688–6697), ali `Store.list()` u `src/state.ts` danas **ne izdvaja** taj poslednji neodobreni `approval` zapis.

2. **Određivanje stanja i vrste zastoja (`src/session-state.ts`, linije 34–279):**
   - `SessionState` (`'running' | 'attention' | 'question' | 'done-open' | 'done' | 'paused' | 'exhausted' | 'idle'`, linije 34–42) i `StopKind` (linije 68–77).
   - `endsWithQuestion(report)` (linije 120–130), `nextIsOwnersDecision(report)` (linije 153–155) i `awaitsOwner(report)` (linije 162–165) proveravaju da li `report` sadrži `<!-- senka:form `, završava se znakom pitanja van kompas linija, ili u `➡️ SLEDEĆE:` traži odluku vlasnika.
   - `sessionState(input)` (linije 213–278) vraća `{ state: 'attention', why: 'approval' }` za `last.status === 'blocked'`, `{ state: 'attention', why: 'review' }` za `heldProposal`, a za `last.status === 'done'` uz `awaitsOwner(last.report)` vraća `{ state: 'question' }` (linija 270).
   - `stopKind(st, last)` (linije 79–96) prevodi stanje u jedinstvenu reč zastoja (`'approval'`, `'review'`, `'question'`, `'plan'`, `'production'`, `'exhausted'`, `'interrupted'`, `'stopped'`, itd.).

3. **Slanje klijentu kroz `/api/status` (`src/daemon.ts`, linije 2910–2940 i 15054–15095):**
   - `statusSessionRows()` (`src/daemon.ts`, linije 2910–2940) privremeno zadržava `lastOutcome` na svakom redu.
   - Međutim, u handleru za `GET /api/status` (`src/daemon.ts`, linija 15054), prilikom mapiranja `liveRows.map(({ lastOutcome, ...row }) => { ... })`, polje `lastOutcome` se **destrukturira i odbacuje** pošto se izračunaju `st = sessionState(...)` i `stop = stopKind(st, lastOutcome ?? null)` (linije 15055 i 15078).
   - Posledica: klijent u `state.sessions` dobija `state`, `why` i `stop`, ali **ne dobija ni tekst pitanja (`lastOutcome.report`), ni `fingerprint` / `reason` za `approval`, ni `proposalId` za `review`**, sve dok vlasnik ne klikne na sesiju i ne pozove `GET /api/session/:id?slim=1` (`src/daemon.ts`, linije 16288–16341; `src/session-slim.ts`, linije 28–47).

### 2.2. Kako se u UI-ju danas prikazuju brojač i lista sesija koje čekaju

1. **Pil zastoja po sesiji (`web/app.js`, `stopPill(s, busy)` na linijama 6088–6116):**
   - Mapira `s.stop` u `{ kind, label, tone, title }` (npr. `approval` → `['Approve', 'warn', ...]`, `question` → `['Answer', 'warn', ...]`, `plan` → `['Plan ready', 'warn', ...]`).

2. **Brojač i padajuća lista na vrhu rail-a (`web/app.js`, `renderSessions()` na linijama 6727–6810):**
   - Računa niz `stops` nad svim sesijama (`state.sessions`) čiji `stopPill` nije `null`, nije `tone === 'calm'` i nije u `state.stopsCleared` (`localStorage` ključ `stops-cleared` oblika `${s.id}:${pill.kind}`, linije 6755–6763).
   - Ako je `stops.length > 0`, crta dugme `.fo-rail-stops` sa tekstom `"${stops.length} stopped — waiting on you"` (linije 6765–6770) unutar `.fo-rail-stops-wrap` (`wrap._key = 'rail-stops'`, linije 6776–6780) i listu `.fo-rail-stops-menu` (linije 6782–6809).
   - Svaka stavka `.fo-rail-stops-item` danas prikazuje samo `open.textContent = "${x.pill.label} · ${x.s.title || x.s.id.slice(0, 8)}"` i dugme `×` (`.fo-rail-stops-clear`). Klik na stavku poziva `openSession(x.s.id)` (linija 6792) — dakle **menja aktivnu sesiju** i ne prikazuje tekst pitanja.
   - Stilovi za `.fo-rail-stops-wrap`, `.fo-rail-stops` i `.fo-rail-stops-menu` su u `web/app.css` na linijama 4807–4822 (meni se otvara na `:hover` i `:focus-within`).

3. **Red sesije u rail-u (`web/app.js`, `drawRow()` na linijama 7028–7418):**
   - Na linijama 7397–7406 crta pil `.fo-row-merge.fo-row-ask` sa tekstom `stop.label` (`Approve`, `Answer`, itd.).
   - Klik na taj pil (`ask.onclick`, linija 7404) danas izvršava `void openSession(s.id)` — opet prebacuje vlasnika sa trenutne sesije na tu sesiju.
   - Jedina akcija u rail-u koja danas **ne menja** aktivnu sesiju jeste klik na ikonicu stanja za `paused` / `exhausted` sesiju (`stateIcon` u `web/app.js`, linije 6063–6076), koji poziva `resumeSession(s.id)` (`web/app.js`, linije 13576–13594) i šalje `POST /api/session/${id}/send` sa `{ text: 'nastavi', detach: true }` bez promene `state.sessionId`.
   - Očuvanje DOM čvorova pri osvežavanju na svakih 15 s radi `keepUnchanged(live, fresh)` (testirano u `src/rail-keep-rows.test.ts`, linije 1–107), dok ponašanje `.fo-row-ask` i `.fo-rail-stops` testira `src/rail-ask-button.test.ts` (linije 1–169).

### 2.3. Kako pitanje nastaje i kako odgovor danas stiže sesiji

1. **Nastanak pitanja i forme (`src/owner-tools.ts`, linije 271–430 i `src/stop-card.ts`, linije 1–194):**
   - Alat `ask_owner` prolazi kroz `judgeQuestion()` (`src/owner-tools.ts`, linije 374–430) i proizvodi izveštaj koji počinje sa `<!-- senka:ask -->` (`ASK_CARD_MARK`, linija 310) i opcionim `<!-- senka:form {"questions":[...]} -->` (`ASK_FORM_OPEN`, linije 312, 340–342).
   - Kada `done` alat vrati `questions` (npr. kod plana), `withQuestionForm(report, raw)` (`src/owner-tools.ts`, linije 350–353; `src/tools.ts`, linija 1186) dopisuje isti `<!-- senka:form ... -->` na kraj izveštaja.
   - Za odobrenja i greške postoji i strukturirana kartica `StopCard` (`src/stop-card.ts`, `approvalCard` na linijama 124–136, `questionCard` na linijama 178–193).

2. **Parsiranje i prikaz pitanja u otvorenoj sesiji (`web/app.js`, linije 974–1105 i 11215–11417):**
   - `askForm(report)` (`web/app.js`, linije 974–1063, testirano u `src/ask-form.test.ts`, linije 1–171) čita pitanja iz 4 izvora: (1) `<!-- senka:form ... -->` JSON komentara, (2) `<!-- senka:ask -->` kartice sa `**Question:**` i listom opcija, (3) proznog pitanja koje se završava sa `?` praćenog sa bar 2 stavke liste, ili (4) sekcije `## Pitanja` u planu. Vraća `{ questions: [{ id, text, options, multiSelect, allowOther }] }` ili `null`.
   - `answerText(form, answers)` (`web/app.js`, linije 1093–1105) formatira izabrane opcije i slobodan unos u poruku `"My answers to your question(s):\n\n1. <pitanje>\n   Answer: <odgovor>"`.
   - Problem za odgovor iz reda: `openAskForm(form, btn)` (`web/app.js`, linije 11288–11417) na klik na `"Send answers"` (linije 11404–11406) upisuje tekst u **globalni** composer aktivne sesije (`input.value = msg; void send();`), a `send()` (`web/app.js`, linije 13146–13283) uvek šalje na `state.sessionId` (linije 13182, 13237) i crta balončić u `log` trenutne sesije!

3. **Slanje odobrenja (`approval`) u otvorenoj sesiji (`web/app.js`, linije 8975–8987 i 12126–12217):**
   - Pri otvaranju sesije, replay petlja nalazi poslednji neodobreni `t: 'approval'` zapis za blokirani ishod (`web/app.js`, linije 8982–8986) i crta `approvalActions(pending)` (linija 12126).
   - Klik na `"Approve"` prvo šalje `POST /api/session/${sid}/approve` sa `{ fingerprint, reason }` (`web/app.js`, linije 12182–12185 → `src/daemon.ts`, linije 16816–16829 i `this.approve()` na liniji 10053), a zatim u `resume(sid)` (linije 12136–12165) poziva `sayForOwner("Approved: ...")`.
   - Problem za odgovor iz reda: `sayForOwner(text)` (`web/app.js`, linije 11922–11938) i `resume(sid)` rade isključivo ako je `state.sessionId === sid` (linija 12140: ako je u međuvremenu otvorena druga sesija, `resume` odbija da pošalje poruku jer `sayForOwner` koristi globalni `input` i `send()`).
   - Na sličan način, supervizorski pregled kada čeka na vlasnika (`src/review-pending-answer.test.ts`, linije 1–529) ili odbijeni potez (`POST /api/session/${state.sessionId}/accept-review`, `web/app.js` linija 12100, `src/daemon.ts` linije 16838–16862) vezan je za `state.sessionId`.

---

## 3. Predložene izmene po koracima

### Korak 1: Izdvajanje sažetka zastoja iz transkripta (`src/state.ts` i `src/session-state.ts`)

1. **`src/state.ts` — proširenje `Store.list()` i `SessionListing` (oko linija 1353–1437):**
   - U petlji koja čita `snap.records` od kraja (linije 1355–1369), pored `lastOutcome`, zapamtiti:
     - `outcomeAt`: vremensku oznaku (`r.at`) ili indeks zapisa poslednjeg `outcome`-a (služi kao jedinstveni `stopId` tog zastoja).
     - `pendingApproval`: ako je `lastOutcome?.status === 'blocked'`, pronaći prateći `t: 'approval'` zapis posle poslednjeg `user` zapisa koji nema kasniji `granted: true` za isti `fingerprint` (isto pravilo kao `pendingApprovalOf` u `src/mcp-server.ts`, linije 423–430) i sačuvati `{ fingerprint: r.fingerprint, reason: r.reason }`.
   - U `SessionListing.lastOutcome` dodati `readonly at: string` i na `SessionListing` dodati opciono `readonly pendingApproval?: { readonly fingerprint: string; readonly reason: string }`.

2. **`src/session-state.ts` — nova čista funkcija `pendingPromptOf(st, last, pendingApproval)`:**
   - Dodati interfejs `PendingPrompt`:
     ```ts
     export interface PendingPrompt {
       readonly stopId: string; // npr. `${last.at}:${kind}` ili fingerprint
       readonly kind: 'question' | 'plan' | 'approval';
       readonly summary: string; // kratak tekst pitanja za red u rail-u (do 240 znakova)
       readonly report?: string; // pun tekst za askForm() kod 'question' i 'plan'
       readonly approval?: { readonly fingerprint: string; readonly reason: string };
     }
     ```
   - Kako `pendingPromptOf` gradi `PendingPrompt`:
     - Za `st.state === 'question'` ili `stopKind === 'plan'` (kada `awaitsOwner(last.report)` ili `last.planWaits === true`): iz `last.report` izvlači čisto pitanje (poslednji red sa `?`, ili `**Question:** ...` iz `<!-- senka:ask -->`, ili prvo pitanje iz `<!-- senka:form ... -->`) u `summary`, a `report` prosleđuje da bi klijentski `askForm(report)` mogao da nacrta radio/checkbox opcije ili polje za odgovor. `stopId` je `last.at`.
     - Za `st.state === 'attention' && st.why === 'approval'` (uz prisutan `pendingApproval`): `summary` je kratak opis iz `approvalCard(pendingApproval.reason, '', '').why` (`src/stop-card.ts`, linija 124) ili `pendingApproval.reason`, a `approval` nosi `{ fingerprint, reason }`. `stopId` je `pendingApproval.fingerprint`.
     - Za ostala stanja vraća `undefined`.

### Korak 2: Prosleđivanje `pendingPrompt` u `GET /api/status` i zaštita od duplog slanja (`src/daemon.ts`)

1. **`src/daemon.ts` — `GET /api/status` (oko linija 15054–15095):**
   - U `liveRows.map(({ lastOutcome, pendingApproval, ...row }) => ...)`, pozvati `const prompt = st.state === 'running' ? undefined : pendingPromptOf(st, lastOutcome ?? null, pendingApproval);`.
   - U povratni objekat reda sesije dodati `...(prompt === undefined ? {} : { pendingPrompt: prompt })`.
   - Na ovaj način klijent dobija `s.pendingPrompt` samo za sesije koje zaista stoje i čekaju odgovor ili odobrenje (obično 0–3 sesije), pa `GET /api/status` ostaje brz i lak, bez slanja `lastOutcome.report` za završene sesije.

2. **`src/daemon.ts` — idempotentna provera `replyToStopId` u `POST /api/session/:id/send` (oko linija 16354–16470):**
   - Dozvoliti opciono polje `replyToStopId?: string` u JSON telu `POST /api/session/:id/send`.
   - Kada je `replyToStopId` prosleđen:
     - Ako je sesija već u `this.busy.has(id)` (potez je već krenuo), umesto `enqueue` (koji bi ubacio dupli odgovor u već pokrenut potez!) vratiti `409 { ok: false, alreadyAnswered: true, error: 'this question was already answered' }`.
     - Proveriti poslednji zapis u `target.records`: ako je posle `outcome`-a sa tim `at` (ili posle `approval` zapisa sa tim `fingerprint`-om) već upisan novi `t: 'user'` zapis, vratiti `409 { ok: false, alreadyAnswered: true, error: 'this question was already answered' }`.
   - Time daemon garantuje da odgovor iz reda nikada ne može da se pošalje dvaput niti da se spoji (`join`) u tuđi potez.

### Korak 3: Slanje odgovora i odobrenja iz pozadine bez promene aktivne sesije (`web/app.js`)

1. **Nova funkcija `sendInlineAnswer(sessionId, stopId, text)` u `web/app.js` (pored `resumeSession`, oko linije 13595):**
   - **Ne dira** `state.sessionId`, `input.value`, `attached`, `state.sending`, niti `log` otvorene sesije (osim ako je `sessionId === state.sessionId`, kada se ponaša usklađeno sa otvorenom sesijom).
   - Vodi sopstvenu mapu `state.inlineSending = new Set()` (po `sessionId`), tako da ne blokira composer aktivne sesije A dok šalje odgovor sesiji B.
   - Šalje:
     ```js
     await host.api(`/api/session/${sessionId}/send`, {
       method: 'POST',
       body: JSON.stringify({ text, detach: true, replyToStopId: stopId }),
     });
     ```
   - Po uspehu dodaje `sessionId` u `state.running` (da pil i forma iz reda odmah nestanu pre sledećeg status poll-a) i poziva `await refreshStatus()`.

2. **Nova funkcija `approveInline(sessionId, approval, allow)` u `web/app.js` (izdvojena zajednička logika iz `approvalActions` na linijama 12126–12217):**
   - Ako je `allow === true`:
     - Ako postoji `host.confirm`, traži potvrdu za `approval.reason`.
     - Poziva `POST /api/session/${sessionId}/approve` sa `{ fingerprint: approval.fingerprint, reason: approval.reason }`.
     - Odmah zatim poziva `sendInlineAnswer(sessionId, approval.fingerprint, "Approved: " + approval.reason + ". Send the blocked call again unchanged...")` — ka **ciljnoj sesiji `sessionId`**, bez zahteva da `state.sessionId === sessionId`!
   - Ako je `allow === false`:
     - Poziva `sendInlineAnswer(sessionId, approval.fingerprint, tr("Not approved: ...", "Nije odobreno: ..."))`.

### Korak 4: Prikaz teksta pitanja i inline odgovora u rail-u (`web/app.js` i `web/app.css`)

1. **Komponenta `drawInlineResponder(session, pill, onDone)` u `web/app.js`:**
   - Prima objekat sesije `s` (koji nosi `s.pendingPrompt`) i vraća DOM element `.fo-inline-ask`:
     - **Tekst pitanja (`.fo-inline-ask-text`):** Prikazuje `s.pendingPrompt.summary` (a ako `askForm(s.pendingPrompt.report)` vrati više pitanja, prikazuje aktivno pitanje `1 / N`).
     - **Slučaj A — Pitanje sa ponuđenim opcijama (`askForm(s.pendingPrompt.report)` ima `options.length > 0`):**
       - Crta dugmad opcija (`.fo-inline-ask-opt`) sa oznakama `1`, `2`, ... (po uzoru na Grok Build dashboard, dok je fokus u `.fo-inline-ask`, pritisak na taster `1`–`9` bira tu opciju) i kratko polje za slobodan unos (`Other…`) ako je `allowOther !== false`.
       - Za više pitanja (`questions.length > 1`) vodi korak `at` (`1 of N` → `Next` → `Send`), i šalje formatirani odgovor kroz `answerText(form, answers)` u `sendInlineAnswer(s.id, s.pendingPrompt.stopId, msg)`.
     - **Slučaj B — Otvoreno pitanje ili plan (`kind === 'question'` ili `'plan'` bez opcija):**
       - Crta kompaktno polje `<textarea class="fo-inline-ask-input" rows="2">` i dugme `Send` (plus brze akcije iz `actionButtons(s.pendingPrompt.report)` ako ih model nudi, ili dugme `Accept plan` kada je `kind === 'plan'`). `Enter` (bez `Shift`) šalje odgovor kroz `sendInlineAnswer(s.id, s.pendingPrompt.stopId, val)`.
     - **Slučaj C — Odobrenje (`kind === 'approval'`):**
       - Crta kratak razlog (`s.pendingPrompt.summary`) i dva dugmeta: `Approve` (`.fo-btn.fo-primary`) i `No, find another way` (`.fo-btn`), koja pozivaju `approveInline(s.id, s.pendingPrompt.approval, true/false)`.
     - **Link za ceo kontekst:** Pored dugmadi stoji tiho dugme `Open session` koje poziva `openSession(s.id)` ako vlasnik ipak želi da pročita ceo transkript pre odluke.
   - Svi klikovi i tasteri unutar `.fo-inline-ask` pozivaju `ev.stopPropagation()` kako klik u polje za unos ili na opciju nikada ne bi okinuo `open.onclick` na redu sesije.

2. **Ugradnja u gornju listu zastoja (`.fo-rail-stops-menu` u `renderSessions()`, `web/app.js` linije 6782–6809):**
   - U svakom `.fo-rail-stops-item` redu:
     - Ispod naslova `${x.pill.label} · ${x.s.title}`, ako postoji `x.s.pendingPrompt` (za `question`, `plan` i `approval`, prema odluci vlasnika), odmah prikazati tekst pitanja (`x.s.pendingPrompt.summary`) i kontrole iz `drawInlineResponder(x.s, x.pill)`. Za `review` / `rejected` zastoje ostaje dugme koje otvara celu sesiju.
     - Klik na sam naslov sesije (`.fo-rail-stops-open`) i dalje otvara tu sesiju (`openSession(x.s.id)`), a klik na `×` (`.fo-rail-stops-clear`) sklanja alarm.
   - **Zaključavanje padajuće liste dok se kuca ili klikne unutar nje (odluka vlasnika):**
     - Čim vlasnik klikne unutar `.fo-rail-stops-menu` ili fokus uđe u polje za odgovor, `.fo-rail-stops-wrap` dobija klasu `.fo-rail-stops-pinned` (`state.stopsMenuPinned = true`), tako da lista ostaje otvorena čak i ako miš sklizne van ivice ili se lista ponovo iscrta.
     - Lista se zatvara isključivo pritiskom na `Esc` (uz `ev.stopPropagation()` da ne okine globalne prečice) ili klikom van `.fo-rail-stops-wrap` (kroz document click-outside rukovalac), odnosno automatski kada više nema zastoja u listi.

3. **Ugradnja u sam red sesije u rail-u (`drawRow()`, `web/app.js` linije 7397–7418):**
   - Kada sesija ima `s.pendingPrompt` (`s.stop` je `'question'`, `'plan'` ili `'approval'`, čitano direktno iz polja modela `s.stop` / `s.pendingPrompt.kind`, nikad iz teksta labele):
     - Ispod `.fo-row-line1` u redu sesije prikazati sažet red pitanja (`.fo-row-question-preview`, jedan red sa elipsom, npr. `"❓ Koji layout želiš?"` ili `"⚠️ U komandi stoji rm -rf..."`).
     - Klik na pil `.fo-row-ask` (`Answer`, `Approve`, `Plan ready`) više **ne prebacuje** odmah aktivnu sesiju (`openSession(s.id)`), već otvara/zatvara (`state.expandedAskSessionId = s.id`) zajedničku inline komponentu `drawInlineResponder(s, stop)` direktno ispod tog reda u rail-u i stavlja fokus u polje za odgovor!
     - Za pregled koda (`s.stop === 'review'` ili `'rejected'`) i ostale zastoje bez `s.pendingPrompt` (`failed`, `production`), `s.pendingPrompt` je `undefined` i klik na pil i dalje radi `openSession(s.id)` kao danas.
   - **Zaštita fokusa pri `keepUnchanged` (`web/app.js`):**
     - Dok vlasnik kuca odgovor u `.fo-inline-ask` za sesiju B (`state.expandedAskSessionId === s.id` ili u `.fo-rail-stops-menu`), red sesije i meni čuvaju uneti tekst u `state.inlineDrafts.get(s.id)` kako 15-sekundni `/api/status` poll nikada ne bi zatvorio listu niti obrisao nacrt.

4. **Stilovi (`web/app.css`, oko linije 4812):**
   - Dodati stilove za `.fo-row-question-preview`, `.fo-inline-ask`, `.fo-inline-ask-text`, `.fo-inline-ask-opt`, `.fo-inline-ask-input` i `.fo-inline-ask-actions`, usklađene sa postojećim `--fo-warn`, `--fo-panel` i `.fo-askform` varijablama (`web/app.css`, linije 2583–2616).

---

## 4. Garancije

1. **Odgovor stiže pravoj sesiji:**
   - Svaki `drawInlineResponder` i njegova `sendInlineAnswer(targetSessionId, stopId, text)` / `approveInline(targetSessionId, ...)` funkcija zatvaraju se (`closure`) direktno nad `s.id` reda iz kog su nacrtani i šalju `POST /api/session/${targetSessionId}/send` (odnosno `/approve`).
   - Nikada ne čitaju `state.sessionId` niti upisuju u globalni `input.value` aktivne sesije (za razliku od današnjih `openAskForm` na liniji 11405 i `sayForOwner` na liniji 11922).

2. **Odgovor stiže tačno jednom (idempotentnost na klijentu i serveru):**
   - **Klijent:** Pritiskom na `Send`, opciju ili `Approve`, `state.inlineSending.add(s.id)` odmah zaključava dugmad u toj inline kartici (`disabled = true`) dok zahtev traje, a po prihvatanju (`200 OK`) dodaje `s.id` u `state.running` i zatvara inline karticu.
   - **Server (`src/daemon.ts`):** `POST /api/session/:id/send` prima `replyToStopId` (`lastOutcome.at` ili `approval.fingerprint`). Daemon pre pokretanja poteza proverava: (a) da sesija nije već u `this.busy` (ne radi `enqueue` za `replyToStopId`), i (b) da poslednji `outcome` u `snap.records` i dalje nosi taj `stopId` bez ijednog novijeg `t: 'user'` zapisa posle njega. Ako je odgovor već stigao (npr. iz drugog taba ili duplim klikom), daemon odbija zahtev sa `409 Conflict` (`alreadyAnswered: true`).

3. **Ne menja aktivnu sesiju:**
   - Nijedna putanja u `drawInlineResponder`, `sendInlineAnswer` niti `approveInline` ne poziva `openSession()`, ne menja `state.sessionId`, ne prazni niti menja tekst i priloge (`input.value`, `attached`) u glavnom composer-u aktivne sesije, i ne dodaje `turn('user', ...)` u `log` aktivne sesije.
   - Ako vlasnik u sesiji A ima napola otkucanu poruku i zakačenu sliku, a u rail-u odgovori sesijama B i C, njegov tekst, slika, skrol pozicija i event stream u sesiji A ostaju 100% netaknuti.

---

## 5. Testovi koje treba napisati

1. **`src/pending-prompt.test.ts` (novi unit test za `src/session-state.ts` i `src/state.ts`):**
   - Proverava da `pendingPromptOf()` tačno izdvaja tekst pitanja i `stopId` za sve oblike pitanja: `ask_owner` sa `questions` JSON formom (`<!-- senka:form ... -->`), staru `<!-- senka:ask -->` karticu, prozno pitanje na kraju izveštaja (`endsWithQuestion`), kompas odluku (`nextIsOwnersDecision`) i `planWaits`.
   - Proverava da `pendingPromptOf()` za `blocked` ishod sa `pendingApproval` vraća `kind: 'approval'`, `fingerprint`, `reason` i čitljiv sažetak.
   - Proverava da `Store.list()` u `src/state.ts` vraća `pendingApproval` samo kada poslednji `approval` zapis posle blokiranog ishoda nije odobren (`granted: false`), a vraća `undefined` čim postoji `granted: true`.

2. **`src/rail-inline-answer.test.ts` (novi UI test po uzoru na `src/rail-ask-button.test.ts`):**
   - Pomoću `lift()` učitava `renderSessions`, `stopPill`, `askForm`, `answerText`, `drawInlineResponder`, `sendInlineAnswer` i `approveInline` iz `web/app.js`.
   - Proverava da se u `.fo-rail-stops-menu` i u redu sesije prikazuje stvarni tekst pitanja iz `s.pendingPrompt.summary`.
   - Proverava da klik na `.fo-row-ask` (`Answer` / `Approve`) otvara inline formu u redu i **ne poziva** `openSession` (`assert.deepEqual(opened, [])`), dok `state.sessionId` ostaje na prethodno otvorenoj sesiji `'s-active'`.
   - Proverava da izbor opcije ili slanje teksta u inline formi za sesiju `'s-waiting'` poziva `host.api('/api/session/s-waiting/send', ...)` sa tačnim `text` i `replyToStopId`, bez promene `input.value` u aktivnoj sesiji `'s-active'`.
   - Proverava da klik na inline `Approve` za sesiju `'s-blocked'` poziva `POST /api/session/s-blocked/approve` pa `POST /api/session/s-blocked/send`, čak i kada je `state.sessionId === 's-active'`.
   - Proverava da 15-sekundni rerender (`renderSessions()` + `keepUnchanged`) čuva otvorenu inline formu i napola otkucan tekst u `state.inlineDrafts`.

3. **`src/inline-send-idempotency.test.ts` (novi integracioni test za `src/daemon.ts`):**
   - Proverava da `GET /api/status` uključuje `pendingPrompt` za sesiju koja čeka na pitanje ili odobrenje, i da `pendingPrompt` nestaje čim odgovor krene.
   - Proverava da dva uzastopna `POST /api/session/:id/send` sa istim `replyToStopId` izvršavaju samo prvi potez, dok drugi dobija `409` (`alreadyAnswered: true`) umesto da bude ubačen u red (`enqueue`) aktivnog poteza.

4. **Dopuna `src/rail-ask-button.test.ts`:**
   - Ažurirati postojeći test za klik na `.fo-row-ask`: kada sesija nema `pendingPrompt` (npr. `failed`, `no-worker`, `production`), klik i dalje poziva `openSession(s.id)`; kada ima `pendingPrompt`, klik otvara inline odgovor u redu, a dugme `Open session` unutar njega otvara sesiju.

---

## 6. Provera prihvatanja

**Realan scenario sa 4 sesije (1 aktivna + 3 koje čekaju u redu):**

1. **Postavka:**
   - **Sesija A (`Aktivni rad`):** Otvorena na ekranu (`state.sessionId = A`). U njenom glavnom composer-u vlasnik je otkucao `"Proveri još i ovaj slučaj"` (ali još nije poslao).
   - **Sesija B (`Brisanje test asseta`):** Stala na `ask_owner` (`kind: 'delete-data'`) sa pitanjem `"Da li da obrišem 12 privremenih fajlova?"` i opcijama `1. Obriši sada`, `2. Ostavi za kasnije`.
   - **Sesija C (`Arhitektura keša`):** Stala u plan modu (`stop: 'plan'`) sa tekstualnim pitanjem `"Koji TTL za keš biramo (u sekundama)?"`.
   - **Sesija D (`Git čišćenje`):** Stala na `blocked` (`stop: 'approval'`) jer čeka odobrenje za komandu `git worktree prune`.

2. **Koraci provere:**
   - Na vrhu rail-a stoji traka `"3 stopped — waiting on you"`.
   - Vlasnik otvara listu zastoja (ili gleda redove B, C, D u rail-u) i **bez otvaranja sesija B, C ili D** u svakoj stavci odmah čita tekst pitanja/zastoja.
   - U redu **Sesije B** klikne na opciju `1. Obriši sada` (ili pritisne taster `1`). Red B odmah prelazi u stanje `running` (pulsirajuća tačka), a brojač na vrhu pada na `"2 stopped — waiting on you"`.
   - U redu **Sesije C** u polje za odgovor ukuca `300` i pritisne `Enter`. Red C odmah prelazi u `running`, a brojač pada na `"1 stopped — waiting on you"`.
   - U redu **Sesije D** klikne na `Approve` (i potvrdi modal ako je u desktop klijentu). Red D šalje `/approve` pa `/send`, prelazi u `running`, a traka `"stopped — waiting on you"` potpuno nestaje.

3. **Merilo uspeha:**
   - Sve vreme na glavnom ekranu je neprekidno bila otvorena **Sesija A**, njen log se nije pomerio, i u njenom composer-u i dalje stoji neizmenjen nacrt `"Proveri još i ovaj slučaj"`.
   - U transkriptima sesija B, C i D upisan je po tačno jedan `t: 'user'` zapis sa odgovarajućim odgovorom, i sve tri sesije su nastavile svoj rad.

---

## 7. Rizici

1. **Gubitak fokusa i unetog teksta pri 15-sekundnom `/api/status` osvežavanju rail-a:**
   - *Rizik:* `renderSessions()` se poziva na svakih 15 sekundi i posle svakog događaja. Ako se red sesije u kojoj vlasnik trenutno kuca inline odgovor zameni novim DOM čvorom, kursor iskače iz `<textarea>` polja i tekst nestaje.
   - *Mitigacija:* Čuvati `state.expandedAskSessionId` i `state.inlineDrafts` (`Map<sessionId, { text, answers, at }>`) u memoriji panela, a u `keepUnchanged` (`web/app.js`) ne zamenjivati DOM čvor otvorenog `.fo-inline-ask` dok god `s.pendingPrompt?.stopId` ostaje isti.

2. **Povećanje veličine `/api/status` odgovora:**
   - *Rizik:* Ako bi `/api/status` slao ceo `lastOutcome.report` za svih 200+ sesija, payload bi porastao za stotine kilobajta na svakih 15 sekundi.
   - *Mitigacija:* `pendingPrompt` se šalje **isključivo** za sesije koje nisu `done === true`, nisu `running`, i kod kojih `pendingPromptOf()` vrati aktivan zastoj (`question`, `plan`, `approval`), pri čemu je `summary` ograničen na 240 znakova, a `report` na najviše 4 KB.

3. **Duplo slanje ili slanje odgovora u sesiju koja je već krenula (Race condition):**
   - *Rizik:* Ako vlasnik odgovori na pitanje u sesiji B sa telefona, a na desktopu (pre nego što stigne sledeći status poll) klikne na opciju u rail-u za isto pitanje, običan `POST /api/session/:id/send` bi taj drugi odgovor ubacio u `enqueue` (kao `join` poruku usred novog poteza).
   - *Mitigacija:* Polje `replyToStopId` u `POST /api/session/:id/send` vezuje odgovor za tačan `stopId` (`outcome.at` ili `approval.fingerprint`) i daemon vraća `409 Conflict` ako je taj zastoj već razrešen.

4. **Odobrenje (`approve`) dok radnik koristi desktop kontrole (`anyHandsLive`):**
   - *Rizik:* Kao i kod običnog `Approve` dugmeta (`src/daemon.ts`, linija 16820), radnik koji klikće po ekranu ne sme sam sebi da klikne na inline `Approve` u rail-u.
   - *Mitigacija:* Inline `Approve` koristi istu rutu `POST /api/session/:id/approve` koja u `src/daemon.ts` već mehanički odbija odobrenje sa `409` dok je `this.anyHandsLive()` aktivan.

---

## 8. Procena

Ukupno trajanje implementacije i verifikacije: **2 dana** (unutar ciljanog okvira od 2–3 dana).

- **Dan 1 (Backend i model podataka — ~1 dan):**
  - Dopuna `Store.list()` u `src/state.ts` za `lastOutcome.at` i `pendingApproval`.
  - Implementacija `pendingPromptOf()` u `src/session-state.ts` i uključivanje `pendingPrompt` u `GET /api/status` u `src/daemon.ts`.
  - Dodavanje `replyToStopId` idempotentne provere u `POST /api/session/:id/send` (`src/daemon.ts`).
  - Pisanje i prolazak backend testova (`src/pending-prompt.test.ts` i `src/inline-send-idempotency.test.ts`).

- **Dan 2 (Frontend rail UI, očuvanje fokusa i testovi prihvatanja — ~1 dan):**
  - Implementacija `sendInlineAnswer`, `approveInline` i `drawInlineResponder` u `web/app.js` i stilova u `web/app.css`.
  - Povezivanje sa `.fo-rail-stops-menu` i `.fo-row-ask` u `renderSessions()` / `drawRow()`, uz čuvanje nacrta u `state.inlineDrafts` kroz `keepUnchanged`.
  - Pisanje `src/rail-inline-answer.test.ts`, ažuriranje `src/rail-ask-button.test.ts` i živa provera scenarija sa 3 sesije koje čekaju dok je četvrta otvorena.

---

## 9. Otvorena pitanja za vlasnika (odgovoreno 2026-11-28)

Sve tri arhitektonske odluke su potvrđene od strane vlasnika i ugrađene u Korak 1 i Korak 4 ovog plana:

1. **Mesto prikaza polja za direktan odgovor:**
   - **Odluka vlasnika:** *Na oba mesta (u gornjoj listi zastoja i na samom redu sesije).*
   - Jedna zajednička komponenta `drawInlineResponder(s, pill)` koristi se i u gornjoj padajućoj listi `.fo-rail-stops-menu` i ispod reda sesije `.fo-row` kada se klikne na `.fo-row-ask`.

2. **Ponašanje gornje padajuće liste zastoja (`.fo-rail-stops-menu`):**
   - **Odluka vlasnika:** *Ostaje otvorena dok kucaš ili klikneš u nju (zatvara se na Esc ili klik van nje).*
   - Klik ili fokus unutar `.fo-rail-stops-menu` zaključava listu otvorenom (`state.stopsMenuPinned = true`, klasa `.fo-rail-stops-pinned`) i čuva je otvorenom kroz osvežavanja liste, a zatvara je samo pritisak na `Esc` (bez curenja na globalne prečice) ili klik van `.fo-rail-stops-wrap`.

3. **Vrste zastoja koje dobijaju inline polje:**
   - **Odluka vlasnika:** *Iz reda samo za pitanja, planove i odobrenja, a za pregled koda otvori sesiju.*
   - `pendingPromptOf()` u `src/session-state.ts` proizvodi `pendingPrompt` isključivo za `kind: 'question' | 'plan' | 'approval'` (čitano iz polja modela `st.state`, `st.why` i `stopKind`, nikada iz teksta u UI-ju). Za `review` i `rejected` zastoje ostaje dugme koje poziva `openSession(s.id)` i otvara celu sesiju.
