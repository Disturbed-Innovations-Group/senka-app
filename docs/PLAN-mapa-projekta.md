# PLAN — mapa projekta za radnika (repo map)

Nacrt za mogućnost "Daj radniku kratku mapu velikog projekta": umesto da radnik
pronalazi fajlove nasumičnim `glob`/`grep` pozivima, dobija unapred sakupljen,
rangiran i obešen budžetom izvod strukture repoa — po uzoru na Aider repo map
(repomap.md: tagovi definicija po fajlovima, rangiranje po grafu referenci,
budžet tokena). Ovaj fajl je samo plan; nijedan red koda se ne menja.

## 1. Cilj

Radnik u velikom repou (Senka: 737 `.ts` fajlova, ~12 MB u `src/`; Stvorio je
veći) danas svaki put kreće od nule: `glob` po imenu, `grep` po reči, pa čitanje
pogodaka. To je sporo, troši korake i tokena, i opisano je kao glavni trošak u
merenju `session-speedup-tests-dominate-time-before-parallel-workers-2026-10-23`.

Cilj: uz svaki potez radnik u system prompt dobija kratku **mapu repoa** — listu
najrelevantnijih fajlova sa ključnim definicijama (potpisi funkcija, klasa,
interfejsa) i odnosima između fajlova — takvu da:

- stane u zadati budžet (predlog: 8–16 KB, meri se eksperimentom),
- je rangirana prema sadržaju zahteva (ne ista mapa svaki put),
- je sveža do nivoa commit-a (nije zastarela između dva commita),
- ne umeće nijednu novu zavisnost van onoga što repo već ima.

Mera uspeha nije "lepša mapa" nego manje čitanja uz istu ili bolju tačnost —
brojčano, kroz eksperiment u sekciji 6.

## 2. Postojeće stanje

Mapa koda repoa **ne postoji**. Radnik vidi repo isključivo kroz alate. Šta
postoji i šta je različito od ovog predloga:

| Šta | Gde | Čemu služi |
|---|---|---|
| `src/repo-profile.ts` (`Site` :28, `Backend` :50, `parseProfile` :76, lista repoa :133) | senka.json u korenu repoa | Kako se vidi produkcija (sajtovi, backendi) — ne dira strukturu koda. |
| `src/repo-profile.test.ts:7` | testovi profila | Gornje. |
| `src/journal.ts` (:14, :98, :241, :458) | "project map" = `Projects/<X>/<X>.md` u Obsidian vaultu | Ljudski održavana beleška o stanju projekta, piše journal. Nije mapa koda. |
| `src/knowledge.ts:93` `loadVaultProject`, cap `VAULT_MAP_CAP = 8192` (:72) | ucrtava vault mapu u kontekst | Capovani tekst odluka/incidenata, ne struktura fajlova. |
| `src/project-map-update.test.ts` (ceo fajl) | testovi ažuriranja vault mape | Gornje. |
| Alati `read` (:235), `grep` (:295), `glob` (:308) u `src/tools.ts` | jedini put kojim radnik vidi repo | Ono što mapa treba da skrati, ne zameni. |
| `src/knowledge.ts:701` `selectMemories`, :652 `selectSkills` | rečničko rangiranje za kontekst | Gotov obrazac za skoring po preklapanju reči — mapa koristi isti stil. |
| `src/knowledge.ts:762` `buildContext`, budžet `budgetBytes = 120_000` (:767, provera :885) | sklapanje system prompta | Mesto gde mapa ulazi; budžet se već računa u bajtovima. |
| `src/cache-boundary.ts:18` `CACHE_BOUNDARY` | granica prompt keša | Sve iznad je stabilno po sesiji, sve ispod se ponovo broji po potezu. |
| `src/context-engine.ts:138` i :252 (pozivi `buildContext`), first-turn scope check (:145–180), `src/scope-guard.ts:30` `scopeNotice` | priprema konteksta po potezu | Obrazac: rokovi (`PREP_DEADLINE_MS`), "poslednje dobro + upozorenje" (`lastRulesOrNone`). |
| `src/daemon.ts:504` | osnovni system prompt | Prvi sloj konteksta; mapa ne ide ovde nego iznad granice keša, ispod projektnih pravila. |
| `scripts/probe-all-models.mjs` + `docs/model-probe-2026-10-28.md` | gotov obrazac merenja modela | Svaki model u svom svežem folderu, isti zadatak, rok po modelu, mereni koraci i tokeni — eksperiment (sekcija 6) ide istim obrascem. |

