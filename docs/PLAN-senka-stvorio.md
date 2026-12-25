# Senka je mozak, Stvorio su ruke i noge

Plan od 2026-12-22. Cilj: svaki korisnik Stvorija radi kroz Senku, Senka je
vidljiva i dostupna, a isti razgovor vodi i kreativni rad i pravljenje programa.

Cilj vlasnikovim rečima: Senka je aktivna veza između čoveka i svega što može da
stvara -- Stvorija sa svim modelima, desktop kreativnih programa (Blender, Unreal),
kodiranja novih sistema i objave na internet.

## Zaključane odluke (vlasnik, 2026-12-22)

Ovo se ne otvara ponovo bez vlasnikove reči.

1. **Senka je uvek lokalna, a mozak donosi korisnik.** Član tima dobija model sa
   timskog servera; svako van tima radi na svojim pretplatama. Timski server ostaje
   samo za tim.
2. **Jedan mod vođen namerom.** Svaka sesija ima jedan dom (repozitorijum, Stvorio
   folder klijenta ili folder sa scenom). Dom određuje gde rezultat pada i čime se
   dokazuje. Coding i Creative su samo dva pogleda na spisak sesija.
3. **Slika ili video tražen usred programiranja** ide u Stvorio folder sa imenom
   repozitorijuma i kao fajl u repozitorijum, uz zapis porekla (prompt, model, folder).
4. **Default modeli i kvalitet se biraju u Settings** (urađeno za slike i video).
5. **Pomoćnik se u celom Stvoriju zove Senka.** Instalacija na računar se nudi u
   uvodnom koraku i preporučena je. Nije uslov: korisnik koji je preskoči radi dalje.
6. **Kad je korisnikov računar ugašen, odgovara Senka u cloudu.** Ugrađeni pomoćnik
   dobija Senkino ime i znanje, a plaća se kreditima korisnika, nikad pretplatama
   tima. Ovo menja plan od 2026-10-11 (ugrađeni i Senkin put se ne spajaju).
7. **Programiranje se pokreće samo iz Senke.** Stvorio ne dobija dugme „Napravi sa
   Senkom“ niti bilo kakav ulaz za programiranje.
8. **Redosled faza:** merenje, povezivanje, vidljivost, uvek budna, dom sesije i
   kreativni krug, VibeCode most, pune ruke. Sledeća faza se ne otvara dok prethodna
   nema dokaz.
9. **Oznake u Senkinom registru:** povezivanje Stvorio naloga (faza 1) je KREATOR,
   a izvoz medija u repozitorijum (faza 5) je TIM.
10. **Merenje na živom Stvoriju je odloženo do posle isporuke.** Do tada se
    izmene proveravaju lokalno. Merila iz tabele ostaju za proveru uživo.

## Faze

| Faza | Šta se radi | Merilo uspeha |
|---|---|---|
| 0 Merenje | Polazne brojke za 30 dana i beleženje razloga zbog kog potez ne stigne do Senke | Jedna strana pokazuje sve brojke i slažu se sa ručnim brojanjem jednog dana |
| 1 Jedno povezivanje | „Poveži Stvorio“ u Senki: sajt se otvori, čovek potvrdi, ključ stigne sam, svakom na njegov nalog | Od instalacije do prvog odgovora manje od 5 minuta, nula ručno nalepljenih ključeva |
| 2 Vidljivost | Ime Senka svuda, njeno stanje na svakoj strani, preporučena instalacija u uvodnom koraku | Udeo aktivnih korisnika sa povezanom Senkom |
| 3 Uvek budna | Više poteza odjednom, red čekanja, Senka u cloudu na kredite korisnika | Najmanje 95% poteza odgovara Senkin mozak |
| 4 Dom sesije i kreativni krug | Senka sama odredi dom; rad pada u folder klijenta; ocena rezultata | Svaki render ima poreklo i pravi folder |
| 5 VibeCode most | Slika i video u repozitorijum sa zapisom porekla; folder po repozitorijumu | Fajl, zapis porekla i Stvorio folder postoje posle jednog poteza |
| 6 Pune ruke | Sve što sajt ume, ume i Senka, ili je zapisano zašto ne | Nula neobjašnjenih razlika |

## Faza 0: šta se meri i odakle

Sve se čita iz žive Stvorio baze, samo čitanjem (transakcija `read only`), bez imena
ljudi. Izmerene brojke su na strani sesije i u Obsidian belešci projekta, ne ovde.

| Broj | Izvor |
|---|---|
| Svi odgovori pomoćnika | `generator_chat_messages` (role `assistant`), po vlasniku niti iz `generator_chat_threads` |
| Odgovori Senke | `copilot_agent_turns` (status `done`); `request.source = senka_dispatch` je rad poslat iz Senke, bez toga je pitanje otkucano na sajtu |
| Vreme do odgovora | `finished_at - created_at`, čekanje na preuzimanje `claimed_at - created_at` |
| Ko ima povezanu Senku | `copilot_agent_hosts` (`last_seen_at`, `serves_team_id`) |
| Ko sme timsku Senku | `team_members.copilot_agent` za prihvaćene članove |
| Niti vezane za Senkinu sesiju | `generator_chat_threads.senka_session_id` |

