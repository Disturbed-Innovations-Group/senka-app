# PLAN — Usputno pitanje dok posao traje (owner asistent: `/btw`)

Uzor: Claude Code komanda `/btw` (https://code.claude.com/docs/en/interactive-mode.md).
Dok radnik (model) radi na zadatku u Senka sesiji, vlasnik postavlja kratko pitanje
(npr. „Zašto si izabrala tu opciju?") na koje odgovara **poseban, kratak poziv modela**
koji vidi već prikupljeni kontekst sesije (pročitane fajlove, istoriju), a glavni radnik
nastavlja po istom nalogu i planu, netaknut. Ovo je plan — bez izmena koda.

## Cilj

- Vlasnik, dok gleda kako sesija radi, postavi pitanje i dobije odgovor za sekunde–desetine
  sekundi, bez prekidanja ili usmeravanja glavnog posla.
- Glavni radnik: njegov nalog, plan, redosled poruka i stanje alata ostaju potpuno isti —
  usputno pitanje se NE prosleđuje njegovom loop-u.
- Odgovor se vidi u logu sesije kao posebna, jasno obeležena poruka („usputno"), sa imenom
  modela koji je odgovorio.

## Postojeće stanje (proverene putanje i linije)

Pročitano u ovom repou (grana `wip/session-f933dbe7`), sve reference su stvarne:

- `src/daemon.ts:16391–16494` — ruta `POST /api/session/:id/send`. Poruka za sesiju čiji
  potez traje: `joins = this.busy.has(id) && this.turns.has(id)` (16399) ide u inbox i
  odgovara `{ok: true, queued: true}`; sa `detach: true` POST odgovara čim potez počne.
- `src/daemon.ts:1272` — `private readonly inbox = new Map<...>()`: poruke poslate dok
  potez traje, najstarija prva.
- `src/daemon.ts:4480–4503` — `enqueue()`: poruka se sinhrono gurne u inbox, odmah se
  upisuje kao `t: 'user', midTurn: true` i broadcast-uje sa `queued: true`.
- `src/daemon.ts:4548–4583` — `takeInbox()`: tekuci loop uzima poruke između koraka i
  prosleđuje ih radniku kao `[New message ... sent while you were working]` user poruke.
  **Ovo je ključni razlog da usputno pitanje ne sme ići kroz inbox.**
- `src/daemon.ts:4585–4608` — `flushInbox()`: preostale poruke se posle slobodne sesije
  pokreću kao novi potez.
- `src/daemon.ts:4610–4618` — `send()` omotač oko `runTurn()`; `src/daemon.ts:4620+` —
  `runTurn()`: ceo život poteza (klasifikacija, Laya, supervisor, judges, auto-commit...).
- `src/daemon.ts:5668–5670` — `historyFor(providerId)`: kontekst poteza se gradi sa
  `compact(toMessages(snap, providerId), { budgetBytes: 400_000 })` — **dakle postoji već
  gotov mehanizam za read-only snapshot istorije po provajderu**.
- `src/daemon.ts:6145` — loop dobija `takeInbox` i `messageWaiting`; odluka o nastavku
  poteza čita inbox između koraka.
- `src/state.ts:1668` — `toMessages(snap, forProvider)`: celokupan log → Message[]; preskače
  `midTurn` poruke koje je Stop bacio (`droppedAts`, 1658–1665).
- `src/state.ts:152, 172–186` — tip `Record_`: polje `midTurn?: true`, evidencija
  isporučenih/izgubljenih `at`-ova (za `turnEnded`, 1466–1485).
- `src/subsessions.ts:122–146` — `MAX_DEPTH = 3`, `MAX_SPLIT_ITEMS = 10`,
  `MAX_RUNNING_IN_TREE = 16`; `assignProviders()` (147–161) bira modele po udelu
  (`wishWithinShare`) — postojeći obrazac za „jeftin, dostupan model".
- `src/worker-rpc.ts` — `WorkerRpc` (jedan worker, više zahteva u letu, `maxConcurrent`,
  po-zahtevni `cancel`); `serveWorker()` — izolovani poziv po portu. Usputni poziv može i
  direktno preko provajdera, bez WorkerRpc-a, jer ne treba nijedan alat.
- `src/send-detach.test.ts` — obrazac testa: `Daemon` sa lažnim `Provider`-om koji se
  „drži" (`held()`), `POST /api/session/:id/send`, čitanje zapisa preko
  `GET /api/session/:id`. Idealan uzor za test usputnog pitanja.
- `src/user-message-fold.test.ts` — obrazac panel-testa: čita `web/app.js` i `web/app.css`
  kao tekst i tvrdi o žici/stilu. Idealan uzor za UI deo.
- `web/app.js:13239` — kompozitor šalje `{ text, prefer, preferModel, preferEffort, images,
  detach: true }`; još dva send-sajta (2892, 9735, 13582).
- `src/state.ts:1466–1485` — `turnEnded()`: potez se sudi po njegovom user zapisu i
  outcome-u — usputni zapis mora biti nezavistan tip da ovo ne pomeri.

## Dizajn

### 1. Odakle se uzima kontekst

Read-only snapshot u trenutku pitanja, bez ikakvog uticaja na tekuci potez:

1. `snap = await this.store.load(sessionId)` — isti izvor koji `runTurn` učita na početku
   poteza; tekuci potez svoje zapise upisuje u log, pa snapshot može da uključi i njegove
   dosadašnje korake — to je poželjno („Zašto si izabrala tu opciju?" odgovara na ono što
   je radnik do sada uradio/napisao).
2. `history = compact(toMessages(snap, asideProviderId), { budgetBytes: 50_000 }).messages`
   — **istovetan** poziv kao `historyFor` (daemon.ts:5670), samo sa 8x manjim budžetom:
   pitanje je kratko, odgovor treba kontekst, ne ceo log. `replayToolImages` se NE koristi
   (slike ne trebaju; tekst dovoljan, budžet mali).
3. Na history se nadovezuje jedna user poruka: pitanje, sa sistemskim okvirom tipa
   „[The owner asks, while the main worker continues in this session: ...] Answer briefly
   (2–5 sentences), in the owner's language. You are NOT the worker: do not continue the
   task, do not propose next steps, do not call tools."

Nijedan deo ovoga ne dira inbox, `takeInbox`, `heardMidTurn` niti ikakvo polje tekuceg
poteza.

### 2. Koji model odgovara

- Model bira vlasnik u Settings-u (odluka vlasnika 2026-11-28): novo podešavanje „model
  za usputna pitanja". Kad nije izabrano ili je izabrani model nedostupan, fallback je
  laki model (`light` klasa, brzi model, nizak effort). Bez Laye, bez supervisor gate-a,
  bez judges, bez plan mehanizma. Rok ~60 s, vlastiti timeout; ako provajder ne odgovori
  — odgovor je poruka o neuspehu u istoj usputnoj oblasti, glavni potez ne zna za njega.
- Bez alata: poziv ide direktno na `provider.send(messages, [])` — prazan tool set. Time je
  po konstrukciji nemoguce promeniti stanje (nema write/shell/done). Ne treba ni WorkerRpc.
- Trošak se beleži: jedan zapis u logu (tip `aside`) nosi `tokens` i `provider`, i ide u
  isti balance/izveštajni tok kao svaki plaćeni poziv (daemon vec broji svaki priced call).

### 3. Gde se odgovor prikazuje i kako se NE meša u istoriju

- Novi tip zapisa u logu: `t: 'aside'` sa poljima `{ at, question, answer, provider,
  tokens, midTurn: true? — ne; }`. **Bez `midTurn` i bez `outcome`** — nije potez.
- `toMessages()` (state.ts:1668) dobija jedan `case 'aside': break;` — usputne poruke se
  NE reprodukuju u kontekst ni glavnog radnika ni ijednog buduceg poteza. Time je
  „ne u istoriju" mehanička garancija, ne disciplina modela.
- `turnEnded()` ne dira se: `aside` nije `user` zapis pa sudjenje poteza ostaje netaknuto.
- Broadcast novog tipa: `{ type: 'aside', question, answer, provider }`; panel crta ga kao
  posebnu obeleženu poruku u logu (pored `queued` poruka), kompas/red radnika ostaje
  netaknut.
- Zapisi ostaju zauvek u logu, kompaktan prikaz (odluka vlasnika 2026-11-28) — istorija
  „zašto" je vredna.
- Odgovor se NE dodaje kao user poruka ni u inbox ni u flush — ni u kom obliku.

### 4. Kapija (kada je dozvoljeno)

- Ruta: `POST /api/session/:id/btw` (telo `{ text }`). Dozvoljeno samo kad
  `this.busy.has(id) && this.turns.has(id)`; inače odgovor 409 sa porukom „pošalji kao
  običnu poruku" (panel tada i sam šalje obično).
- Pravo: isto kao obično slanje poruke u sesiju (odluka vlasnika 2026-11-28) — timski
  član koji sme da piše u sesiju sme i usputno pitanje; bez posebne kapije.
- Jedan usputni poziv po sesiji u isto vreme: drugi stigne odgovor „prethodno pitanje još
  odgovara" (isti obrazac kao `queued: true`).
- Stop ne prekida usputni poziv (kratak je, ≤60 s), ali Stop pre izdavanja ga otkazuje —
  vlasnik je rekao „stani", nema više ni pitanja.

## Koraci izmene po fajlovima

1. **`src/state.ts`**
   - Tip `Record_`: novi varijanta `t: 'aside'` (`{ at: string; question: string; answer:
     string; provider: string; tokens: number }`).
   - `toMessages()`: `case 'aside': break;` — jedna linija, mehanička garancija izolacije.
2. **`src/daemon.ts`**
   - Nova metoda `private async askAside(sessionId, text): Promise<{answer, provider}>`
     (sve iz Dizajna §1–§2): snapshot → compact history → direktan `provider.send` bez
     alata → upis `aside` zapisa → broadcast. Rok 60 s, otkazivanje pri Stop.
   - Izbor modela: čita podešavanje „model za usputna pitanja" iz Settings-a; kad nije
     podešeno ili je model nedostupan — `light` fallback.
   - Nova ruta `POST /api/session/:id/btw`: kapija (busy+turns), jedan-u-letu po sesiji
     (mali `Set`/`Map`), poziv `askAside`, odgovor `{ ok: true, answer }`. Odbijanje pre
     kapije je običan JSON error kao u send ruti.
   - Stop (`stop()`, oko 9538): otkazati eventualni usputni poziv te sesije.
3. **`web/app.js`**
   - Kompozitor (okolina 13239): dugme/čip „Usputno" pored send-a, vidljiv SAMO dok
     potez traje (odluka vlasnika 2026-11-28; panel već zna working state); klik šalje
     `{ text }` na `/api/session/:id/btw` i odgovor renderuje kao aside oblast.
   - Prefiks-komanda `/btw ...` u kompozitoru (odluka vlasnika 2026-11-28): poruka koja
     počinje sa `/btw ` ide na istu `/btw` rutu — ista putanja kao dugme.
   - Settings: novo podešavanje „model za usputna pitanja" (odluka vlasnika 2026-11-28).
   - Render `aside` zapisa iz loga (novi oblik poruke, jasno obeležen „usputno", sa
     imenom modela i odgovorom).
4. **`web/app.css`**
   - Stil aside oblasti: različita nijansa od user/assistant balona, oznaka „usputno
     pitanje", kompaktan prikaz. Po uzoru na fold-test obrazac.
5. **`src/btw.test.ts`** (novi) — vidi Testovi.

Van opsega (namerno): MCP izlaganje, telefon/push obaveštenja, više pitanja u nizu
(čeka se dok prethodno ne odgovori).

## Garancije

- **Nalog i plan glavnog radnika netaknuti**: usputno pitanje ne prolazi kroz inbox,
  `takeInbox`, `heardMidTurn`, `flushInbox` niti bilo koji argument `runTurn`-a. Njegov
  kontekst se gradi na početku poteza; aside zapis se ne reprodukuje (`toMessages` ga
  preskače), pa ni sledeći potez ne vidi pitanje kao deo razgovora — osim ako vlasnik sam
  ne prepiše pitanje u običnu poruku.
- **Ne pokreće alate**: aside poziv ima prazan tool set; po konstrukciji nema write/shell/
  done/done-page. Ne može commitovati, merge-ovati, slati niti menjati stanje.
- **Redosled poruka**: aside zapis je sopstveni tip; ne utiče na `turnEnded`, brojanje
  poteza, kompas, plan, delivery stanje ni auto-commit odluke.
- **Ne blokira glavni posao**: poziv je van `busy`/queue glavnog poteza, rok 60 s, vlastiti
  timeout; neuspeli usputni poziv ostavlja samo poruku u logu.
- **Dokaz pre izmene**: test „pitanje postavljeno dok provider drži potez" — glavni
  provider prima tačno iste poruke pre i posle (poređenjem ulaza), inbox ostaje prazan,
  i potez se završava istim izlazom kao bez pitanja.

## Testovi

Novi `src/btw.test.ts`, po obrascu `send-detach.test.ts` (Daemon + lažni Provider + fetch):

1. **Izolacija**: held provider drži glavni potez; POST `/btw` vraća odgovor drugog
   (lakog) providera; glavni provider nikad ne vidi tekst pitanja (provera ulaza poslatih
   provideru); inbox sesije ostaje prazan; nema novog `user`/`outcome` zapisa.
2. **Kontekst**: aside provider dobija istoriju sesije — postaviti sesiju sa jednom
   prethodnom razmenom i tvrditi da je aside ulaz sadrži.
3. **toMessages izolacija**: log sa `aside` zapisom → `toMessages` ga ne reprodukuje.
4. **Kapija**: `/btw` kad sesija ne radi → odbijanje; dva brza `/btw` → drugi odbijen.
5. **Stop**: Stop tokom usputnog poziva → poziv otkazan, log čist, glavni potez završen.
6. **Panel žica** (po obrascu `user-message-fold.test.ts`): `web/app.js` šalje na `/btw`
   samo kad potez traje, `/btw ` prefiks ide na istu rutu, i crta `aside` zapis;
   `web/app.css` ima stil obeležen „usputno".
7. **Model**: kad je u Settings-u izabran model, aside poziv ide njemu; kad nije
   podešeno ili je nedostupan — laki (`light`) fallback.

Docs-only promena za sada — nijedan test se ne pokreće; ovo su testovi koji se pišu uz
implementaciju.

## Provera prihvatanja

- Sve testove iz `btw.test.ts` pokrenuti i zelene.
- `proof.ps1` (typecheck + pogođeni testovi) zelen pre merge-a.
- Ručna provera: započeti dugačak potez u panelu, postaviti „Zašto si izabrala tu opciju?",
  dobiti odgovor za <60 s, videti da radnik nastavlja isti posao bez ikakvog odstupanja
  (njegov sledeći korak ne pominje pitanje).
- Nakon poteza: log sadrži aside oblast; sledeći potez (nastavak) ne sadrži pitanje ni
  odgovor u svom kontekstu.

## Rizici i trošak

- **Najveći rizik** — usputni odgovor ipak uđe u istoriju ili prompt glavnog radnika:
  rešeno mehanički (novi tip zapisa + `toMessages` preskače), a test izolacije (1) ga
  hvata. Ne može se rešiti samo disciplinom modela.
- **Snapshot kontekst zastareva**: pitanje odgovara na stanje do trenutka pitanja; ako
  radnik odmah posle promeni odluku, odgovor može zvučati zastarelo. Prihvatljivo za
  „zašto si tada izabrala X", i jasno je označeno vremenom.
- **Dodatni poziv modela troši tokena/kredite**: mali budžet (50 KB istorije, ≤60 s,
  laki model) i beleženje troška; uzrok kvara (vendor down) ide na isti availability tok.
- **Dva mala proširenja površine**: nova ruta i novi tip zapisa diraju `state.ts` i
  `daemon.ts` — oba imaju stroge test-obrasce koji hvataju regresije (`send-detach`,
  `turnEnded` testovi).

## Procena

**2–4 dana** (jedna osoba/model): dan 1 — `state.ts` + daemon strana (ruta, `askAside`,
Stop integracija) sa testovima 1–5; dan 2 — panel (komponenta, render, stil) sa testom 6
i ručnom provjerom; dan 3–4 — edge slučajevi (restart tokom pitanja, Copilot turnovi,
subsession roditelj), proof, merge. Bez novih zavisnosti, bez WorkerRpc promena, bez
schema/baza promena.

## Odluke vlasnika (2026-11-28)

Sve otvorene tačke su odlučene:

1. **Model**: vlasnik bira model za usputna pitanja u Settings-u; kad nije podešeno ili
   je nedostupan — laki (`light`) fallback.
2. **Dugme**: vidljivo samo dok potez traje.
3. **Log**: usputna pitanja i odgovori ostaju zauvek, kompaktan prikaz.
4. **`/btw` prefiks**: da, odmah — poruka koja počinje sa `/btw ` ide na istu rutu kao
   dugme.
5. **Timski član**: sme da pita, isto pravo kao obično slanje poruke; bez posebne kapije.
