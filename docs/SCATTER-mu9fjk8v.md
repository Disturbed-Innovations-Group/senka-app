# Scatter run `mu9fjk8v` — šta je pet radnika napisalo

Pokrenuto 2026-09-20. Pet modela, pet različitih zadataka, svaki u svom
`git worktree`. Ovaj fajl postoji zato što je izveštaj runa rekao samo
**koliko koraka** je svaki potrošio, a ne **šta je uradio** — pa je rad
nedelju dana stajao nevidljiv u radnim folderima.

## Sažetak

| Radnik | Izveštaj je rekao | Šta je stvarno | Dokaz | Gde je sada |
|---|---|---|---|---|
| **gemini** | `done, 36 koraka, PROVEN` | 53 linije | ✅ GREEN | **commit `b94bd55`** na `fanout/mu9fjk8v/gemini` |
| **claude** | `exhausted, 40 koraka` | 91 linija + 2 nova fajla | ❌ 2 testa padaju | `git stash` na svojoj grani |
| **kimi** | `exhausted, 40 koraka` | **356 linija, 8 fajlova** | ❌ testovi padaju | `git stash` na svojoj grani |
| **gpt** | `exhausted, 40 koraka` | 94 linije | ❌ typecheck pada | `git stash` na svojoj grani |
| **deepseek** | `failed, 11 koraka` | ništa | — | folder ne postoji |

**`exhausted` ne znači neuspeh.** Znači da je radnik potrošio svih 40
koraka. Kimi je napisao najviše od svih pre nego što je stao, a u izveštaju
izgleda isto kao da nije uradio ništa.

## Šta je ko radio

### gemini — auto-memorija *(commitovano, dokazano)*

Posle poteza koji se završi kao `done`, radnik dobije zadatak da sažme
tehničke odluke i sačuva ih kao memoriju. Razlog je onaj koji se stalno
ponavlja: odluka koja živi samo u transkriptu nestaje kad sesija odscroluje,
pa je sledeća sesija ponovo izvodi.

Dira `delegate.ts`: dodaje `allowWrite`, jer je delegat po dizajnu read-only,
a ovo je jedini unutrašnji zadatak koji mora da piše fajl. **Ta zastavica je
deo koji najviše treba pregledati** pre nego što ovo priđe `development`-u.

### claude — inbox *(stash, 2 testa padaju)*

Pregled svih završenih poteza iz svih sesija. Ishod se danas najavi jednom,
na streamu jedne sesije; zatvoriš tab i najava je nestala.

Novi `src/inbox.ts` + `/api/inbox` + brojač na status pollu. Radnik je napisao
i testove — neki prolaze, dva padaju (`a session that cannot be read is named`,
`the inbox is behind the same gate`). Nedovršen rad, tačno kako `exhausted`
kaže.

### kimi — budžetski limit *(stash, testovi padaju)*

Tvrdi limit troška po sesiji, u dolarima. Provera je u `router.ts` zato što je
router jedino mesto kroz koje prolazi svaki put do radnika — pa se „nema više
poziva" ne može zaobići drugim provajderom. Novi `RouteResult` ishod:
`budget_exceeded`.

Najveći rad od svih pet: 356 linija kroz `router`, `cost`, `agent-loop`,
`daemon`, sa testovima uz svaki.

### gpt — prihvatanje grane iz fan-outa *(stash, typecheck pada)*

Dugmad **„Diff vs base"** i **„Accept this branch"** na kartici svakog
radnika, plus rute `/api/fanout/diff` i `/api/fanout/accept`.

Ovo je pola onoga što je korisnik tražio kad je rekao da nema prikaz šta je
Scatter uradio.

## Kako doći do rada

```bash
# gemini — već je commit
cd ../fable-fanout/mu9fjk8v-gemini && git log -1

# ostala tri — u stash-u na svojoj grani
cd ../fable-fanout/mu9fjk8v-kimi
git stash list          # vidi da je tu
git stash show -p       # pročitaj bez primene
git stash pop           # vrati u radni folder
```

## Zašto tri nisu commitovana

Commit gate traži zelen dokaz vezan za tačno stanje stabla. Kod koji pada
testove ne može da prođe, i to je ispravno — gate postoji baš zato. `stash`
sklanja rad iz radnog foldera u git bazu bez lažno zelenog commita.

Da bi bilo koji od ta tri ušao u granu, neko mora prvo da popravi ono što
pada. To je posao, ne formalnost.
