---
tip: zadatak
status: otvoren
datum: 2026-11-01
---

# Zadatak: lak potez ne sme da postane ceo posao (ruter + granica koraka)

Otvoreno 01.11.2026 na vlasnikov zahtev („Da, ruter + ograničenje koraka"), posle istrage
u sesiji „Rasipanje tokena" (0ecd2a5e). Ovo je **zadatak**, ne implementacija: kod nije
menjan. Dva dela su namerno razdvojena i imaju odvojene kriterijume prihvatanja, da svaki
može da se dokaže sam.

## Izmereni slučaj

Sesija „3D model kuće" (cf5a3257), 01.11.2026 14:35–14:45 UTC:

| Šta | Vrednost (izvor: `state/scorecard.jsonl`, `state/sessions/cf5a3257….jsonl`) |
|---|---|
| poruka koja je pokrenula potez | panelov nudge posle klika Approve: `Approved: recursive delete: \`grep -n …\` … Send the blocked call again …` |
| klasa | `light` (ključne reči i Claude sudija ocenili SAMO tekst nudge-a) |
| radnik | Kimi k3 (`explicit: true`, vlasnik ga je izabrao), model `kimi-for-coding-highspeed`, effort `low` |
| prethodni potez iste sesije | `frontier` (12:57) — veliki nedovršen posao, 277 zapisa u sesiji |
| šta je potez uradio | 62 poziva alata: napisao `kuca_data.py`, `kuca_model.py`, `render_pregled.py`, više puta pokrenuo Blender; prva rečenica „Nastavljam od prethodnog koraka" |
| trošak | `inputTokens 5 533 941`, `outputTokens 38 808`, `cachedTokens 5 292 544`, `wallMs 649 599` |

Prosečno ~89K ulaznih tokena po koraku — to je u skladu sa Kiminim fold pragom od 200 KB
(`PROVIDER_HISTORY_BUDGET_BYTES`, `src/agent-loop.ts:987`). Fold je radio; problem je
**broj koraka** jednog poteza koji je ocenjen kao lak, ne veličina jednog koraka.

## Gde u kodu (grep dokaz, 01.11.2026, development 1cf1df5)

| Mesto | Šta tamo stoji | Zašto je tu promena |
|---|---|---|
| `src/daemon.ts:901` `APPROVAL_NUDGE = 'Approved: '` | prefiks panelovog nudge-a | prepoznavanje nudge-a već postoji |
| `src/daemon.ts:907` `askedText(text, records)` | vraća poslednju pravu vlasnikovu poruku umesto nudge-a — koristi je **samo supervizor** | ruter je ne koristi |
| `src/daemon.ts:4074` `pickProvider(text, …)` | klasa po ključnim rečima iz SIROVOG `text` (nudge) | ovde ruter vidi „grep" i kaže light |
| `src/daemon.ts:4094-4104` `klassFloor` | „Popravi ga" potez dobija pod = klasa poteza koji nastavlja | isti mehanizam treba nudge-u |
| `src/daemon.ts:4115-4122` `councilClass` / `highest(council, klassFloor, …)` | sudije glasaju po tekstu koji dobiju | i one dobijaju nudge, ne zahtev |
| `src/router.ts:500` `runAgentLoop({ … })` | poziv petlje za glavni potez — **ne prosleđuje `maxSteps`** | ovde ulazi granica |
| `src/agent-loop.ts:1289` `const maxSteps = opts.maxSteps ?? Number.POSITIVE_INFINITY` | podrazumevano bez granice (namerno, vidi komentar 1265-1287) | granica mora doći od pozivaoca, po klasi |
| `src/agent-loop.ts:3264-3288` | grana `status: 'exhausted'` sa porukom „Stopped at the N steps this run was given…" | izlaz na granici već postoji, treba ga povezati sa panelom |
| `src/classify.ts:32` `TaskClass` / `src/classify.ts:437` `pickProvider` | klase i izbor modela po klasi | bez izmene u tabeli klasa |

Pravila rutiranja žive u Senka core-u (`daemon.ts` + `classify.ts` + `router.ts`), ne u
konfiguraciji Stvorio repoa — Stvorio ne nosi nijedno pravilo rutiranja (proveren
`senka.json`: integracija, deploy i `backends`, bez ijednog ključa za rutiranje ili korake).

## Deo A — ruter: nudge nastavlja potez, ne pravi nov lak posao

**Problem.** Nudge posle Approve klika (`Approved: …`) nije vlasnikov zahtev nego „pošalji
ponovo blokirani poziv". Ruter ga klasifikuje kao samostalnu poruku, pa kratka read-only
komanda u njemu daje `light`, iako potez u stvari nastavlja veliki posao.

**Očekivano ponašanje.**
1. Kad poruka počinje sa `APPROVAL_NUDGE`, potez dobija pod klase = klasa poteza koji
   nastavlja (poslednji `route` zapis sesije pre nudge-a) — isti mehanizam kao `klassFloor`
   za „Popravi ga". Razlog rute to kaže: `approval resume: at least <klasa>, the class of
   the turn it continues`.
2. Ključne reči i sudije dobijaju `askedText(text, records)` (pravi zahtev), ne nudge.
3. Izabrani radnik (vendor) se ne menja — vlasnik ga je izabrao; menja se samo klasa, a
   time model i effort tog radnika.
4. Nudge u sesiji bez ranijeg `route` zapisa ponaša se kao danas.

**Kriterijumi prihvatanja (A).**
- [ ] Test: sesija sa `route klass: frontier` pa `user text: "Approved: … grep …"` → finalna
      klasa `frontier`, razlog sadrži `approval resume`.
- [ ] Test: isti nudge bez ranijeg `route` → klasa kao danas (bez regresije).
- [ ] Test: sudije/ključne reči dobijaju tekst iz `askedText`, ne nudge.
- [ ] Ponovljen slučaj cf5a3257 (zapisi iz sesije kao fixture) daje klasu `frontier`.
- [ ] Laya shadow log i dalje beleži potez (`source`, `keywordKlass`).

## Deo B — granica koraka za lake poteze

**Problem.** Potez klase `light` nema nikakvu granicu (`maxSteps` = beskonačno). Kad lak
potez ipak krene da radi ceo posao, ništa ga ne zaustavlja, a svaki korak ponovo šalje
ceo (foldovan) kontekst.

**Zašto ne opšta granica.** Opšta granica od 40 je ukinuta 22.09.2026 jer je zaustavila
2 od 3 prava rada (komentar u `agent-loop.ts:1265-1287`). Zato granica važi **samo za
`light` i `standard`**, a `hard`/`frontier` ostaju bez nje.

**Podrazumevane vrednosti** (shortcut: procena, ne merenje — podesiti posle nedelju dana
`scorecard` podataka o broju koraka po klasi):

| Klasa | `maxSteps` |
|---|---|
| light | 20 |
| standard | 60 |
| hard, frontier | bez granice (kao danas) |

Ruter prosleđuje vrednost u `runAgentLoop` (`src/router.ts:500`); računa je daemon iz
`finalKlass`. Delegati (`delegate.ts`, 12/40) i resolver (40) ostaju kako jesu.

**Šta se dešava kad se granica dostigne — glasno, nikad tiho.**
1. Petlja vraća postojeći `status: 'exhausted'` (nije `done`) — rad NIJE prijavljen kao
   završen.
2. Panel prikazuje karticu: „Lak potez je stao posle N koraka; posao je izgleda veći od
   procene." sa dugmetom **Nastavi** koje šalje poruku koja pokreće potez sa klasom
   za jedan stepen višom (`escalate()` u `classify.ts:255`).
3. Stanje se čuva: svi zapisi sesije, izmene u radnom folderu i plan ostaju; ništa se ne
   vraća i ništa se ne briše. Nastavak radi na istom folderu.
4. Scorecard dobija `status: 'exhausted'` i `stepCap: N`, da se vidi koliko često granica
   pogađa (merilo za podešavanje tabele iznad).
5. Grana se NE okida za supervizorov fix round i Copilot potez dok se posebno ne odluči
   (Copilot je fiksno `light` — `daemon.ts:4093` — i njegov radni oblik nije meren).

**Kriterijumi prihvatanja (B).**
- [ ] Test: `light` potez sa radnikom koji nikad ne zove `done` staje posle 20 koraka sa
      `status: 'exhausted'`, a ne `done`.
- [ ] Test: `hard` potez sa istim radnikom ne dobija granicu (ruter ne prosleđuje `maxSteps`).
- [ ] Test: posle `exhausted` zapisi sesije i fajlovi u radnom folderu su netaknuti.
- [ ] Panel: kartica sa razlogom i dugmetom Nastavi vidljiva u sesiji (provera u built-in
      browseru), Nastavi pokreće potez sa klasom za stepen višom.
- [ ] Scorecard red za taj potez ima `status: 'exhausted'` i `stepCap`.
- [ ] Copilot potezi i fix round bez promene (postojeći testovi zeleni).

## Van opsega

- Menjanje fold praga za Kimi (već 200 KB).
- Promena izbora radnika kad ga je vlasnik izabrao.
- Kimijev 5-satni limit (429 u 19:01 u istoj sesiji) — ruter ga već hvata i predaje
  sledećem radniku.