Važna razlika: Aiderov repo map je mapa **koda** (simboli + grafovi
zavisnosti). Sve što Senka danas zove "project map" je mapa **posla**
(vault beleška). Plan koristi Aiderovo značenje i ne dira postojeće
repo-profile / vault mehanizme.

## 3. Dizajn mape

### 3.1 Izvlačenje definicija (parser)

Aider koristi tree-sitter tagove (univerzalno po jezicima). Dve opcije:

- **tree-sitter** — precizan za sve jezike, ali nova **nativna** zavisnost
  (prebuild/node-gyp na Windows-u; repo danas ima tačno jednu runtime
  zavisnost, `typescript` u `package.json:21`). Rizik instalacije i održavanja
  na svim mašinama koje Senka koristi.
- **TypeScript compiler API** (`typescript` ^5.8.3 je već runtime zavisnost,
  `package.json:21`) — `ts.createSourceFile` + obilazak daje tačne deklaracije
  (funkcije, klase, interfejsi, export-i) sa potpisima, bez ijednog novog
  paketa. Nedostatak: samo `.ts`/`.tsx`/`.mts`/`.cts`.
- **Fallback za ostalo** (`.mjs`, `.ps1`, `.sql`, `.css`): prost red-po-red
  izvlačilac deklarativnih linija (`function X(`, `CREATE TABLE`, i sl.).
  Jezici bez parsera ne pokvaravaju mapu — padaju na "fajl postoji, bez
  simbola".

**Izbor: TypeScript compiler API + red-po-red fallback.** Razlog: oba ciljna
repoa (Senka, Stvorio) su pretežno TypeScript; budžet celog posla je
"least new code"; nativna zavisnost tree-sitter-a nije opravdana za jedan
jezik koji već imamo kompilator za. Aiderov tree-sitter ostaje uzor za format
izlaza (ime fajla, pa simboli sa potpisima, `⋮...` preskoci), ne i za tehnologiju.

### 3.2 Rangiranje

Aider: PageRank po grafu gde su čvorovi fajlovi, a ivice zavisnosti
(import/referenca), uz proširenje kad budžet dozvoli. Predlog, u istom duhu ali
bez nove zavisnosti:

1. **Graf**: čvor = fajl; ivica = import/require iz fajla A u fajl B. Gradnja
   grafa je jedan prolaz kroz već izvučene deklaracije + jednostavan sken
   import linija.
2. **Globalni značaj**: PageRank (implementacija ~50 linija, bez zavisnosti)
   ili jeftinije in-degree skoring — odluka se meri u eksperimentu; počinje
   se od in-degree jer je dovoljan i predvidljiv.
3. **Relevantnost zahtevu**: preklapanje reči zahteva sa imenima fajlova,
   simbola i putanja — isti obrazac kao `selectMemories` (`src/knowledge.ts:701`).
4. **Konačni skor** = normalizovani(zahtev) + normalizovani(graf), uz uvek-uključeno:
   fajlovi spomenuti u samom zahtevu, `CLAUDE.md`, i fajlovi koje je radnik
   već pročitao u sesiji (sveži trag iz istorije poteza).

### 3.3 Budžet

