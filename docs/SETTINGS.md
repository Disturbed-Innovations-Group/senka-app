# Settings — šta sve može da stoji unutra

Predlog, ne odluka. Podeljeno po tome **gde vrednost živi**, jer to određuje
šta se dešava kad je promeniš — i to je jedina podela koja te ne iznenadi
kasnije.

## Tri mesta, tri ponašanja

| Gde živi | Vredi za | Kad promeniš |
|---|---|---|
| **Ovaj browser** | samo ovaj uređaj | odmah |
| **Sesija** | jedan razgovor | tek za **NOVU** sesiju |
| **Demon** | sve i svuda | traži restart demona |

Ova razlika je najčešći izvor zbunjenosti: upališ nešto, ne desi se ništa, jer
vrednost važi tek od sledeće sesije. Zato svaki prekidač mora da **kaže kad
stupa na snagu**, ne samo šta radi.

---

## 1. Izgled — ovaj uređaj, odmah

| Stavka | Opcije | Napomena |
|---|---|---|
| **Tema** | Dark+ · Light+ · Visok kontrast · Prati sistem | već napisano u CSS-u, fali prekidač |
| **UI text size** | 85% – 150% | rail, header, dugmad, meniji, settings — `--fo-scale` |
| **Conversation text size** | 85% – 180% | razgovor u sredini + polje za kucanje — `--fo-text-scale`; `.fo-log` ponovo izvodi `--fo-font*` iz nje. Stari sačuvan `scale` bez `textScale` se prenosi i na razgovor |
| **Gustina** | Normalno · Zbijeno | manji razmaci, više poruka na ekranu |
| **Font** | sistemski · mono svuda | mono za ljude koji čitaju kod ceo dan |
| **Širina razgovora** | uska · puna | duge linije se teško prate na širokom ekranu |

Sve u browseru, odmah, bez ikakvog dodira sa demonom.

## 2. Ponašanje — po sesiji

Ovo tri već postoje kao dugmad u composeru. U settings-u bi bila **vidljiva sa
objašnjenjem**, umesto da se otkrivaju slučajno.

| Stavka | Sad | Šta radi |
|---|---|---|
| **Auto-odobri** | `Auto ✓` | git čišćenje ide samo; brisanje fajlova i redova **uvek pita** |
| **Proof gate** | `Proof ✓` | radnik mora da prođe dokaz pre „gotovo" |
| **Pregled izmena** | nema prekidač | svaka izmena kao diff koji odobravaš |

**Vredna dopuna — podrazumevani model po klasi zadatka.** Danas je redosled u
kodu (`classify.ts`). U settings-u bi bio vidljiv i menjiv:

```
lak zadatak     → deepseek
običan          → gemini
težak           → claude
```

Da vidiš zašto je pitanje otišlo baš tamo, i da promeniš ako ti ne odgovara.

## 3. Modeli i ključevi

**Ključeve NE unosiš ovde.** Oni žive u vault-u i prosleđuju se po referenci —
ceo sistem je napravljen tako da vrednost ključa nikad ne prođe kroz UI, log
ili transkript. Polje za unos bi tu granicu probilo.

Ono što settings **može**:

| Stavka | Šta pokazuje |
|---|---|
| **Stanje ključeva** | `ANTROPHIC ✓ · OPEN_AI ✓ · GOOGLE_AI_API_KEY ✓` — postoji ili ne, nikad vrednost |
| **Komanda za dodavanje** | `./scripts/secrets.ps1 set <IME>`, sa dugmetom „kopiraj" |
| **Uključi/isključi model** | imaš ključ ali ne želiš da ga sistem koristi |
| **Redosled** | koji se prvi pokušava |

## 4. Trošak

| Stavka | Zašto |
|---|---|
| **Dnevni limit** | upozori ili stani na $X — fan-out na 5 modela ume da iznenadi |
| **Upozori pre skupog poteza** | „ovo će koštati oko $2, nastavi?" |
| **Prikaz cene** | po potezu · samo ukupno · nikad |

Sistem već meri cenu po modelu; limit je jedino što fali.

## 5. Paralelni rad

| Stavka | Zašto |
|---|---|
| **Koji modeli u fan-out** | danas idu svi dostupni; možda nećeš skupe |
| **Najviše radnika odjednom** | 5 paralelnih poziva je 5 računa |
| **Gde idu worktree-ovi** | podrazumevano `../senka-fanout` |
| **Ponudi brisanje praznih** | demon ih sad samo prijavljuje |

## 6. Pristup

| Stavka | Napomena |
|---|---|
| **Token** | pokaži da postoji, dugme za rotaciju, **nikad vrednost** |
| **Adresa** | `127.0.0.1` · Tailscale · LAN — poziva `enable-remote.ps1` |
| **Veza sa telefonom** | **QR kod** sa adresom i tokenom — skeniraš, gotovo |
| **Odjavi ovaj uređaj** | obriši token iz ovog browsera |

QR kod rešava pravi problem: danas moraš da kucaš token na telefonu, što je
i navelo na to da ga jednom pošalješ u poruci.

## 7. Istorija

| Stavka | Zašto |
|---|---|
| **Koliko zauzima** | demon već meri — 60 sesija |
| **Obriši starije od X** | **uvek pita**, nikad automatski |
| **Izvezi sesiju** | Markdown ili JSON |
| **Kad se kontekst sažima** | podrazumevano 400 KB |

Brisanje istorije je brisanje podataka — po tvom pravilu, staje i pita svaki
put. Nikad reaper koji radi sam.

## 8. Napredno

| Stavka | Zašto |
|---|---|
| **MCP serveri** | vidi 47 alata, isključi one koje ne koristiš |
| **Filtriranje alata** | izmereno: 58 alata = 24k tokena **po pozivu**; isključivo štedi 67–93% |
| **Delegacija** | dozvoli radniku da pita drugog radnika |
| **Najviše koraka** | podrazumevano 40 |
| **Sistemski prompt** | vidi šta se šalje, dodaj svoje |

## 9. O programu

Verzija, adresa demona, broj testova, link na logove, dugme „kopiraj dijagnostiku"
za kad nešto ne radi.

---

# Šta bih uradio prvo

| Red | Šta | Zašto |
|---|---|---|
| **1** | Tema + font | tražio si; jedini deo koji se vidi odmah |
| **2** | Postojeća tri prekidača, sa objašnjenjem | već rade, samo su skriveni |
| **3** | QR za telefon | rešava problem koji si već imao |
| **4** | Stanje ključeva + trošak | vidiš šta radi i šta košta |
| **5** | Ostalo | kad se pokaže da treba |

Prvi red je pola dana. Prva tri su dan.

---

# Jedno pravilo za ceo panel

**Svaka stavka kaže KAD stupa na snagu.** „Primenjuje se na nove sesije" nije
sitnica — bez toga upališ nešto, ne desi se ništa, i zaključiš da je pokvareno.

I: **ništa u settings-u ne sme da olabavi bezbednosnu granicu.** Auto-odobri
nikad ne pokriva nepovratno brisanje. Ključevi se ne unose kroz UI. Token se ne
prikazuje. Te tri stvari nisu podešavanja.
