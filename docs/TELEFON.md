# Senka na telefonu — ceo put

Dva načina. **Za tim: adresa tima, bez Tailscale-a** (odmah ispod). Tailscale
ostaje kao rezerva i radi kao i do sada (od „Tailscale" nadole).

## Bez Tailscale-a (članovi tima)

Računar mora da bude upaljen, sa Senkom prijavljenom u tim.

1. Na računaru: **Settings → Phone**, uključi **Let my phones open this Senka**,
   pa **Add a phone**. Pokaže se QR kod i pored njega isti kod kao tekst (važi
   5 minuta, za jedan telefon).
2. Na telefonu: skeniraj QR kod. Prijavi se mejlom svog Stvorio naloga i kodom
   koji stigne na mejl. Telefon je time odobren i otvara **tvoju** Senku.
3. Prijava važi 30 dana. Posle toga samo mejl i kod — odobrenje telefona ostaje.

**iPhone, ikonica na početnom ekranu:** Share → Add to Home Screen, pa otvori tu
ikonicu i prijavi se **u njoj** još jednom. iPhone joj daje odvojeno pamćenje i
u njoj nema skenera, pa kod ukucaj. Obaveštenja na iPhone-u rade samo odatle.

**Više računara:** telefon pita koji i pamti izbor; menja se u Settings → Phone
na telefonu. **Izgubljen telefon:** Settings → Phone na računaru, **Remove** —
odmah gubi pristup i obaveštenja.

Šta ko vidi: svako samo Senku sa svog računara. Tuđa sesija se vidi samo ako ju
je vlasnik podelio, isto kao na računaru.

Kako je zaštićeno, tri brave jedna za drugom:

| Brava | Ko proverava |
|---|---|
| Prijava nalogom koji je u timu | server tima |
| Isti nalog na telefonu i na računaru | server tima |
| Telefon odobren kodom sa računara | **računar**, ne server |

Vezu otvara računar, i to samo dok je Phone uključen; na ruteru i na računaru se
ništa ne otvara. Server tima samo spaja: ne čuva sesije ni fajlove i ne piše
sadržaj u log. Ko izađe iz tima gubi pristup najkasnije za minut.

---

## Tailscale (rezerva)

Izmereno na ovoj mašini 2026-09-19, pre pisanja:

| Stvar | Stanje |
|---|---|
| Tailscale | **nije instaliran** |
| `FABLE_TOKEN` u vault-u | **nema ga** |
| Demon | vezan za `127.0.0.1` — samo ova mašina |
| Registrovan zadatak | stariji od auth posla, **ne nosi token** (popravlja se sam u koraku 3) |

Četiri koraka. Prva dva radiš ti jer traže tvoju lozinku i tvoju tajnu;
treći je jedna komanda; četvrti je telefon.

---

## Zašto baš Tailscale, a ne port forwarding

Demon pokreće `bash`. To je cela stvar u jednoj rečenici.

Port forwarding na ruteru bi ga izložio celom internetu — svakom skeneru koji
prođe kroz tvoju IP adresu. Tailscale pravi **privatnu mrežu samo između tvojih
uređaja**, prijavljenih na tvoj nalog. Na ruteru se ništa ne otvara, ništa se ne
prosleđuje.

Od 2026-09-19 stoje **dve** brave, ne jedna:

1. **Tailscale** — na mrežu ne može niko osim tvojih prijavljenih uređaja.
2. **Token** — svaki zahtev sa druge mašine mora da ga nosi. Bez njega demon
   **odbija da se pokrene** na širokoj adresi (izlazni kod 1, ne upozorenje).

Druga brava postoji jer prva štiti mrežu, ne demona. Telefon koji ti neko uzme
je i dalje tvoj prijavljen uređaj.

---

## Korak 1 — Tailscale na PC (5 min)

```powershell
winget install Tailscale.Tailscale
```

Posle instalacije:

```powershell
tailscale up
```

Otvoriće browser i tražiti prijavu. Napravi nalog — Google ili GitHub je
najbrže. **Zapamti kojim nalogom si se prijavio**, telefon mora na isti.

Provera da je prošlo:

```powershell
tailscale ip -4
```

Mora da ispiše adresu oblika `100.x.y.z`. Ako ne ispiše ništa, nisi prijavljen —
ponovi `tailscale up`.

---

## Korak 2 — token (2 min)

Napravi vrednost:

```powershell
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Max 256 }))
```

Kopiraj je. Pa je upiši u vault:

```powershell
cd %USERPROFILE%\Documents\GitHub\stvorio-development
./scripts/secrets.ps1 set FABLE_TOKEN
```

Skript će tražiti vrednost — nalepi je.

**Ti kucaš vrednost, ne ja.** Nijedan deo ovog sistema je ne ispisuje: demon pri
startu javlja samo „token required from other machines", nikad koji. Sačuvaj je
negde gde ćeš je naći — trebaće ti na telefonu jednom.

---

## Korak 3 — uključi remote (1 komanda)

```powershell
cd C:\Users\Korisnik\senka
./scripts/enable-remote.ps1
```

Šta radi, tim redom:

1. Proveri da Tailscale postoji i da si prijavljen. Ako nije — stane i kaže šta
   da uradiš, ne pokušava ništa dalje.
2. Proveri da `FABLE_TOKEN` postoji u vault-u. Ako ga nema — stane i pokaže
   komande iz koraka 2. (Bez ove provere demon bi odbio da se digne unutar
   scheduled task-a, gde bi to izgledalo kao „remote ne radi".)
3. Ponovo registruje zadatak sa `-Bind 0.0.0.0` i sa `FABLE_TOKEN` u listi
   ključeva — time se usput popravlja stari zapis koji ga nije nosio.
4. Ispiše adresu na kojoj je demon dostupan.

Dobićeš nešto ovako:

```
  http://100.x.y.z:7777
  (Tailscale address -- works anywhere, on any network)

  http://tvoj-pc.tail1234.ts.net:7777
  (Tailscale name -- easier to type)
```

---

## Korak 4 — telefon (3 min)

1. Instaliraj **Tailscale** iz App Store / Play Store.
2. Prijavi se **istim nalogom** kao na PC-ju.
3. Otvori browser i idi na adresu iz koraka 3, **sa tokenom na kraju**:

```
http://100.x.y.z:7777/?token=TVOJ_TOKEN
```

Stranica uzme token, zapamti ga u browseru, i **odmah ga obriše iz adresne
linije**. Sledeći put samo otvoriš adresu bez ičega.

Brisanje iz adresne linije nije kozmetika: URL ostaje u istoriji, u
screenshotovima, i u onome što browser sinhronizuje u oblak.

---

## Šta radi a šta ne radi na telefonu

| Radi | Ne radi |
|---|---|
| Ceo razgovor, svi modeli | **Mikrofon** — vidi niže |
| Fan-out i consensus | |
| Pregled i odobravanje izmena | |
| Cena po modelu, prekidači | |

**Mikrofon traži bezbedno poreklo.** Browser daje pristup mikrofonu samo na
`https://` ili na `localhost`. Preko Tailscale-a ideš na `http://`, pa
`navigator.mediaDevices` prosto ne postoji — dugme za diktiranje se sakrije i
stranica ti kaže zašto, umesto da pukne bez objašnjenja.

Rešenje postoji (`tailscale cert` + HTTPS), ali je zaseban posao. Reci ako ti
treba diktiranje s telefona.

---

## Ako nešto ne radi

**„Tailscale is not installed"** — korak 1 nije prošao. Proveri sa
`tailscale ip -4`.

**„Tailscale is installed but not connected"** — pokreni `tailscale up`.

**„There is no FABLE_TOKEN in the vault"** — korak 2. Skript ispiše tačne
komande.

**Telefon kaže „this daemon needs a token"** (HTTP 401) — otvorio si adresu bez
`?token=`. Dodaj ga jednom.

**Telefon kaže „that token is not valid"** (HTTP 403) — vrednost se ne poklapa.
Najčešće je razmak pri kopiranju. Ponovi korak 2 sa novom vrednošću i otvori
link ponovo.

**Stranica se ne otvara uopšte** — proveri da su oba uređaja u Tailscale-u:

```powershell
tailscale status
```

Telefon mora da bude na spisku.

---

## Kako da isključiš

```powershell
./scripts/enable-remote.ps1 -Off
```

Vraća demona na `127.0.0.1`. Token ostaje u vault-u i ne smeta ničemu — na
loopback-u se ne traži.

---

## Varijanta bez Tailscale-a

Ako su telefon i PC na **istom Wi-Fi** i ne želiš da instaliraš ništa:

```powershell
./scripts/enable-remote.ps1 -Lan
```

Isto traži token. Otvara pravilo u firewall-u samo za **privatni** profil mreže —
kafić ili hotel ne sme odjednom da postane izložen shell.

Radi samo dok si kod kuće. Tailscale radi svuda.
