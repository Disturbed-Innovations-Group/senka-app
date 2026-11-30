# Provere (hooks) — tvoje sopstvene zabrane

Senka već ima ugrađeni gate: svaki poziv alata prolazi kroz `src/policy.ts`
pre nego što se bilo šta desi. Tu su tajne, široki `git add`, sirovi `merge`,
brisanje, opseg sesije.

**Provere su za ono što gate ne zna.** Tvoje pravilo, tvoj fajl, bez diranja
koda Senke.

---

## Jedno pravilo iznad svih

**Provera može samo da POOŠTRI odluku, nikad da je olabavi.**

| Gate kaže | Provera kaže | Ishod |
|---|---|---|
| dozvoli | dozvoli | dozvoli |
| dozvoli | pitaj | **pitaj** |
| dozvoli | odbij | **odbij** |
| pitaj | dozvoli | pitaj *(provera se ignoriše)* |
| pitaj | odbij | **odbij** |
| odbij | bilo šta | **odbij** *(provera se i ne poziva)* |

Zašto baš tako: provera koja bi mogla da otključa gate bila bi način da se
zaštita ukine pisanjem skripta. Ovako pokvarena provera može da **zaustavi**
rad — što se odmah vidi i žali — ali nikad da propusti nešto što je gate
odbio, što se ne bi videlo nikad.

## Provera koja pukne = ODBIJANJE

Suprotno od tvojih Claude hookova, koji padaju otvoreno. Oni stoje ispred
*poruka*, pa bi pad ućutkao svih deset sesija zbog kozmetike.

Ove stoje ispred **efekata**. Provera koja je trebalo nešto da odbije, a
umesto toga pukla — ne sme da se čita kao pristanak.

Odbijanjem se završava: nepostojeći fajl, izlazni kod ≠ 0, timeout, prazan
izlaz, izlaz koji nije JSON, odgovor koji nije `allow`/`ask`/`deny`, i
`deny` bez razloga.

---

## Kako se piše

Fajl: `state/hooks.json` u repou Senke. Ako ga nema — nema provera, i to je
normalno stanje.

```json
[
  {
    "name": "cuvaj-migracije",
    "command": "C:\\Program Files\\nodejs\\node.exe",
    "args": ["C:\\Users\\Korisnik\\senka\\hooks\\cuvaj-migracije.mjs"],
    "tools": ["write", "edit"],
    "timeoutMs": 3000
  }
]
```

| Polje | Obavezno | Šta je |
|---|---|---|
| `name` | da | Ime u poruci o odbijanju — da znaš KOJA provera te je zaustavila |
| `command` | da | **Apsolutna** putanja do programa |
| `args` | ne | Argumenti |
| `tools` | ne | Za koje alate važi. Bez toga — za sve |
| `timeoutMs` | ne | Podrazumevano 5000. Provera koja ne odgovori do tad = odbijanje |

**`command` mora biti apsolutan.** Relativna putanja se razrešava prema
radnom direktorijumu demona — a to nije mesto na koje si gledao dok si je
pisao. Gore: u repou u koji radnik sme da piše, relativna putanja je provera
koju radnik može da zameni.

**Pokvaren `hooks.json` ruši pokretanje demona, glasno.** Zarez viška ne sme
da znači „nema provera" — to bi značilo da si napisao zaštite koje ne rade, a
da to ne znaš.

## Šta provera dobija i šta vraća

Na **stdin** stiže JSON:

```json
{
  "event": "before-tool",
  "tool": "write",
  "input": { "path": "supabase/migrations/20260920.sql", "content": "..." },
  "workDir": "C:\\Users\\Korisnik\\Documents\\GitHub\\stvorio-development",
  "sessionId": "815d9f70-...",
  "decision": "allow"
}
```

`decision` je ono što je **gate već odlučio**, pa provera može da bude drugo
mišljenje: „gate bi ovo pustio, a ja ipak kažem ne".

Na **stdout** vraća jedan JSON red:

```json
{ "decision": "deny", "reason": "migracije se ne diraju iz sesije" }
```

`reason` je obavezan za `ask` i `deny`. Odbijanje koje ne kaže zašto se ne
popravlja — zaobilazi se.

Ulaz nikad ne prolazi kroz shell. Model piše `input`, i da ide kroz komandnu
liniju, polje `command` bi moglo samo sebe da pokrene.

## Primer