Budžet u **bajtovima**, kao ceo kontekst (`budgetBytes = 120_000`,
`src/knowledge.ts:767`). Mapa ima svoj pod-budžet, predlog `MAP_CAP = 12_000`
bajtova, podešiv; računica po simbolu, odsecanje po skoru uz rečenju
"[... odseceno, N simbola van budžeta]" — isti obrazac kao `VAULT_MAP_CAP`
(`src/knowledge.ts:72`). Token-procena ne uvodi se nova: repo već računa
bajtove; eksperiment meri prave tokene kroz probe.

### 3.4 Keširanje i osvežavanje

- Keš po **glavnom checkout-u** repoa (ne po worktree-u), u Senka stanju:
  `state/repo-maps/<hash-putanje>.json` (sirovi indeks: fajl → simboli,
  ivice) + renderovani tekst po zahtevu.
- Ključ svežine: `git rev-parse HEAD` + mtime git indeksa. Različit → mapa se
  **ponovo računa u pozadini**, a potez koji čeka dobija poslednju dobru uz
  natpis "mapa do commita `<sha>`" — isti obrazac kao `lastRulesOrNone`
  (`src/context-engine.ts`): nikad blokirati potez na mapi.
- Prva izrada za veliki repo je jednokratni trošak (meri se; cilj < 30 s za
  Senka repoa, uz inkrementalno ažuriranje po promenjenim fajlovima posle).

## 4. Gde se mapa ubacuje u kontekst radnika

U `buildContext` (`src/knowledge.ts:762`), kao nova sekcija **ispod
`CACHE_BOUNDARY`** (`src/cache-boundary.ts:18`) — jer je rangiranje po zahtevu
menja sadržaj svakog poteza, a granica keša postoji upravo da se takvi delovi
ne naplaćuju kao ceo prompt (komentar u `buildContext` ispod boundary-ja).

Redosled: posle sekcije "Relevant measured findings" (tamo pripada po logici
"sve što je mereno/izmereno"), pre bodova skillova (skillovi su procedure,
mape su indeks). Naslov sekcije: `# Mapa projekta` uz prvu rečenicu koja kaže
da je mapa indeks, ne istina — pre izmene fajla se i dalje čita (`read`), kao
što `read` alat i danas zahteva. Mapa ne ulazi u osnovni prompt (`src/daemon.ts:504`)
ni u project rules: oni su stabilni, mapa nije.

Učitavanje radi `context-engine.ts` u `prepare()` — isti okvir rokova
(`PREP_DEADLINE_MS`) i isto "reklo se zašto nema" kroz `skipped` upozorenja
kako već rade project rules i vault beleške.

## 5. Koraci izmene po fajlovima

1. **`src/repo-map.ts` (novo)** — izvlačenje simbola (TS compiler API + fallback),
   graf importa, skoring (zahtev + graf), render u tekst uz `MAP_CAP`,
   keš u `state/repo-maps/`, provera svežine po git HEAD. Jedini veći fajl.
2. **`src/repo-map.test.ts` (novo)** — jedinični testovi: izvlačenje na fixture
   repou (3–4 fajla), determinizam rangiranja, cap + rečenje o odsecanju,
   zastarela mapa = poslednja dobra + natpis, neuspeh čitanja = `skipped`.
3. **`src/knowledge.ts`** — `KnowledgeSet` dobija `repoMap?: string`;
   `buildContext` dobija sekciju ispod boundary-ja (kao u sekciji 4);
   `MAP_CAP` konstanta pored `VAULT_MAP_CAP`.
4. **`src/context-engine.ts`** — u `prepare()`: poziv `repoMapFor(here, request)`
   pod rokom; rezultat u `KnowledgeSet`; `skipped` upozorenje kad ne stigne.
5. **`docs/PLAN-mapa-projekta.md` (ovaj fajl)** — ostaje kao zapis odluke.
6. **Eksperiment (sekcija 6)**: `scripts/probe-repo-map.mjs` po obrascu
   `scripts/probe-all-models.mjs`, plus fiksni skup od 10 pitanja.

Ništa od gornjeg se ne radi dok eksperiment ne da brojke; koraci 1–2 su
dovoljni da se eksperiment pokrene, 3–4 su usvajanje.

