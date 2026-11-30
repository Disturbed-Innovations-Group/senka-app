# Spec: Copilot upravljanje — Faza C „Skaliranje kreativnog rada"

Datum: 2026-11-13 · Status: SPEC (kod nije menjan) · Repo: Senka (ovaj) + Stvorio (`~/Documents/GitHub/stvorio-development`)

Izvor faza: objavljena analiza „Copilot upravljanje sadržajem" (2026-11-13), sekcija „Predloženi redosled":
**Faza C — skaliranje kreativnog rada: predlozi 6, 9 i 10.** Prethodne: [Faza A](PLAN-copilot-faza-a-poverenje.md), [Faza B](PLAN-copilot-faza-b-proizvodni-krug.md).

**Izmena 2026-11-13 (odluka vlasnika):** predlog 7 (Folder Creative Contract — kartica pravila po folderu)
je **izbačen iz plana u celini**, bez zamene. Pravila i stilovi Copilota su globalni (room skills, zajednički
za tim); eventi i folderi u Stvoriju služe samo da odvoje klijente i ne nose nikakva kreativna pravila.

**Cilj:** rad prelazi iz generatora u generator bez gubitka namere, Senka i Stvorio čitaju mogućnosti iz
jednog izvora, a vlasnik na jednom mestu vidi koliko tok radi.

---

## 1. Izmereno stanje (iz koda, 2026-11-13)

| Šta | Gde | Kako radi danas |
|---|---|---|
| Prelaz između generatora | Stvorio `generator_chat_threads.handoff`; `src/hooks/useGeneratorChat.ts` | Handoff je jednokratni paket `{ message_id, source?, actions[], created_at?, applied_at }`: browser primeni akcije posle učitavanja postavki, pa ga označi primenjenim. Nije trajni kreativni paket niti čuva lineage. |
| Dva izvora rečnika akcija | Senka `src/copilot-bridge.ts` 111–230 (`COPILOT_ACTIONS`, `applies: 'vocabulary'`), `turn.vocabulary` 329; Stvorio `_shared/copilot-vocabulary.ts` | Dinamički rečnik stiže sa potezom, statički fallback živi u Senki; komentar u kodu (116–118) sam imenuje rizik razilaženja. |
| Matrice modela u skill tekstu | `kit/room/stvorio-video/SKILL.md` (tabela trajanja, razmera, kvaliteta, limita prompta), `stvorio-image` (lista id-jeva; pominje povučene id-jeve) | Ručno održavano; `availableModels` u stanju je jedina živa provera. |
| Operativni signali | daemon log (`dropped`, `saveError`, fallback), `src/room-observer.ts` (red, `QUEUE_MAX` 500, `room-rejected.json`), `src/copilot-report.ts` | Postoje, ali razbacani; nema jednog pregleda ni praga. |

---

## 2. Obim

**U obimu**
1. **Creative Packet** (predlog 6): verzionisan paket za prelaz između generatora.
2. **Capability contract** (predlog 9): mašinski čitljiv, verzionisan opis akcija, modela i limita iz Stvorija.
3. **Dashboard i SLO** (predlog 10): jedna stranica sa merama toka.

**Van obima:** kreativna pravila ili stilovi vezani za folder ili event (predlog 7, izbačen) · automatski
lanac više generatora bez korisnikovog koraka (packet priprema nacrt; primena i klik ostaju korisnikovi) ·
uklanjanje statičkog fallbacka (ostaje dok svi klijenti ne šalju verziju) · alarmi na telefon (posle prvog
meseca merenja).

---

## 3. Zahtevi

