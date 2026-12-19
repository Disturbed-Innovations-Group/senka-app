# Paralelni radnici — tri režima

Do sada je jedan zadatak išao jednom modelu. Ovde više modela radi odjednom, na
tri načina. Razlika je **šta radnik sme da dira** i **koji zadatak dobija**.
U Multi meniju Consensus stoji u grupi Razmišljanje, a Split work i Same task to
all u grupi Rad.

| | Consensus | Same task to all (`fanout`) | Split work (`subtasks`) |
|---|---|---|---|
| Pitanje / zadatak | isto pitanje svima | isti zadatak svima | **različit** deo posla svakome |
| Piše fajlove | **ne, nijedan** | da, svaki u svom | da, svaki u svom |
| Gde radi | nigde, samo odgovara | svoj `git worktree` | podsesija sa svojim `git worktree` |
| Šta dobiješ | jedan presuđen odgovor i gde se modeli ne slažu | N grana koje biraš | commitove svih delova u grani sesije i jedan zbirni izveštaj |
| Merge | nema šta | **ti biraš**, kroz MQ | delovi se sami vraćaju u granu sesije |

## Consensus — kad hoćeš istinu, ne jedno mišljenje

Do 2026-12-19 ovo su bili Ask all i Debate. Sada su to runde i sudija:

1. **Nezavisni odgovori.** Isto pitanje ide svim dostupnim modelima osim jednog,
   koji se čuva za sudiju. Niko ne vidi tuđi odgovor. Nijedan ne sme da piše —
   to im je u sistemskom promptu i dokazano testom na samom šavu, ne verovanjem
   konstanti.
2. **Osporavanje.** Svaki dobija tuđe odgovore BEZ imena modela i mora da nađe
   najslabije mesto uz dokaz. Stav sme da promeni samo ako navede dokaz koji ga
   je promenio.
3. **Lomljenje slaganja.** Samo kad niko ništa ne ospori: jedan model dobija
   zadatak da obori zajednički zaključak.
4. **Sudija** je model koji NIJE odgovarao. Sporne činjenice proverava sam i
   nikad ne presuđuje po broju glasova.

Sa tačno dva dostupna modela oba odgovaraju i osporavaju se, a sudije NEMA — to
piše u završnoj napomeni. Sa jednim modelom to je jedno mišljenje i tako se i
zove. Sudija koji padne ne zamenjuje se učesnikom. Zaustavljen Consensus nema ni
osporavanje ni presudu.

**Vrednost je i dalje NESLAGANJE.** Kad četiri modela odgovore različito, ili je
pitanje loše postavljeno ili je problem stvarno težak. Presuda to ne briše: u
odgovoru ostaje gde se modeli i posle osporavanja ne slažu i ko je promenio stav.

## Same task to all — kad hoćeš da vidiš više rešenja

Do 2026-12-19 zvao se Fan out. Isti zadatak ide svim modelima, ali svaki dobije
**svoj `git worktree`** i svoju granu `fanout/<run>/<model>`. Isti `.git`,
odvojeni folderi — ništa se ne kopira, a niko nikom ne gazi fajlove. Ništa se ne
merge-uje samo: ti biraš granu.

Izolacija je **sposobnost, ne uputstvo**: policy gate dobija taj folder kao
`workDir`, pa radnik koji pokuša da piše napolje bude odbijen.

## Split work — kad deliš posao

Do 2026-12-19 postojala su dva moda za isto: Scatter i Subtasks. Senka podeli
posao na najviše 10 nezavisnih delova. Svaki deo je podsesija sa svojim modelom,
svojim `git worktree`-om i granom napravljenom od grane sesije. Kad svi završe,
njihovi commitovi se vraćaju u granu sesije i sesija piše jedan zbirni izveštaj.

Lista zadataka data spolja (stari poziv `mode: "scatter"` sa `tasks`, ili više
redova teksta) deli se kako je data, bez planera. Lista duža od 10 grupiše se u
10 delova i nijedna stavka se ne ispušta. Staro ime `scatter` ostaje kao alias
rute; Scatter-ov bazen do 40 zadataka više ne postoji.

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
- **Same task to all traži potvrdu** pre pokretanja — pravi grane u repou.
- Radnik koji je udario u rate limit u paralelnoj rundi **ne ide na cooldown**:
  to je bila nabijena runda i ne govori ništa o tome da li sledeći običan potez
  treba da izbegava tog provajdera.

## Granica

Sesija ima jedan slot. Fan-out ga uzima kao i svaki drugi potez — pet radnika
odjednom je i dalje **jedan potez** tog razgovora. Obična poruka poslata u
međuvremenu se odbija, jer bi dve linije rada završile u jednom transkriptu.

Slot se zauzima **pre prvog `await`-a**. Provera pa `await` ostavlja prozor u
kom drugi pozivalac prođe istu proveru — izmereno, ne pretpostavljeno.