## 6. Eksperiment pre usvajanja

Obrazac: `scripts/probe-all-models.mjs` (`docs/model-probe-2026-10-28.md`) —
isti model, isti zadaci, svako merenje u svom svežem folderu, rok po pokušaju.

Protokol:

1. **Deset pitanja** o kodu Senka repoa (npr. "gde se slaže system prompt radnika",
   "koji fajl odlučuje o dozvoli za brisanje", "gde se piše journal") — odabrano
   tako da odgovor traži pronalaženje fajla, ne znanje napamet. ista deset za
   svaki pokušaj.
2. **Dve grupe**: (A) bez mape — stanje danas; (B) sa mapom ubacenom kao u
   sekciji 4. Isti model (claude-opus-5-5, da podaci budu uporedivi sa
   postojećim merenjima), isti alati, isti rok.
3. **Meri se po pokušaju**: tačnost (pogodjen ciljni fajl — proverava se ručno
   po odgovoru), broj različitih fajlova pročitanih alatima (iz istorije poteza),
   ulazni tokeni (dokle god provajder ih vraća).
4. **Ponovljivost**: svaka grupa 3 puta; uzima se medijan.
5. **Drugi repo**: ista deset-pitanja-šema na Stvorio repou (manje pitanja,
   ista dva uslova) da se ne usvaja na jednom repou.

**Kriterijum usvajanja (brojčan, sva tri moraju da važe na oba repoa):**
tačnost grupe B ≥ tačnost grupe A (nijedno pitanje više pogrešno), i bar jedno
od: medijan pročitanih fajlova ↓ ≥ 30% ili medijan ulaznih tokena ↓ ≥ 20%, i
nula pogrešnih izmena fajlova u grupi B (mapa ne sme da navede radnika da
pogrešno edituje). Ako kriterijum ne prođe, mapa se ne ubacuje u kontekst
(koraci 3–4 se ne rade) — ostaje zaključak eksperimenta u ovom fajlu.

### Rezultati prve probe (2026-11-28)

Na Senki su obe varijante pogodile 10 od 10 fajlova. Sa mapom je medijan
različitih poziva alatima za čitanje i pretragu pao sa 2 na 1, a medijan
prijavljenih ulaznih tokena sa 40.585 na 28.935.

Na čistom razvojnom prikazu Stvorija, na pet pitanja, varijanta bez mape
pogodila je 2 od 5, a sa mapom 4 od 5. Bez mape su tri pokušaja istekla,
a sa mapom jedan. Medijan poziva alatima pao je sa 1 na 0. Među pokušajima
za koje je provajder prijavio potrošnju, medijan je porastao sa 21.963
na 29.147 ulaznih tokena.

Obe probe imaju po jedno ponavljanje. Pozivi alatima i broj pročitanih
fajlova su različite mere. Istekli pokušaji izostaju iz medijana tokena,
pa uzorci potrošnje na Stvoriju nisu uporedivi. Mapa ostaje u probnoj skripti
dok se planirani dokaz ne ponovi sa brojanjem pročitanih fajlova.

### Ponovljeno merenje (2026-11-28)

Svako pitanje je pokrenuto tri puta u oba uslova. Skripta je brojala različite fajlove čiji je sadržaj prikazan kroz alate za čitanje i pretragu. Svi pokušaji su završili. Izlazni kod skripte je bio 0.

Na Senki je tačnost porasla sa 29/30 na 30/30, a medijan ulaznih tokena pao sa 40.442 na 28.984. Medijan prikazanih fajlova bio je 39 bez mape (27 izmerenih pokušaja) i 1 uz mapu (30 izmerenih pokušaja). Za odluku je korišćena potpuno izmerena potrošnja tokena.

Na Stvoriju su oba uslova dala 15/15, a medijan prikazanih fajlova pao je sa 2 na 1. Medijan ulaznih tokena porastao je sa 24.429 na 29.344. U oba repozitorijuma uz mapu je zabeleženo nula izmena. Stvorio je prošao prag po broju fajlova, pa se mapa uključuje u kontekst oba repozitorijuma.