### Šta danas ne može da se izmeri

- **Razlog zbog kog potez ode ugrađenom pomoćniku.** `copilot-agent-turn` vraća
  `{ fallback, reason }` pregledaču, a pregledač ga samo ispiše u konzolu
  (`agentTransport.ts`). Nigde se ne čuva. Dok se ne čuva, merilo Faze 3 (prelazak
  zbog „ugašena“ ili „zauzeta“ ispod 5%) nema polaznu tačku.
- **Pretplate na timskom serveru** i koliko ih tim troši: podaci su na serveru.
- **Cena jednog odgovora Senke u cloudu** u tokenima; bez nje se ne određuje cena u
  kreditima za odluku 6.

## Popis pre izmena (Stvorio, grana development)

- **Ime pomoćnika:** reč „Copilot“ je u 95 fajlova u `src` (bez testova); najviše u
  `GeneratorChatPanel.tsx`, `useGeneratorChat.ts`, stranama generatora i Directoru.
  Senka se pominje u panelu (prekidač), na marketinškim stranama i u Directoru.
- **Uvodni korak:** `src/components/onboarding/wizard` (Welcome, UseType, About,
  Profile, Team, InvitedWelcome) i obilazak u `onboarding/tour`. Senka se tu ne
  pominje nijednom.
- **Krediti:** ni ugrađeni pomoćnik (`generator-controller`) ni Senkin put
  (`copilot-agent-turn`, `copilot-agent-bridge`) danas ne skidaju kredite; razgovor
  je besplatan, troše samo renderi. Odluka 6 zato uvodi NOVU naplatu: mora imati
  jedno mesto skidanja, zaštitu od dvostruke naplate i dokaz na saldu, ne na zapisu.
- **Ulaz za programiranje u Stvoriju:** ne postoji (pretraga bez pogodaka) i ne uvodi se.
- **Prekidač u panelu:** Senka je podrazumevano uključena samo nalogu za koji je
  pregledač video da ima svoju Senku (`senkaSwitch.ts`).

## Stanje 2026-12-24: izmereno i šta još čeka

Izmereno na produkcijskoj bazi samo čitanjem i na lokalnoj probnoj bazi.

- **Razlozi prelaska na cloud:** tabela postoji na produkciji i prazna je. Od 22. do
  24.12. nije bilo nijednog odgovora pomoćnika, pa nema šta da se uporedi sa ručnim
  brojanjem. Zapis je sada jedan red po nalogu, generatoru, razlogu i satu sa brojačem
  ponavljanja (najviše 7 x 12 x 24 reda dnevno po nalogu), a zbir brojača je broj
  stvarnih pokušaja. Neuspeo upis beleži samo šifru greške baze ili "timeout".
  Rok čuvanja nije određen i ništa se ne briše.
- **Cena odgovora u cloudu:** 111 koraka sa cenom u 30 dana, poslednji 7.12. Približno
  19 odgovora, medijana 4 koraka i 0,48 USD po odgovoru, 90. percentil 0,73 USD.
  Terećenje kredita nije uvedeno: tarifu i mesto gde korisnik vidi cenu određuje
  vlasnik. Zbir po odgovoru (turn_id) stiže na produkciju tek sa ovom isporukom.
- **Dupli MCP folderi:** tri grupe sa istim imenom u jednom MCP eventu, 2, 6 i 11
  foldera, nastale unutar 0,2 s. U prvoj grupi dva videa jednog posla leže u dva
  foldera. Traženje i pravljenje foldera sada idu u jednoj transakciji iza brave
  (mcp_ensure_folder). Postojeći folderi nisu dirani; spajanje ili brisanje čeka
  vlasnikovu reč.
- **Pitanje o objavi:** kartica takvog pitanja kaže da odgovor ništa ne objavljuje i
  da objava ide samo kroz Ship it.
- **Provera pre upisa u Stvoriju:** uz SENKA_PROOF_SCOPE=affected radi testove do kojih
  izmena dopire; red za spajanje i dalje radi ceo paket.
- **Kling 3.0 Pro, Veo 3.1 Generate:** bez promene.
- **FLUX 3 Video:** probni posao na razvojnom Stvoriju prošao je 2026-12-25 i pročitan
  je nazad: posao d957db13-fbb9-4d56-bb9e-3c73f4d2b72d, red videa
  c03b33c2-355b-4a12-bb9c-d91b57518d02 završen, fajl od 5 s sa zvukom sačuvan, jedno
  terećenje od 45 kredita, saldo sa 22564 na 22519. Prvi pokušaj istog dana odbio je
  dobavljač (nalog bez sredstava) i 45 kredita je vraćeno. Ta proba je išla putem kojim
  radi sajt. Istog dana prošao je i jedan poziv generate_video kroz MCP na razvojnom
  Stvoriju: MCP posao 5767abec-b7db-49ff-9264-af0be25e5be1, red videa
  9d0fa7c3-e2d2-4fd2-9289-27a78bdfc67f završen (posao kod dobavljača
  49e3081a-de3c-4c0a-b291-601bc7f7a4f5), fajl od 5 s sa zvukom sačuvan, jedno knjiženje
  od 45 kredita sa oznakom porekla mcp. Nalog probnog ključa ima neograničen plan, pa
  mu se saldo ne menja; skidanje sa salda dokazuje prva proba. FLUX 3 Video je zato
  uključen u MCP katalog (TODO -374 zatvoren); na živi Stvorio stiže tek sa Ship it.

