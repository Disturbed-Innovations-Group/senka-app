# Senka — plan: notifikacije na telefonu koje vode pravo u sesiju

**Datum:** 2026-10-16
**Stanje koda:** `development` @ `2dd7ad1` (linije u ovom dokumentu su iz tog commita)
**Cilj vlasnika, njegovim rečima:** *„treba mi da me upućuje direktno u sesije, da mi daje
detaljne informacije o napretku … da bi imao mogućnost da preko telefona radimo i da
završavamo posao, da nam bude olakšano to kad nismo za kompjuterom."*

Tri zahteva, tim redom:

1. **Notifikacija vodi u sesiju**, ne na početnu stranu Senke.
2. **Javlja se i kad je posao gotov** (commit, merge, „nalazi se u main-u"), ne samo kad je
   nešto zaglavljeno ili kad Senka pita.
3. **Sa telefona se posao završava**: odgovor na pitanje, odobrenje, „nije dobro — preradi".

Plan je napisan 2026-10-16 pre koda; odluke vlasnika ispod (§0) su ga zaključale, i Faza 1 +
„vrati na preradu" (2.2) se izvode po njima.

---

## 0. Odluke vlasnika (2026-10-16, odgovori na §5)

| # | Pitanje | Odluka | Šta to znači u kodu |
|---|---|---|---|
| 1 | „Gotovo" za svaki potez? | **svaki potez**, uz prekidač u Settings (podrazumevano **uključen**) | `done` push na svaki čisto završen potez koji je poslao vlasnik; `state/push/prefs.json` → `done: false` ga gasi |
| 2 | Jedna kartica ili zasebne? | **jedna kartica po sesiji** koja se osvežava | stabilan `tag: s-<id8>` za sve vesti iste sesije (pita / gotovo / spojeno / zaglavljeno); `renotify: true` da osvežena kartica ipak zazvoni (Android bez toga zamenjuje tiho); `topic` header = isti tag (Apple ga čuva kao collapse id) |
| 3 | Lock screen | **pitanje + sažetak ≤160 znakova**; komanda i diff **nikad** | telo prolazi kroz `pushSummary` (`src/push-words.ts`): izbacuje code blokove, inline kod, diff/komandne linije, putanje i heševe, pa seče na 160 |
| 4 | Jezik | **jezik koji je korisnik već izabrao** za Senkine odgovore (Settings → reply language) | isti izbor (`reply-lang.ts`, `profiles.replyLang`) — nema nove opcije; reči u `PUSH_WORDS` (sr/en) |
| 5 | Samo iPhone? | **iPhone i Android**; dugmad na notifikaciji **ne trebaju** — tap otvara sesiju u aplikaciji | Faza 2.5 otpada; `url: /?session=<id>` na svakoj vesti koja ima sesiju; `sw.js` već otvara/navigira na obe platforme |
| 6 | „Vrati na preradu" | **predložak + diktat** | dugme „Nije dobro — preradi" ispod završenog odgovora puni composer predloškom i fokusira ga (diktat: mikrofon / Ctrl+Space) — bez novog API-ja |
| 7 | Push kad ship it uspe | **da** | push posle uspešnog `pushShipped` (`main` + `development` na GitHub-u) |

---

## 1. Šta danas postoji (izmereno, ne pretpostavljeno)

### 1.1 Kanal: Web Push, bez zavisnosti

| Deo | Fajl | Šta radi |
|---|---|---|
| Slanje | `src/push.ts` (`Push.send`) | VAPID (RFC 8292) + aes128gcm (RFC 8291) na `node:crypto`; poruka je `{ title, body, url, tag }`; `title` se seče na **80**, `body` na **160** znakova (`TITLE_MAX`/`BODY_MAX`); `tag` ide i kao `topic` header, pa kasnija poruka sa istim tagom **zamenjuje** raniju na telefonu |
| Rute | `src/push-routes.ts` | `GET /api/push/key`, `POST /api/push/subscribe`, `/unsubscribe`, `/test` — POST rute traže **vlasnikov** token (`isOwner`), kolega je odbijen |
| Telefon | `web/push.js` (`setupPush`) | Dozvola se traži samo u home-screen (standalone) aplikaciji — tako iOS 16.4+ isporučuje Web Push; svako učitavanje tiho obnavlja pretplatu; u Electron prozoru se preskače (Chromium bez push servisa) |
| Service worker | `web/sw.js` | `push` → uvek `showNotification` (iOS ukida pretplatu pushu koji ne prikaže ništa); `notificationclick` → fokusira otvoren prozor i `navigate(url)` ako `url !== '/'`, inače `openWindow(url)` |
| Manifest | `web/manifest.webmanifest` | `start_url: "/"`, `scope: "/"`, `display: standalone` |
| Token | `web/index.html:78-95` | `?token=` se jednom upiše u `localStorage['fo-token']` i obriše iz adrese |
| HTTPS | `src/tls.ts`, `scripts/enable-https.ps1` | sertifikat iz `tailscale cert` — na mašini postoji `state/tls/mypc.tail0example.ts.net.crt` |

Stanje na ovoj mašini 2026-10-16 (`C:\Users\Korisnik\senka\state\push\`):

- `subscriptions.json`: **1 uređaj**, `web.push.apple.com` → iPhone.
- `status.json`: poslednje slanje `2026-10-15T22:05:06Z`, `sent: 1, failed: 0` — **kanal radi**.

### 1.2 Deep link u sesiju — VEĆ POSTOJI, ali ga skoro niko ne koristi

Format: **`/?session=<session-id>`** (relativan; service worker ga razreši na origin aplikacije,
npr. `https://mypc.tail0example.ts.net:7777/?session=08119817-…`).

- `web/app.js:12623-12632` — na kraju `mount()`: pročita `?session=`, obriše ga iz adrese
  (`history.replaceState`) da reload ne otvara istu sesiju ponovo, i pozove `openSession(id)`.
- `web/sw.js:33-50` — tap na notifikaciju: otvoren prozor → `focus()` + `navigate(url)`;
  zatvorena aplikacija → `openWindow(url)` (iOS otvori home-screen aplikaciju na tom URL-u).
- Test koji ovo čuva: `src/plan-panel.test.ts:308` („a tapped notification opens its session").

**Rupa:** od 13 mesta koja šalju push, **samo 2 nose `/?session=`** (plan spreman i dnevni
sažetak sobe). Svih ostalih 11 šalje `url: '/'` — otuda „otvara mi Senku u globalu".
Nema nikakve blokade za deep link: id sesije je poznat na svakom od tih mesta.

### 1.3 Katalog: šta danas okida push (sve u `src/daemon.ts`)

| # | Okidač | Gde | Naslov | Telo | `url` | `tag` |
|---|---|---|---|---|---|---|
| 1 | Potez se završio **pitanjem** (`outcome.asked`) | 4575 → `notifyOwner('question')` 5507-5531 | `Senka has a question` | samo naziv sesije | `/` | `s-<id8>` |
| 2 | **Blokiran poziv** čeka odobrenje (`status === 'blocked'`) ili **diff zadržan** za pregled (`review` + `proposal`) | 4575 → `notifyOwner('approval')` | `Senka needs your approval` | samo naziv sesije | `/` | `s-<id8>` |
| 3 | Supervizor **odbio** posle poslednje fix runde (`stage === 'escalated'`) | 5327 → `notifyOwner('rejected')` | `Senka needs your decision` | naziv | `/` | `s-<id8>` |
| 4 | **Zaustavljeno**: stall-check zaustavio (`stall-guard.ts`) | 3004, 3007 → `notifyOwner('stall-stopped')` | `Senka session was stopped` (tiha napomena o zastoju ostaje samo u sesiji, od 2026-12-19) | naziv + merena linija (160) | `/` | `s-<id8>` |
| 5 | **Plan spreman** (plan mode) | 4582 → `notifyPlanReady` 5486-5500 | `Senka: the plan is ready` | `<naziv> — open the plan and accept it` | **`/?session=`** ✔ | `plan-<id8>` |
| 6 | **Merge stao** (`needs-owner` / `failed`, svež < 120 s) | 1296-1306 → `notifyMergeStopped` 5549 → `sendMergePush` 5537 | `Merge is waiting for you` / `Merge failed` | `<grana> → <target> -- razlog` | `/` | `m-<job8>` |
| 7 | Merge lock nije u redu | 8377 | `Merge lock is not right` | … | `/` | `m-lock-…` |
| 8 | Ship it: push na GitHub pao | 8826 | `Ship it: push failed` | … | `/` | `m-push-…` |
| 9 | Daemon se restartovao posle greške | 7268 | `Senka restarted after an error` | … | `/` | `unhandled` |
| 10 | **Zakazani potez** završen (done / needs-approval / question / skipped / failed) | 5918-5935 `notifyScheduleOutcome` | `⏰ <ime>` | `done: <report>` … | `/` | `sched-<ime>` |
| 11 | `bg_watch` pogodak / izlaz procesa | 1614-1631 `onBgWatch` | `Senka: <ime>` | poruka | `/` | `bg-<proc>` |
| 12 | Dnevni sažetak Copilot sobe | 7699-7706 `openRoomDigest` | `Senka: dnevni sažetak tima` | brojevi | **`/?session=`** ✔ | `room-digest-<dan>` |
| 13 | Test iz Settings | `push-routes.ts:68` | `Senka` | `Notifications are on.` | `/` | `test` |

**Šta danas NE šalje ništa** (a vlasnik hoće da zna):

| Događaj | Gde se dešava | Zašto ćuti |
|---|---|---|
| **Posao gotov** (`outcome.status === 'done'`) | `daemon.ts` ~4508-4535 (outcome upisan, `writeSessionDoc`) | nikad nije bio okidač — push je napravljen 2026-09-25 samo za „čeka tebe" |
| **Auto-commit** uspeo | `autoCommitIfDue` 5226 → `commitTurn` | isto |
| **Merge USPEO** (`job.state === 'merged'`) | MergeQueue callback 1288-1309, `mergeOutcomeToSession` 1371 (upisuje samo u sesiju) | push ide samo za `needs-owner`/`failed` |
| **Ship it uspeo** (`main` gurnut na GitHub) | `pushShipped` (push samo kad PADNE, 8826) | isto |
| Supervizor **PASS** posle fix runde | `supervisorSays` 5327 (samo `escalated`) | isto |

Posledica: vlasnik dobije „Senka ima pitanje", odgovori, i posle toga **tišina** — ne zna da li je
posao završen, commitovan ili spojen dok ne otvori računar.

### 1.4 Šta telefon DANAS može (API + dugme)

| Radnja | UI (`web/app.js`) | API (`src/daemon.ts`) | Sa telefona |
|---|---|---|---|
| Odgovor na pitanje | kartica `fo-ask` (8015; `ASK_CARD_MARK` iz `owner-tools.ts`) + composer | `POST /api/session/:id/send` (11091) | radi — ali **kuca se ceo odgovor**; `options`/`expected` iz `ask_owner` su samo tekst, ne dugmad |
| Odobrenje blokiranog poziva | „Allow" (≈8480-8550) | `POST /api/session/:id/approve` `{fingerprint, reason}` (11448) + nudge `sayForOwner` | radi; **409** dok radnik klikće po ekranu (`anyHandsLive`) |
| Prihvati uprkos supervizoru | „Accept as it is" | `POST /api/session/:id/accept-review` (11471) | radi |
| Prihvati plan | `data-act="plan-accept"` (1747) | `mode` `planOnly:false` + `send` | radi |
| Zadržan diff | panel predloga | `POST /api/proposal/:id/accept` \| `/reject` (10780) | radi |
| Merge stao | Merge queue panel | `POST /api/merge-jobs/:id/retry` \| `/dismiss` (`merge-routes.ts:356, 416`) | radi |
| Stop | `data-act="stop"` (1685) | `POST /api/session/:id/stop` (11405) | radi |
| „Popravi ga" | `FIXABLE` ishodi | `/api/session/:id/fix` (10690) | radi |
| **„Nije dobro — preradi"** | — | — | **ne postoji kao dugme**; danas = kucanje poruke |
| Ship it | ship pill | `merge-routes.ts` | radi, lista grana za čekiranje |

Mobilni prikaz: `web/app.css` ima prelome na 560/640/720/900 px (379, 425, 428, 2110, …);
rail je overlay, `.fo-context` (naslov + zadatak u zaglavlju) se **sakriva ispod 640 px**,
prečice se sakrivaju na touch ekranu (4003). Nema posebnog „telefonskog" prikaza — isti
`app.js` za sva četiri prozora (`docs/APLIKACIJA.md`).

### 1.5 Ograničenja koja oblikuju plan

1. **Samo iPhone je pretplaćen.** Safari/WebKit **ne podržava dugmad na samoj notifikaciji**
   (`Notification.actions`; `maxActions` je 0) — Android/Chrome podržava. Zato akcije idu u
   **otvorenu stranicu**, ne u notifikaciju. (Proverava se na telefonu u Fazi 0.)
2. **Telo je 160 znakova.** „Detaljne informacije" ne staju u notifikaciju — staju na
   stranicu sesije (kompas WHERE/NEXT/OPEN + „Open report"). Notifikacija nosi **sažetak +
   link**, stranica nosi detalje.
3. **Pravilo u `push.ts`: „never the command, never the work"** — namerno, zbog lock screena.
   Vlasnik sada traži više sadržaja. Predlog: **pitanje i sažetak DA; komanda, diff, tajne
   NIKAD** (odobrenje nosi `pending.reason`, nikad `pending.call`). Ovo je odluka vlasnika (§5).
4. **Push je samo za vlasnika** (`push-routes.ts`: kolega 403). Kolegine sesije ne zvone.
5. **Electron aplikacija nema nikakve notifikacije** (`app/main.js` bez `Notification`,
   `push.js` preskače Electron). Van opsega ovog plana — imenovano u Fazi 3.

---

## 2. Dizajn: jedna kartica po sesiji koja prati posao

Umesto pet različitih notifikacija po sesiji, telefon drži **jednu karticu po sesiji**
(`tag: s-<id8>` već postoji i već zamenjuje raniju poruku), čiji se tekst menja kako posao
napreduje:

```
Senka pita · Notifikacije na telefonu
„Da li 'gotovo' znači svaki potez ili samo kad je bilo izmena?"   → tap: otvara sesiju
        ↓ (vlasnik odgovori sa telefona)
Senka: gotovo · Notifikacije na telefonu
„Plan je u docs/PLAN-notifikacije.md; čeka merge u development."   → tap: otvara sesiju
        ↓ (auto-merge)
Senka: spojeno · Notifikacije na telefonu
„wip/session-08119817 je u development."                            → tap: otvara sesiju
        ↓ (ship it)
Senka: na GitHub-u · main = 8173518 (2 grane)                       → tap: otvara ship listu
```

Svaka poruka: **naslov = vrsta događaja + naziv sesije**, **telo = jedna rečenica sadržaja**,
**url = `/?session=<id>`**. Naslov sesije se čita kao i danas kroz `resolveTitle` (rail-ov
naziv, ne sirov `''`/`'session'`).

### 2.1 Katalog posle plana (šta se šalje, tačan sadržaj)

| Događaj | Naslov (sr) | Telo (≤160) | url | tag | Status |
|---|---|---|---|---|---|
| Pitanje | `Senka pita · <naziv>` | prvi red pitanja iz `ask_owner` (`outcome.report` bez `ASK_CARD_MARK`), ili poslednji red odgovora kad je pitanje heurističko (`endsWithQuestion`) | `/?session=` | `s-<id8>` | menja se (body + url) |
| Odobrenje | `Senka traži odobrenje · <naziv>` | `pending.reason` (nikad `pending.call`) | `/?session=` | `s-<id8>` | menja se |
| Diff zadržan za pregled | `Senka čeka tvoj pregled · <naziv>` | `N fajlova izmenjeno — otvori i prihvati ili odbij` | `/?session=` | `s-<id8>` | **nov naslov** (danas deli „approval") |
| Supervizor odbio | `Senka čeka tvoju odluku · <naziv>` | prvi red supervizorovog teksta | `/?session=` | `s-<id8>` | menja se |
| Zaglavljeno / zaustavljeno | `Senka je možda zaglavljena · <naziv>` / `Senka je zaustavljena · <naziv>` | merena linija (kao danas) | `/?session=` | `s-<id8>` | menja se |
| **Gotovo** | `Senka: gotovo · <naziv>` | `summary.text` (turn-summary.ts: tačke 2 + 5 odgovora) + ` · grana <b>, N fajlova` kad je bilo izmena | `/?session=` | `s-<id8>` | **NOVO** |
| **Spojeno** | `Senka: spojeno · <naziv>` | `<grana> je u <target>.` | `/?session=` | `s-<id8>` | **NOVO** |
| **Ship it uspeo** | `Senka: na GitHub-u` | `main = <sha7> · <N> grana: <imena>` | `/` (ship lista) | `ship` | **NOVO** |
| Merge stao | `Merge čeka tebe · <naziv>` / `Merge pao · <naziv>` | kao danas | `/?session=<job.sessionId>` (kad nije `external`) | `m-<job8>` | menja se url |
| Zakazani potez | `⏰ <ime>` | kao danas | `/?session=<lastSessionId>` (`schedule.ts:520` ga ima) | `sched-` | menja se url |
| `bg_watch` | kao danas | kao danas | `/?session=<e.sessionId>` | `bg-` | menja se url |
| Plan spreman | `Senka: plan je spreman · <naziv>` | kao danas | `/?session=` ✔ | `plan-` | samo jezik |
| Restart / lock / push pao | kao danas | kao danas | `/` | — | ne menja se |

**Kad se `gotovo` NE šalje** (anti-spam, sve merljivo u `daemon.ts` oko 4575, gde `kind`,
`fixRound`, `review`, `snap.planOnly` i `actor` već postoje):

- potez je **Copilot** sesija (`kind === 'copilot'`) — tuđi razgovor, ne vlasnikov posao;
- potez je **fix runda** (`fixRound !== undefined`) — međukorak; javlja se kad poslednja prođe;
- **supervizor još sudi** (`review !== null`) — šalje se tek na `PASS` (`supervisorSays`,
  stage `review`), ili `rejected` ako padne;
- potez je u **plan mode-u** (`snap.planOnly`) — ima svoju „plan spreman" notifikaciju;
- potez je **zakazan** — ima svoju `⏰` notifikaciju;
- potez **nije poslao vlasnik** (`by`/`actor` nije `isOwner`) — kolegin posao ne zvoni vlasniku;
- potez je **završio pitanjem** (`asked`) — ide „pita", ne „gotovo".

Ostaje: svaki potez koji je vlasnik poslao i koji se čisto završio. Da li i potezi koji nisu
menjali fajlove (čist odgovor) — **pitanje za vlasnika (§5.1)**; podrazumevano DA, jer je i
odgovor sa telefona „posao gotov".

### 2.2 Deep link — tačno ponašanje

- **Format ostaje `/?session=<id>`** — radi već danas za „plan spreman", ništa novo u
  `app.js`/`sw.js` nije POTREBNO za Fazu 1. Menja se samo `url` na 11 mesta u `daemon.ts`.
- **Poboljšanje (Faza 2.3):** kad je aplikacija već otvorena, `sw.js` danas radi
  `navigate(url)` = pun reload stranice. Umesto toga: `client.postMessage({ open: id })` →
  `app.js` pozove `openSession(id, { anchor: 'waiting' })` bez reload-a, sa `navigate` kao
  rezervom ako klijent ne odgovori za 1 s. Isti `openSession` već prima `anchor`/`fromBottom`
  (5974), pa se otvaranje može **skrolovati do kartice koja čeka** (pitanje/odobrenje), ne na
  vrh.
- **Token:** cold start iz notifikacije čita `fo-token` iz `localStorage` (index.html) — ne
  traži ništa. Ako je token istekao/obrisan, stranica pita za token pa radi `location.reload()`
  (`web/index.html:143`) — `?session=` ostaje u adresi i sesija se otvori posle unosa.
  Izmereno čitanjem koda: nema izmene.
- **Više uređaja:** `clients.matchAll` je po uređaju; otvoren desktop ne utiče na telefon.

---

## 3. Faze

### Faza 0 — merenje pre koda (≈ 30 min, bez izmena u repou)

| Korak | Kako | Dokaz |
|---|---|---|
| 0.1 Tap otvara sesiju | jednokratni node skript: `new Push({dir: state/push}).send({ title:'test', body:'deep link', url:'/?session=<id>' })` (isti objekat koji daemon koristi) | iPhone: zatvorena app → otvori SE TA sesija; app otvorena na drugoj sesiji → prebaci se |
| 0.2 Dugmad na notifikaciji | ista poruka sa `actions` u payload-u (sw.js ih danas ne prosleđuje — test kroz privremeni `showNotification` u konzoli nije moguć na iPhone-u) | ako iOS prikaže dugmad — Faza 2.5 postaje moguća i za iPhone; očekivano: ne prikaže |
| 0.3 Zamena kartice | dva push-a sa istim `tag`, 10 s razmaka | na telefonu ostaje **jedna** kartica sa drugim tekstom |

Ako 0.1 padne (aplikacija se otvori na root-u), deep link JE blokiran i Faza 1 prvo popravlja
`sw.js`/`app.js` — u planu je to jedini scenario u kom se `web/` dira u Fazi 1.

### Faza 1 — deep link svuda + katalog događaja (≈ 200-250 linija + testovi)

| # | Izmena | Fajl | Veličina |
|---|---|---|---|
| 1.1 | `notifyOwner` dobija `url: /?session=<id>` i treći parametar `line` koristi za sadržaj: pitanje / `pending.reason` / supervizorov prvi red | `src/daemon.ts` 5507-5531 + pozivi 3004, 3007, 4575, 5327 | ~25 |
| 1.2 | Nov `why: 'review'` (diff zadržan) sa svojim naslovom; nov `why: 'done'` sa `summary.text` + fakti o grani | `src/daemon.ts` ~4575 (posle `outcome` zapisa, gde su `summary`, `branch`, `compassWork`) | ~30 |
| 1.3 | `done` posle supervizora: u `supervisorSays` na `stage === 'review' && verdict === 'PASS'` kad je potez bio `reviewDue` | `src/daemon.ts` 5327 | ~10 |
| 1.4 | `sendMergePush(tag, title, body, sessionId?)` → url `/?session=` kad `job.sessionId !== 'external'`; nov push na `job.state === 'merged'` (svež, ne `already-merged`) | `src/daemon.ts` 1288-1309, 5537-5553 | ~20 |
| 1.5 | Ship it uspeo: push posle uspešnog `pushShipped` | `src/daemon.ts` ~8826 | ~10 |
| 1.6 | `notifyScheduleOutcome(name, outcome, sessionId)` i `onBgWatch` → url `/?session=` | `src/daemon.ts` 5918, 1614 | ~6 |
| 1.7 | Naslovi na jeziku vlasnika (`reply-lang.ts`: `sr`/`en`) — jedna tabela `PUSH_WORDS` | nov `src/push-words.ts` | ~40 |
| 1.8 | Prekidači po događaju: `state/push/prefs.json` `{question, approval, review, done, merged, shipped, stalled, schedule, bg}` (sve `true`); `GET/POST /api/push/prefs` (owner-only, kao ostale push rute) | `src/push.ts`, `src/push-routes.ts` | ~40 |
| 1.9 | Settings → nova kartica **Notifications**: prekidači iz 1.8, „Send test", poslednji status iz `status.json` (danas `settings-ui.js` nema ništa o push-u — bar za uključivanje živi samo u `push.js` na telefonu) | `web/settings-ui.js` | ~60 |
| 1.10 | (otpada) `askForToken` već čuva `?session=` — radi `location.reload()` sa netaknutom adresom (`web/index.html:143`) | — | 0 |

**Testovi:**
- `src/stall-push.test.ts` — naslovi se menjaju (sr) → test čita iz `PUSH_WORDS`.
- `src/plan-panel.test.ts:308` ostaje.
- **nov `src/push-catalog.test.ts`:** (a) svaki push koji ima id sesije nosi `/?session=<id>`
  — hvata se `push.send` kao u `stall-push.test.ts`; (b) `done` se šalje **jednom** po potezu
  i ne šalje za Copilot / fix rundu / plan mode / tuđ potez; (c) `merged` šalje, `already-merged`
  ne; (d) prekidač `done: false` gasi samo `done`.
- `src/push.test.ts` ne menja se (fixture `url: '/'` je proizvoljan).

**Dokaz Faze 1 (uživo, ne samo proof):** sa telefona poslati poruku u sesiju, zaključati
telefon; stiže „Senka: gotovo · <naziv>" sa sažetkom; tap otvara **tu** sesiju; posle
auto-merge-a ista kartica kaže „spojeno". `status.json` pokazuje `sent: 1, failed: 0` za svako.

### Faza 2 — posao se završava sa telefona (≈ 250-350 linija)

| # | Izmena | Fajl | Zašto |
|---|---|---|---|
| 2.1 | **Pitanje sa dugmadima:** `ask_owner` upisuje `options`/`expected` strukturisano u outcome zapis (`ask: { question, options, expected }` pored `ASK_CARD_MARK`); kartica crta opcije kao dugmad; tap = `POST /send` sa tekstom opcije. Bez novog API-ja. | `src/owner-tools.ts`, `src/agent-loop.ts` (gde se ask zapisuje), `src/state.ts` (tip), `web/app.js` ~8015 | na telefonu „odgovori 1 ili 2" postaje jedan tap |
| 2.2 | **„Nije dobro — preradi"**: dugme ispod `done`/`rejected` ishoda koje otvori composer sa predloškom `Nije dobro: ` i fokusom (diktat radi — HTTPS postoji). Uz njega „Prihvati" (= `accept-review`) kad je ishod `rejected`, i postojeće „Popravi ga" za `failed`. | `web/app.js` (pored `fixActions`/`rejectedActions`) | vraćanje na preradu bez traženja composera |
| 2.3 | **Otvaranje bez reload-a + skrol do kartice koja čeka**: `sw.js` `postMessage({open:id})` → `app.js` `openSession(id, {anchor:'waiting'})`, rezerva `navigate` | `web/sw.js`, `web/app.js` 12623 | tap iz notifikacije pokaže pitanje/odobrenje odmah, ne vrh razgovora |
| 2.4 | **Mobilna traka „čeka te":** ispod 640 px kartica koja čeka (pitanje + opcije / odobrenje + Allow / rejected + Prihvati) ide kao fiksna traka iznad composera; poruka 409 iz `approve` (`anyHandsLive`) vidljiva kao tekst na traci, ne samo u konzoli | `web/app.css`, `web/app.js` | sa telefona se radi bez skrolovanja |
| 2.5 | (samo ako 0.2 pokaže da iPhone prikazuje dugmad — inače preskočeno) dugmad na notifikaciji „Odgovori"/„Odobri"; **otvoreno pitanje bezbednosti**: service worker nema token (`fo-token` je u `localStorage`, nedostupan SW-u) — morao bi ga dobiti kroz `postMessage` i držati u IndexedDB | `web/sw.js`, `web/push.js` | — |

**Dokaz Faze 2 (uživo):** sa telefona odgovoriti na pitanje jednim tapom, odobriti poziv, i
vratiti rad na preradu — sve bez desktopa; zapisi u sesiji nose `by: <vlasnik>`
(`state.ts` `by`), a kompas sesije posle toga pokazuje novo stanje.

### Faza 3 — imenovano, van opsega

- Desktop toast u Electron prozoru (`app/main.js`) — druga klasa, drugi kanal.
- Notifikacije kolegama (`people.json`) — push je po dizajnu samo vlasnikov.
- Drugi kanali (mail, Telegram) — Web Push već radi; nema razloga.

---

## 4. Rizici

| Rizik | Ublažavanje |
|---|---|
| **Spam:** „gotovo" na svaki potez = 20 notifikacija na dan za vlasnika koji pošalje 20 poruka | jedna kartica po sesiji (`tag` zamenjuje); prekidači po događaju (1.8); lista izuzetaka (§2.1) |
| Sadržaj na lock screenu (pitanje, sažetak) | nikad komanda/diff/tajna; `pending.reason` da, `pending.call` ne; odluka vlasnika §5.3 |
| iOS ukida pretplatu ako push ne prikaže notifikaciju | `sw.js` već uvek prikazuje — ne dirati |
| Telo 160 znakova seče sažetak | sažetak je tačke 2+5 (kratke po pravilu); detalji su na stranici sesije |
| Deep link na sesiju koja je obrisana | `openSession` već crta „Could not open this session" (`failOpen`) |
| Push servis Apple ne poštuje `topic` | `showNotification` sa istim `tag` zamenjuje na uređaju nezavisno od servisa |
| Supervizorov `PASS` kasni minutima posle `done` | „gotovo" čeka presudu (1.3) — vlasnik dobija jednu, tačnu poruku, ne „gotovo" pa „vraćeno" |

---

## 5. Pitanja za vlasnika — ODGOVORENA 2026-10-16 (vidi §0)

1. **„Gotovo" za svaki završen potez** koji si ti poslao (i čist odgovor bez izmena fajlova),
   ili **samo kad je bilo izmena/commita**? *Predlog: svaki, uz prekidač u Settings.*
2. **Jedna kartica po sesiji koja se osvežava** (pita → gotovo → spojeno), ili svaka vest kao
   zasebna notifikacija? *Predlog: jedna kartica.*
3. **Sadržaj na zaključanom ekranu:** pitanje i sažetak (do 160 znakova) — da? Komanda i diff
   nikad. *Predlog: da.*
4. **Jezik notifikacija:** srpski (tvoj reply-lang) ili engleski kao ostatak UI-ja?
   *Predlog: srpski — telefon je samo tvoj.*
5. **Samo iPhone?** Pretplaćen je jedan Apple uređaj. Ako ostaje tako, dugmad na samoj
   notifikaciji (2.5) se ne radi uopšte.
6. **„Nije dobro — preradi":** slobodan tekst/diktat sa predloškom (bez novog API-ja), ili i
   formalan zapis „vraćeno na preradu" u sesiji? *Predlog: predložak + diktat.*
7. **Ship it uspeo** — javlja push („na GitHub-u: main = …")? *Predlog: da, jednom po ship-u.*

Odgovor oblika „1 svaki, 2 jedna, 3 da, 4 sr, 5 da, 6 predložak, 7 da" je dovoljan da Faza 0
i Faza 1 krenu bez daljih pitanja.