### C1 — Creative Packet
- C1.1 Šema (`packetVersion: 1`): `goal`, `approvedPrompt`, `refs[] {url, tag, role}`, `elements[] {id, name}`, `locked[]` (šta se pri OVOM prelazu ne sme menjati: identitet, paleta, razmera… — bira korisnik ili ga Copilot predloži iz izvornog poteza; ne čita se iz foldera ni eventa), `source { generator, correlationId, assetId? }`.
- C1.2 Paket nastaje akcijom Copilota (klasa `publish` iz Faze B) ili dugmetom na assetu („nastavi u videu"); korisnik vidi pregled pre otvaranja ciljnog generatora.
- C1.3 Ciljni generator prevodi paket u SVOJE kontrole kroz svoj rečnik akcija; ono što nema ekvivalent se imenuje („razmera 21:9 nije dostupna na ovom modelu — postavljeno 16:9").
- C1.4 Živo stanje pobeđuje: paket nikad ne gazi polje koje je korisnik u ciljnom generatoru menjao posle nastanka paketa.
- C1.5 Paket čuva poreklo: asset nastao iz njega nosi `source.correlationId` (lineage iz Faze B se nastavlja preko generatora).
- C1.6 Podržani prelazi u prvoj verziji: image → video, image → 3D, storyboard → image, video → audio. Ostali se dodaju bez promene šeme.

### C2 — Capability contract
- C2.1 Stvorio objavljuje dokument (`contractVersion`, `generatedAt`): akcije po generatoru (ime, polja, `approval` klasa iz Faze B), modeli (id, trajanja, razmere, kvaliteti, broj i vrste referenci, limit prompta, audio, status `active / retired`), i verzija cenovnika.
- C2.2 Generiše se iz istih definicija iz kojih Stvorio radi (rečnik akcija, konfiguracija modela) — ne piše se rukom.
- C2.3 Senka ga čita kroz bridge (`action: "contract"`, uz `If-None-Match` po verziji), kešira, i iz njega gradi sekciju „Actions for this generator" i tabelu modela u briefu.
- C2.4 Tabele modela se iz room skillova uklanjaju TEK kad contract stiže; skill zadržava zanat (kako se kom modelu piše), ne brojeve. Izmena skilla ide kroz `room_review`.
- C2.5 Contract test u Senki: statički `COPILOT_ACTIONS` fallback se poredi sa snimljenim contractom i pada na razlici.
- C2.6 Nepoznata ili novija major verzija → Senka radi sa fallbackom i to GLASNO kaže (startup problem + red na dashboardu), ne tiho.

### C3 — Dashboard i SLO
- C3.1 Jedna Senka stranica (`publish_page`, osvežava se sama), prozor 24 h / 7 d.
- C3.2 Mere: vreme do odgovora p50/p95 · udeo fallbacka na ugrađeni Copilot · udeo odbijenih akcija (receipt, Faza A) · udeo `receipt: missing` · udeo palih rendera i top `error_code` (Faza B) · ocene po modelu i razlogu sa uzorkom (Faza B) · red observation-a i odbijeni zapisi · verzija contracta i room skillova · neuspeli `report`.
- C3.3 Svaka mera prikazuje veličinu uzorka; ispod praga (predlog: 20) piše „premalo podataka", ne procenat.
- C3.4 Početni SLO (predlog, potvrđuje vlasnik): odgovor p95 ≤ 25 s (granica posle koje browser prelazi na ugrađeni Copilot) · fallback ≤ 5% · odbijene akcije ≤ 2% · `receipt: missing` ≤ 5%.
- C3.5 Podaci dolaze iz onoga što već postoji ili nastaje u A i B (observation, receipt, outcomes) — dashboard ne uvodi novo sakupljanje.
- C3.6 Doseg: vlasnik vidi tim; član vidi samo svoje.

---

## 4. Interfejsi i podaci

| Interfejs | Strana | Promena |
|---|---|---|
| `creative_packets` | Stvorio | Nova tabela za paket po šemi C1.1, vezana za folder (samo radi pristupa i odvajanja klijenata) i ciljni generator. Postojeći `generator_chat_threads.handoff` ostaje samo za jednokratnu primenu akcija. |
| Akcija `create_packet` / `apply_packet` | Stvorio vocabulary → Senka | Nove akcije, klasa `publish`. |
| `claim` odgovor | Stvorio | + `packet` kad ciljni generator ima paket koji čeka. |
| `POST copilot-agent-bridge { action: "contract" }` | Stvorio (novo) | Capability contract, verzionisan. |
| Brief | Senka `copilotMessage` (`src/copilot-bridge.ts` 867+) | Sekcije akcija i modela iz contracta. |
| `RoomObservation` | Senka | + `contractVersion`, `packetId?`. |
| Dashboard | Senka (stranica + čitanje iz Senka Cloud-a) | Novo; samo čita. |

---

## 5. Zavisnosti

- **Od Faze A:** receipt i statusi (mere C3.2), `correlationId` (C1.5), preflight (paket se pre „Run it" proverava istim preflightom).
- **Od Faze B:** `approval` klase (C1.2, C2.1), lineage i ocene (C1.5, C3.2).
- Unutar faze: C2 je nezavisan i može prvi (smanjuje ručno održavanje pre nego što C1 doda nove akcije). C1 posle C2 (nove akcije paketa ulaze odmah u contract). C3 poslednji — bez A i B nema šta da meri osim vremena i fallbacka.
- C3 može imati „tanku" prvu verziju odmah posle Faze A (vreme, fallback, receipt), ako vlasnik želi merenje ranije.

---

## 6. Kriterijumi prihvatanja (proverljivi)

1. Uživo: slika sa dva Elementa i referencom → „nastavi u videu" → video generator se otvara sa istim Elementima, promptom i referencom kao start frame; pregled prikazan pre primene.
2. Test: polje koje je korisnik menjao u ciljnom generatoru posle nastanka paketa ostaje njegovo.
3. Test: vrednost bez ekvivalenta na ciljnom modelu se imenuje u odgovoru, ne nestaje.
4. Upit: asset nastao iz paketa nosi `source.correlationId` izvornog poteza.
5. Test (Senka): contract test pada kad se u snimljeni contract doda akcija koje nema u fallbacku.
6. Pretraga: posle C2.4 u `kit/room/stvorio-video/SKILL.md` nema tabele trajanja/razmera; brief je i dalje sadrži (iz contracta).
7. Test: contract sa nepoznatom major verzijom → fallback + startup problem zabeležen.
8. Dashboard prikazuje svih devet mera iz C3.2; za meru sa uzorkom < 20 piše „premalo podataka".
9. Kontrola tačnosti: broj odbijenih akcija na dashboardu za jedan dan = broj iz upita nad observation zapisima tog dana.

---

## 7. Postojeći kod za uklanjanje

Nema. Pretraga oba repoa (2026-11-13) ne nalazi kod za kreativna pravila ili stilove po folderu ili eventu.

---

## 8. Otvorena pitanja

1. ~~Šta danas nosi `generator_chat_threads.handoff`?~~ **PROVERENO 2026-11-13:** sadrži samo identifikator poruke, izvor, niz akcija i vreme jednokratne primene; browser ga nakon primene označi sa `applied_at`. **ODLUKA:** Creative Packet ide u novu `creative_packets` tabelu, jer je trajan, verzionisan i treba lineage, a handoff se troši i prepisuje.
2. Contract kao bridge akcija ili kao javni statički JSON uz deploy? Predlog: bridge akcija (isti ključ, nema javne površine).
3. Gde živi dashboard: Senka stranica (predlog) ili ekran u Stvorio adminu?
4. SLO pragovi iz C3.4 — potvrditi ili zameniti posle dve nedelje merenja?
5. Da li u prvu verziju paketa ulazi i prelaz video → video (nastavak kadra), koji nije u listi C1.6?