## Odluke vlasnika 2026-12-25 i šta je po njima urađeno

1. **Naplata odgovora Senke u cloudu:** tarifa se ne uvodi sada. Čeka se prvi pun dan
   merenja posle objave, pa se tek onda predlaže (TODO -719). Merenje postoji: svaki
   odgovor se sabira po `turn_id` u `senka_routing_metrics`; nijedna kolona, tabela ni
   kod ne nose cenu za korisnika.
2. **Zauzeta Senka na računaru:** zahtev koji stane u red iza drugog čeka 60 s da ga
   Senka na računaru preuzme (ranije punih pet minuta). Posle toga ga stranica otkaže i
   odgovara Senka u Stvoriju. Server broji preuzimanje (`queue_timeout`, a
   `pickup_timeout` kad zahtev niko nije ni preuzeo) samo kad otkazivanje stvarno uspe:
   ponovljeno otkazivanje ne nalazi ništa i ne broji ništa, a zahtev koji je u
   međuvremenu završen vraća svoj odgovor umesto drugog. Stvorio commit 3f11e5ad,
   migracija `20261225150000_senka_takeover_reasons.sql`.
3. **Senka u uvodu:** poseban korak „Meet Senka“ odmah posle dobrodošlice, označen kao
   preporučen, sa dugmetom „Skip for now“ (posle otvaranja stranice za instalaciju piše
   „Continue“). Važi i za pozvane članove tima. Migracija
   `20261225150100_onboarding_senka_step.sql` dozvoljava korak u `user_onboarding`.
4. **Snimci Senkinih ekrana u Stvoriju:** prave se u vlasnikovom pregledaču, na pregledu
   razvojne verzije, samo gledanjem. Uvodni korak se ne otvara pod vlasnikovim nalogom,
   jer čarobnjak pri otvaranju upisuje u `user_onboarding`; snima se izdvojeno.
5. **Dupli folderi na živom Stvoriju (TODO -768):** izmereno samo čitanjem 2026-12-25.
   19 foldera u tri grupe (2, 6 i 11), svaka nastala unutar 0,2 s. U 44 tabele koje
   pokazuju na folder postoje samo dva reda: po jedan neuspeo video (bez fajla) u svakom
   od dva foldera prve grupe. Druge dve grupe (17 foldera) su potpuno prazne i pripadaju
   nalogu drugog člana tima. Ništa nije spojeno, premešteno ni obrisano; odluka je
   vlasnikova.

## Faza 6: razlike u ponudi

Katalog produkcijskog Stvorija je pokazao 22 modela za slike, 13 od 16 modela za
video, 5 modela za audio i 3 za 3D. Oznaka u katalogu govori da je model ponuđen
preko MCP-a. Spisak ne dokazuje da naplata i čuvanje rade za svaki alat.

- Kling 3.0 Pro ima poseban način rada na sajtu. Preko MCP-a pod istim tarifnim
  ključem radi Kling 3.0 Omni, sa sopstvenom proverom referenci i zvuka.
- Veo 3.1 Generate nema uključen put u MCP katalogu. Direktna podrška traži
  proveru parametara, cene i izlaza za ovaj model.
- FLUX 3 Video: probna predaja i završetak posla prošli su u razvojnom Stvoriju
  2026-12-25 uz proveru reda posla i terećenja (posao
  d957db13-fbb9-4d56-bb9e-3c73f4d2b72d). Preko MCP-a je otvoren od 2026-12-25, pošto je
  jedan poziv generate_video prošao istu proveru (MCP posao
  5767abec-b7db-49ff-9264-af0be25e5be1, TODO -374 zatvoren): tekst ili kadrovi u
  video, i nacrt u 720p. Njegove komande za poboljšanje nacrta i nastavak videa
  postoje samo na sajtu.
- Kling 4.5 Preview već ima odvojene komande za nacrt i završetak u istom folderu.
  Gemini Omni ima obradu i nastavak klipa na sajtu. Slaganje slojeva ostaje
  interakcija u video editoru, bez izložene MCP komande.
- Za zvuk, 3D i napredne video obrade strogi ključ Senke i dalje odbija operacije
  za koje server ne može unapred izračunati cenu. Besplatna analiza slike,
  pronalaženje glasova, predlog muzike, dorada teksta, izdvajanje kadra, sečenje
  i spajanje videa imaju ograničenu listu izuzetaka bez naplate.