`hooks/cuvaj-migracije.mjs`:

```js
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  const req = JSON.parse(raw);
  const path = String(req.input?.path ?? '');

  const migracija = path.includes('supabase/migrations/');
  process.stdout.write(JSON.stringify(
    migracija
      ? { decision: 'ask', reason: 'ovo je migracija — potvrdi ručno' }
      : { decision: 'allow' },
  ));
});
```

Posle izmene fajla — **restartuj demona.** Provere se čitaju jednom, na
pokretanju. Fajl koji se čita po pozivu bio bi zaštita koju radnik sa pravom
upisa može da izmeni usred posla, i to se ne bi videlo: provera bi prosto
prestala da se pali.

Na pokretanju demon ispiše šta je učitao:

```
hooks: cuvaj-migracije, zabrani-prod
```

ili `hooks: none configured`.

## Gde se provere pozivaju

Na **sva tri mesta gde se nešto stvarno desi**:

1. ugrađeni alati — `execute()`
2. **MCP alati** — `runMcp()` u agent petlji
3. prihvatanje predloga — `applyProposal()`

Sva tri idu kroz istu funkciju (`gate()` u `src/tools.ts`), i to nije stil
nego zaštita: četvrta površina koja zaboravi da pozove provere je tačno rupa
koju je ovaj sloj imao na prvoj reviziji. **MCP alati nisu bili pokriveni** —
`mcp__supabase__execute_sql` je stizao drugom putanjom i nijedna provera se
nije palila, dok je pokretanje i dalje ispisivalo njeno ime, a svaki `write`
kojim bi je korisnik testirao radio.

Ako pišeš proveru sa `tools` listom, ne zaboravi MCP imena — ona su oblika
`mcp__<server>__<alat>`.

Ne pozivaju se kad je gate već odbio: ništa što bi provera rekla ne bi
promenilo ishod, a spora provera bi odugovlačila odbijanje koje je već
odlučeno.

## Šta se vidi u transkriptu

Svaki odgovor provere — i `allow` — upisuje se u log sesije i prikazuje kao
trag:

```
hook cuvaj-migracije: allow
hook zabrani-prod: deny -- migracije se ne diraju iz sesije
```

Zašto i `allow`: provera koju je `tools` lista ISKLJUČILA (recimo `"writes"`
umesto `"write"`) izgleda potpuno isto kao provera koja se pokrenula i
propustila. Bez zapisa, odsustvo odbijanja bi se čitalo kao prisustvo
zaštite.

---

## Hookovi konteksta — `session-start` i `prompt-submit` (2026-10-03)

Isto što rade tvoji Claude Code `SessionStart` i `UserPromptSubmit` hookovi:
**dodaju tekst u prompt radnika.** Ne odlučuju ništa — ne mogu ni da dozvole ni
da odbiju.

| `event` | Kad se pali |
|---|---|
| `before-tool` *(ili bez polja)* | provera iznad — pre svakog alata |
| `session-start` | samo na **prvom** potezu sesije |
| `prompt-submit` | na **svakom** potezu |

```json
[
  {
    "name": "vault-mapa",
    "event": "session-start",
    "command": "C:\\Program Files\\nodejs\\node.exe",
    "args": ["C:\\Users\\Korisnik\\senka\\hooks\\vault-mapa.mjs"],
    "timeoutMs": 5000
  }
]
```

Na **stdin** stiže `{ "event", "workDir", "sessionId", "prompt" }` (`prompt` je
tvoja poruka u tom potezu). Na **stdout** vraća:

```json
{ "context": "tekst koji radnik treba da pročita" }
```

ili `{}` / ništa — „nemam šta da dodam".

- `tools` na hooku konteksta je **greška pri pokretanju** — `tools` važi samo za
  `before-tool`. Isto i pogrešno napisan `event` (`session_start`): hook koji se
  nikad ne pali a čije ime piše na pokretanju je tačno klasa greške koju ovaj
  fajl pokušava da spreči.
- **Pokvaren hook konteksta NE zaustavlja rad** — nema šta da odbije. Ali se ne
  ćuti: radnik u promptu dobije `# Hooks that did not run` sa imenom i razlogom,
  a panel prikaže grešku. Tekst se seče na 8000 znakova po hooku.
- Tekst ide **posle granice keša** (`src/cache-boundary.ts`), pa hook koji se
  menja svakim potezom ne kvari keširanje pravila ispred njega.
