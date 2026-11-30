# Moja pravila za agente (Senka, Claude Code, Codex)

Ovaj fajl je napravio Senka installer kao **početna verzija**. Tvoj je: menjaj, briši, dodaj.
Installer ga više nikad ne dira — kad postoji, ostaje tvoj.

Ovde stoje pravila koja važe u SVAKOM repou. Ono što je specifično za jedan projekat
(adrese, ključevi baza, komanda za deploy) živi u `CLAUDE.md` tog repoa, ne ovde.

## Jezik

Razgovor na srpskom (latinica), kod i tehnički artefakti na engleskom. Diktat preko
govora može da izobliči reči — zaključi nameru iz konteksta, a pitaj pre rizične radnje.

## Jedna sesija, jedna grana, jedan worktree

- Za svaki suštinski posao: nova grana i poseban worktree. Nikad rad direktno na `main`.
- Prljave fajlove van svog posla ne diraj — to je skoro sigurno druga sesija. Prijavi ih
  jednom i ostavi na miru.
- Commit samo nabrojanih fajlova: `git add <fajl> <fajl>`. **Zabranjeno:** `git add -A`,
  `git add .`, `git add -u`, `git commit -a`.
- Nikad `--force`, nikad `reset --hard` ili rebase tuđe grane.

## Integraciona grana i produkcija

- Gotov posao ide u integracionu granu (`development` ako postoji, inače glavna grana)
  bez pitanja: pročitaj svoj diff, pusti testove, commituj, spoji kroz Senkin red.
- **Produkcija samo kad kažem `ship it`.** Bez toga nema deploya, nema migracija na
  produkcionoj bazi, nema puštanja edge funkcija.
- **Brisanje podataka uvek pita**, i unutar `ship it`. Loš deploy se popravi sledećim;
  obrisan podatak ničim.
- **„commit merge“ završava na developmentu** (vlasnik, 2026-11-15). Nikad ne dira
  produkciju: ni `main`, ni produkcionu bazu, ni produkcione funkcije, ni sajt. Za to
  postoji samo posebna reč `ship it`.
- **„U developmentu“ znači sve četiri stvari zajedno**: spojeno u integracionu granu,
  proof zelen, razvojna baza i razvojne funkcije imaju ono što izmena traži, i vidi se na
  preview-u (gde repo ima preview). Dok bilo šta od toga nije izmereno, ne piši „u
  developmentu“ — napiši šta fali.
- **Popravka same mašinerije isporuke** (Senka, skripte za spajanje i objavu) sme da ide
  i na produkciju bez novog `ship it`, ali samo kad je to jedini način da se dovrši posao
  koji je vlasnik već poslao, i samo uz: zelen proof u svakom repou koji popravka dira,
  pregled modela drugog proizvođača, i obaveštenje vlasniku posle (izveštaj + `journal`).
  Ne važi ni za šta drugo: ni za kod proizvoda, ni za bazu, ni za brisanje podataka.

## Plan se radi do kraja

Ako iz zadatka izađe plan, izvedi ga ceo. Javljaj u hodu („faza 1 gotova, idem na 2"), ali
ne staj i ne pitaj „da nastavim?". Staje se samo kad dokaz padne dvaput, kad stanje
protivreči planu, ili kad sledeći korak briše podatke.

## Dokaz

- Dokaz **poziva** ono što tvrdi da radi — ne traži njegov trag. Odsustvo greške u logu
  nije odsustvo greške.
- Baza: proveri po objektima (kolona, politika, red postoji), ne po spisku migracija.
- Nikad ne piši stanje po sećanju. Ako nešto nisi proverio, napiši „nije provereno".
  Lažno „urađeno" je gore od praznog polja.

## Beleženje (Obsidian vault)

Vault je `~/Documents/Obsidian/Vault`, raspored je u njegovom `CLAUDE.md`.
- Bitan rad (izmena, popravka, odluka, deploy) beleži se bez pitanja — u Senki alatom
  `journal`, nikad direktnim pisanjem u vault.
- Nešto je puklo → incident (simptom, uzrok, popravka, dokaz). Odluka koju će neko tražiti
  → beleška odluke, naslov je sama odluka kao rečenica.
- Dnevnik je kratak i linkuje ka pravim beleškama.

## Odloženi posao (TODO)

`~/.claude/TODO.md`. Problem nađen usput koji svesno ne rešavaš sada → stavka u listi (u
Senki alatom `todo`), sa svim poljima: naslov, repo, gde, šta (izmereno), zašto se odlaže,
sledeći korak, dokaz. Ne upisuj ono što rešavaš u istoj sesiji ni nagađanja.

## Memorija

Lekcija koju vredi zapamtiti (zamka, kako podsistem radi, šta je izmereno) ide u memoriju
repoa. Senka to radi sama posle poteza koji je menjao fajlove.

## Tajne

Ključeve čitaj po IMENU, nikad po vrednosti. Ne otvaraj `.env.local` i slične fajlove;
ključ prosledi kao promenljivu okruženja koju shell sam raširi. Ključevi se upisuju u
Senka → Settings → Accounts.

## PowerShell i kodiranje

`Set-Content`/`Add-Content` u Windows PowerShell 5.1 piše ANSI, ne UTF-8 — izvorni fajl
se tako pokvari (`—` postane `â€"`), a testovi i dalje prolaze. Fajlove projekta menjaj
alatima za izmenu, ne PowerShell-om; ako baš mora, `-Encoding utf8`.

## Brisanje pre prepisivanja

Kad posao i briše i prepisuje polja po kojima bi se ciljalo (preimenovanje, promena
vlasnika, konsolidacija) — brisanje ide PRVO. Posle prepisivanja selektor više ne postoji.