Indeks je vezan za konkretnu radnu kopiju i osvežava se kad se promeni HEAD ili Git indeks. Ostaje u memoriji radnika koji priprema kontekst. Kad novo čitanje zakasni, potez može da koristi prethodni indeks uz oznaku njegovog commita i vidljivu napomenu.

## 7. Testovi

- **Jedinični** (`src/repo-map.test.ts`): simboli iz `.ts` fixture-a (funkcija,
  klasa, interfejs, export), fallback za `.mjs`/`.sql`, rangiranje je
  determinističko, `MAP_CAP` se poštuje uz rečenje o odsecanju, keš hit/miss,
  zastarelost po HEAD.
- **Kontekst** (`src/context-service.test.ts` stil): mapa se pojavljuje u
  system promptu ispod `CACHE_BOUNDARY`; ne učitava se kad git ne odgovori uz
  `skipped` upozorenje; zastarela mapa nosi natpis o commitu.
- **Regresija keša**: sekcija mape se ne pojavljuje iznad boundary-ja (postojeći
  `cache-boundary.test.ts` obrazac).
- **Eksperiment**: nije test nego probe skripta; njen izlaz se čuva kao dokaz
  (kao `docs/model-probe-2026-10-28.md`).

## 8. Rizici

- **Zastarela mapa** — radnik veruje mapi umesto disku. Ublažavanje: natpis o
  commitu do kog važi, obavezan `read` pre izmene (rečenje u samoj sekciji),
  osvežavanje po HEAD.
- **Trošak konteksta** — mapa pojede budžet koji koriste skillovi. Ublažavanje:
  `MAP_CAP` se računa unutar postojećeg `budgetBytes`; upozorenje kad skill
  ne stane već postoji (`src/knowledge.ts:885`) i produžava se istim stilom.
- **Nove zavisnosti** — izbegnuto izborom TS compiler API-ja; tree-sitter ostaje
  samo ako fallback pokaže da je neupotrebljiv za Stvorio sadržaj.
- **Veliki repo / prva izrada** — jednokratni trošak; meri se, i ide u pozadinu.
- **Pogrešno rangiranje** — mapa krije pravi fajl. Ublažavanje: eksperiment
  meri tačnost, a radnik zadržava sve alate (`glob`, `grep` ostaju ponuđeni).
- **Windows putanje** — keš ključ po putanji repoa; postojeći obrasci
  (`outside-paths.ts`) pokrivaju normalizaciju.

## 9. Procena

Cilj 4–7 dana radnim tempom jedne sesije: dan 1–2 izvlačenje + rangiranje +
jedinični testovi; dan 3 ubacivanje u `buildContext`/`context-engine` +
kontekst testovi; dan 4 eksperiment (probe skripta + dva repoa, 3 ponavljanja);
dan 5–7 procena rezultata, odluka o usvajanju, dorada cap-a po merenju. Ako
kriterijum ne prođe, posao se završava zaključkom eksperimenta bez ubacivanja
u kontekst — to je i dalje ispravan ishod.

## 10. Otvorena pitanja

1. `MAP_CAP` početna vrednost: 12_000 bajtova (predlog) ili manje dok se ne
   izmeri uticaj na skill budžet?
2. Rangiranje: in-degree (jeftinije, predvidljivije) ili PageRank (bliže Aideru)
   — meriti oba u eksperimentu ili odmah PageRank?
3. Test fajlovi (`*.test.ts`) u mapi: uključeni (puna slika) ili isključeni
   (manja mapa), uz `glob` kao rezervu?
4. Keš u `state/repo-maps/` (predlog) ili u repou (`.senka/`) — da li druga
   mašina sme da deli keš preko repoa?
5. Da li mapa ulazi i u read-only delegate/istraživačke radnike (veći efekat,
   više troška) ili samo u glavnog radnika u prvoj fazi?
