# Paralelni radnici — tri režima, jedan mehanizam

Do sada je jedan zadatak išao jednom modelu. Ovde se radi paralelizacija na
više načina. Razlika je **šta radnik sme da dira** i **koji zadatak dobija**.

| | Ask all (consensus) | Fan out | Scatter |
|---|---|---|---|
| Pitanje / zadatak | isto pitanje svima | isti zadatak svima | **različit** (1 po liniji) |
| Piše fajlove | **ne, nijedan** | da, svaki u svom | da, svaki u svom |
| Gde radi | nigde, samo odgovara | svoj `git worktree` | svoj `git worktree` |
| Šta dobiješ | N odgovora jedan pored drugog | N grana koje biraš | N grana koje biraš |
| Merge | nema šta | **ti biraš**, kroz MQ | **ti biraš**, kroz MQ |

## Ask all — kad ne znaš šta je tačno

Isto pitanje ide svim dostupnim modelima odjednom. Nijedan ne sme da piše —
to im je u sistemskom promptu i dokazano testom na samom šavu, ne verovanjem
konstanti.

**Vrednost je NESLAGANJE.** Kad četiri modela odgovore različito, ili je pitanje
loše postavljeno ili je problem stvarno težak — i oboje vredi znati pre nego što
se napiše i jedna linija koda. Zato sistem nikad ne bira pobednika i nikad ne
spaja odgovore u jedan. Tri različita odgovora ostaju tri.

## Fan out — kad hoćeš da vidiš više rešenja

Isti zadatak ide svim modelima, ali svaki dobije **svoj `git worktree`** i svoju
grana `fanout/<run>/<model>`. Isti `.git`, odvojeni folderi — ništa se ne kopira,
a niko nikom ne gazi fajlove.

Izolacija je **sposobnost, ne uputstvo**: policy gate dobija taj folder kao
`workDir`, pa radnik koji pokuša da piše napolje bude odbijen.

## Scatter — kad deliš poslove

Niz zadataka (jedan po redu) deli se dostupnim modelima. Svaki radnik dobija
**jedan specifičan zadatak** i svoj izolovani `git worktree`.
Kao i kod fanouta, ništa se ne kopira, niko ne gazi tuđi rad, i **ništa se ne merge-uje automatski**. Ti biraš koje ćeš spojiti na kraju.

## Šta se prijavljuje

Prvo **ko NIJE odgovorio**, po imenu i sa razlogom. Tek onda odgovori.

Obrnut redosled — tri dobra odgovora gore, dva otkaza dole — čita se kao
slaganje. Konsenzus dvojice predstavljen kao konsenzus četvorice je gori nego
nikakav konsenzus, jer izgleda kao dokaz.

Radnik koji je stao kao `exhausted` nosi upozorenje da odgovor **nije završen**.
Njegov delimičan odgovor pored završenog, bez te oznake, je tiha greška.

## Šta košta

Pet modela na isto pitanje je pet računa. Cena svakog radnika ulazi u isti
ledger kao i običan potez, pa se vidi u zbiru sesije.

Zato:
- **Fan out traži potvrdu** pre pokretanja — pravi grane u repou.
- Radnik koji je udario u rate limit u paralelnoj rundi **ne ide na cooldown**:
  to je bila nabijena runda i ne govori ništa o tome da li sledeći običan potez
  treba da izbegava tog provajdera.

## Granica

Sesija ima jedan slot. Fan-out ga uzima kao i svaki drugi potez — pet radnika
odjednom je i dalje **jedan potez** tog razgovora. Obična poruka poslata u
međuvremenu se odbija, jer bi dve linije rada završile u jednom transkriptu.

Slot se zauzima **pre prvog `await`-a**. Provera pa `await` ostavlja prozor u
kom drugi pozivalac prođe istu proveru — izmereno, ne pretpostavljeno.
