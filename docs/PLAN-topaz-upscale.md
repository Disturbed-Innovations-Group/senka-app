# Plan: Topaz kao druga opcija za upscale videa u Stvoriju

> Repo na koji se plan odnosi: `%USERPROFILE%\Documents\GitHub\stvorio-development`
> (grana `development`, HEAD `ae510283` u trenutku merenja, 2026-10-16).
> Ovaj fajl je samo plan — kod nije menjan ni u Stvoriju ni u Senki.
> Oznake `[n]` upućuju na listu izvora na kraju.

**Cilj:** u ekranu za upscale videa korisnik bira između **vCube** (BytePlus, ostaje
podrazumevan, brz i jeftin) i **Topaz Starlight** (najbolji kvalitet za AI video, skuplji).
Svaki dobavljač ima svoju cenu u kreditima i svoj povraćaj kredita kad posao ne uspe.

---

## 1. Šta imamo danas (izmereno u kodu)

| Deo | Stanje | Gde |
|---|---|---|
| Upscale slika | i dalje **Topaz** Image API (`api.topazlabs.com/image/v1/enhance`). Ne diramo ga. | `supabase/functions/apply-topaz-image-upscaler/index.ts:154`; pozivi: `src/components/image-editor/ImageEditorOverlay.tsx:2048`, `src/hooks/usePipelineOrchestrator.ts:1465,1516`, `src/pages/ImageGenerator.tsx:5628`, `src/pages/TextualScenarioDetail.tsx:4287` |
| Upscale videa na ekranu | **vCube** od 2026-08-20 (commit `3145cf9a`) | `src/components/VideoUpscalePopover.tsx` (127 l.), `src/components/VideoUpscaleInlineContent.tsx` (58 l.) → `src/components/video-upscale/useVcubeUpscale.ts`, `VcubeUpscaleControls.tsx` → edge `upscale-video-vcube` (685 l., ima `mcp.json`), `check-vcube-status` (1672 l.), `webhook-vcube` |
| vCube templejti | 18 kombinacija: fast + standard × 1080p/2K/4K × 24/30/60; Pro nema nijedan | `supabase/functions/_shared/vcube-templates.ts` (`WORKFLOW_IDS`, `templateIdFor`) |
| Topaz video na serveru | **postoji i održava se**, ekran ga više ne zove | `supabase/functions/upscale-video-topaz-direct/index.ts` (758 l., poslednji commit 2026-10-06; default `model='apo-8'` na l.158, `TOPAZ_API_KEY` l.184, create/accept/complete-upload l.502/539/592), `check-topaz-direct-status/index.ts` (502 l.), `get-topaz-usage` |
| Topaz pomoćni moduli | ograničenje 2160 px, lanac filtera, cenovni ključ | `_shared/topaz-upscale-plan.ts` (`TOPAZ_MAX_EDGE = 2160`, `planTopazUpscale`), `_shared/topaz-filter-chain.ts` (`RETIME_MODEL = "apo-8"`, grana `slp-2.5` l.68, `buildFilterChain`), `src/lib/topaz-pricing.ts` (`getTopazVideoPricingKey`, `topazModelRetimesFrames`) |
| Topaz cene u bazi | `topaz-video-{standard,hq}-{30,60}[-slowmo2x/4x]`, `per_second` | `supabase/seed.sql:178-185` |
| Klijentski omotači | `invokeUpscaleVideoTopaz`, `invokeCheckTopazStatus` ostavljeni namerno | `src/hooks/data/videoTools.ts:13-19` |
| Poller za Topaz poslove | i dalje radi za Topaz Direct segmente | `src/pages/VideoGenerator.tsx:14067-14104` |
| MCP `upscale_video` | od 2026-08-24 vodi na vCube; Topaz manifest obrisan da ime ne postoji dvaput | commit `492f4c96`, test `_shared/vcube-mcp-manifest.test.ts` |
| Stari Topaz ekran | vraća se iz gita: Apollo `apo-8`, Nyx `nyx-3`, Starlight `slp-2.5`, 30/60 fps, usporenje 2x/4x | `git show 3145cf9a^:src/components/VideoUpscalePopover.tsx` |
| Ključ | `TOPAZ_API_KEY` označen UNVERIFIED, poslednja potrošnja $0,21 (07.08.) | `docs/ROTATION-P2-PROVIDERS.md:131`, `docs/ROTATION-2026-08-10.md:314` (`PROD_TOPAZ_API_KEY`) |

**Šta je u starom kodu zastarelo:**
- `slp-2.5` je kod Topaza označen **Deprecated** [3]. Aktuelni Starlight modeli su
  Precise 2.6 (`slp-2.6`) [11], Fast 3 (`slf-3`) [11], Fast 2 (`slf-2`) [10], HQ (`slhq-1`)
  i Mini [2][4].
- Naš `TOPAZ_MAX_EDGE = 2160` nije pravi 4K (3840×2160). Starlight HQ prima ulaz od 480p
  do 4K i pravi „native 4K output“, sa `upscalingFactor` 1.0–8.0 [4]; Proteus „do 8K i
  više“ [5].

## 2. Poređenje opcija

| | vCube (sadašnji) | **Topaz Cloud API (predlog)** | Topaz desktop / CLI na serveru |
|---|---|---|---|
| Kvalitet | dobar, „enhance“ po templejtu | Starlight je difuzioni model za AI video: lica, tekstura, tekst [2][3] | isti modeli |
| Izlaz | do 4K, do 60 fps | Starlight HQ: 4K [4]; Proteus: do 8K [5]; Apollo/Chronos: fps 15–240, usporenje 1–16 [6] | isto |
| Cena (okvirno, 1 min @24 fps = 1440 frejmova) | Fast 4K/60 ≈ $0,83/min, Pro ≈ $16,53/min (commit `3145cf9a`) | Starlight Quality 4K ≈ 12 frejmova/kredit [2][4] → ~120 kredita ≈ $9,6–12; Starlight Fast 2 4K ≈ 24 fr/kr [2] → ~60 kr ≈ $4,8–6; 10 s 1080p30: Starlight Quality 12 kr, Fast 6 kr, Proteus 4 kr [7] | licenca po mašini, nije za SaaS [9] |
| Kako dobavljač naplaćuje | po izlaznoj rezoluciji i fps opsegu | krediti; ~$0,12 (Starter) / $0,10 (Developer $50/mes, 500 kr) / $0,08 (Scale $240/mes, 3000 kr) po kreditu, Enterprise po dogovoru [8] | — |
| Tok API-ja | gotov | create → accept (rezerviše kredite, daje upload URL) → upload → complete-upload → status [1] | ne radi iz Supabase edge-a |
| Integracija | gotova | ~80% gotova (edge f-je, povraćaj, poller, cene) | — |
| Rizik | nizak | srednji: modeli se menjaju (slp-2.5 već zastareo [3]), cena po frejmu | **odbačeno**: Topaz ukida CLI za nove licence, a „unlimited rendering“ je lokalni [9] |

**Preporuka:** Topaz Cloud API kao **druga opcija** pored vCube-a, ne umesto njega.
vCube ostaje podrazumevan (za brzi 4K oko 10 puta jeftiniji). Topaz je „premium kvalitet“
za AI snimke kojima trebaju lica i detalji.

## 3. Apstrakcija i fallback

- **Ekran:** jedan izbor dobavljača (`vCube` / `Topaz`) u istom panelu, ispod njega kontrole
  tog dobavljača. `VcubeUpscaleControls` ostaje, dodaje se `TopazUpscaleControls`. Tanak
  dispečer `useVideoUpscale(provider)` vraća isti oblik kao `useVcubeUpscale` (cena, `submit`,
  `busy`), pa `VideoUpscalePopover` i `VideoUpscaleInlineContent` ne znaju za razlike.
- **Server:** dve edge funkcije ostaju odvojene, svaka sa svojom naplatom, usklađivanjem i
  povraćajem (već testirano). Nema zajedničkog server sloja — pomešao bi dve logike naplate
  (vCube po opsegu, Topaz po frejmu).
- **Fallback:** nema tihog automatskog prebacivanja **posle** naplate. Kad Topaz odbije posao
  **pre** naplate (nema ključa, model zastareo, izvor se ne može uvećati), ekran kaže zašto i
  ponudi dugme „Pokušaj sa vCube“ sa vCube cenom.

## 4. Konfiguracija

| Ključ / podešavanje | Gde | Napomena |
|---|---|---|
| `TOPAZ_API_KEY` | Supabase edge secret, DEV i PROD | već postoji po imenu; proveriti samo ime, nikad vrednost |
| `TOPAZ_VIDEO_ENABLED` (novo, opciono) | edge env + frontend flag | gasi Topaz opciju bez deploya koda ako nalog ostane bez kredita |
| `model_pricing` redovi `topaz-video-<model>-<1080p\|4k>-<fps>[-chained][-slowmoNx]` | nova migracija + `supabase/seed.sql` | svaki ključ koji kod može da napravi mora postojati, inače `logUsage` odbija naplatu |
| `upscale_video_topaz` MCP manifest (novo) | `supabase/functions/upscale-video-topaz-direct/mcp.json` | zaseban alat (odluka 3); `upscale_video` ostaje na vCube-u |

## 5. Faze

**Faza 0 — provera naloga, bez trošenja (~1 h)**
- Proveriti da `TOPAZ_API_KEY` postoji kao edge secret na DEV i PROD (po imenu).
- `POST /video/` vraća procenu cene i vremena; krediti se rezervišu tek na `accept` [1].
  Izmeriti stvarnu cenu za 5 s AI videa na 1080p, 2K i 4K (3840×2160) za sva četiri modela
  i potvrditi da nalog prihvata sva četiri ID-ja (`slp-2.6`, `slhq-1`, `slf-3`, `slf-2`).
- Potvrditi koji API plan nalog ima (cena po kreditu [8]).
- **Dobijaš:** stvarne brojeve umesto procena iz dokumentacije.

**Faza 1 — osvežen Topaz na serveru (~0,5 dana)**
- `upscale-video-topaz-direct/index.ts`: dozvoljeni modeli `slp-2.6`, `slhq-1`, `slf-3` i
  `slf-2` (Starlight Fast 2 [10]) (+ `apo-8` za fps/usporenje); default `slp-2.6`.
- `_shared/topaz-upscale-plan.ts`: `TOPAZ_MAX_EDGE = 2160` → ciljna rezolucija koju bira
  korisnik (1080p / 2K / pravi 4K 3840×2160), uz ograničenje po modelu potvrđeno u Fazi 0.
- `_shared/topaz-filter-chain.ts`: grana `slp-2.5` → grana za nove Starlight modele
  (`inputFrameCount` ostaje u filteru [3][4]).
- Cenovni ključ dobija rezoluciju (Topaz naplaćuje 1080p i 4K različito [2]); nova migracija
  za `model_pricing`, ažuriran `_shared/topaz-video-pricing-key.test.ts`.
- **Dobijaš:** Topaz radi sa aktuelnim modelima i pravim 4K.

**Faza 2 — izbor dobavljača na ekranu (~0,5–1 dan)**
- Novi `src/components/video-upscale/TopazUpscaleControls.tsx` i `useTopazUpscale.ts` (iz
  starog ekrana, novi modeli). FPS i usporenje samo kad stvarno stižu do posla
  (`topazModelRetimesFrames`).
- Novi `src/components/video-upscale/useVideoUpscale.ts` (dispečer) i prekidač dobavljača u
  `VideoUpscalePopover.tsx` i `VideoUpscaleInlineContent.tsx`.
- `src/lib/topaz-pricing.ts`: novi tipovi modela i ključ sa rezolucijom; ekran prikazuje
  najgoru cenu (`chained: true`).
- Proveriti poller u `VideoGenerator.tsx:14067` za nove Topaz poslove i oznaku dobavljača na
  kartici (veza sa commitom `6c512dfd`).
- **Dobijaš:** u panelu biraš vCube ili Topaz i vidiš cenu pre klika.

**Faza 3 — MCP alat (~2 h)**
- Zaseban alat `upscale_video_topaz` (odluka 3): novi `mcp.json` za
  `upscale-video-topaz-direct` sa četiri Starlight modela i izborom rezolucije;
  `upscale_video` ostaje na vCube-u. Test koji poredi default vrednosti manifesta i funkcije
  (kao `vcube-mcp-manifest.test.ts`) i da se ime alata ne pojavljuje dvaput.
- **Dobijaš:** Copilot i agenti mogu da traže Topaz upscale.

**Faza 4 — dokaz i objava (~0,5 dana)**
- Proof (typecheck + testovi), silent-failure-hunter (dira naplatu i povraćaj), merge u
  `development`, preview.
- Jedan pravi posao od 5 s na DEV-u: izmerena rezolucija i fps izlaza = naplaćeno.
- PROD (migracija cena + edge deploy + frontend) tek na „ship it“.

**Ukupan obim:** ~1,5–2,5 radna dana; najviše na ekranu i cenama, server je već tu.

## 6. Izvori

Perplexity (`perplexity_reason`, high context, i `perplexity_ask`) uz direktno preuzete
stranice Topaz dokumentacije (označene sa *preuzeto*).

1. Video API tok (create/accept/upload/complete-upload/status, `X-API-Key`):
   https://developer.topazlabs.com/video-api/introduction ·
   https://developer.topazlabs.com/getting-started/video-quickstart (Perplexity)
2. Starlight porodica, frejmovi po kreditu (Precise 2.6 ~26/~12, Fast 2 ~52/~24), zastareli
   modeli, „Fast = 50% od Quality“: https://developer.topazlabs.com/video-models/starlight (*preuzeto*)
3. Starlight Precise 2.5 „(Deprecated)“, model `slp-2.5`, parametri:
   https://developer.topazlabs.com/video-models/starlight/starlight-precise-2.5-deprecated (*preuzeto*)
4. Starlight HQ, `slhq-1`, ulaz 480p–4K, native 4K izlaz, `upscalingFactor` 1–8:
   https://developer.topazlabs.com/video-models/starlight/starlight-hq (*preuzeto*)
5. Proteus `prob-4`, „up to 8K and beyond“:
   https://developer.topazlabs.com/video-models/proteus/proteus (Perplexity)
6. Interpolacija Apollo `apo-8` / Chronos `chr-2`, `fps` 15–240, `slowmo` 1–16:
   https://developer.topazlabs.com/video-models/frame-interpolation ·
   https://developer.topazlabs.com/video-models/frame-interpolation/apollo (Perplexity)
7. Cene po porodici (10 s 1080p30: Proteus 4, Starlight Fast 6 / Quality 12 kredita):
   https://developer.topazlabs.com/getting-started/model-pricing (*preuzeto*)
8. API planovi i cena kredita (Starter $0,12 „Coming Soon“, Developer $50/500 kr, Scale
   $240/3000 kr, Enterprise): https://www.topazlabs.com/api (Perplexity) — **potvrditi na
   našem nalogu u Fazi 0**
9. CLI se ukida (zadržavaju ga postojeće perpetual licence; API i enterprise nisu pogođeni),
   „unlimited rendering“ je lokalni:
   https://community.topazlabs.com/t/topaz-video-1-2-0/100383 ·
   https://www.topazlabs.com/video-pro (Perplexity) — SaaS upotreba desktop licence nije
   potvrđena ni u jednom izvoru, zato je ta opcija odbačena
10. Starlight Fast 2, „Model name: `slf-2`“:
    https://developer.topazlabs.com/video-models/starlight/starlight-fast-2 (*preuzeto*)
11. Starlight Fast 3 („Model name: `slf-3`“) i Precise 2.6 („Model name: `slp-2.6`“):
    https://developer.topazlabs.com/video-models/starlight/starlight-fast-3 ·
    https://developer.topazlabs.com/video-models/starlight/starlight-precise-2.6 (*preuzeto*)

## 7. Odluke vlasnika (2026-10-16)

1. **Modeli:** nudimo sva četiri aktuelna cloud Starlight modela — Precise 2.6 (`slp-2.6`),
   HQ (`slhq-1`), Fast 3 (`slf-3`) i Fast 2 (`slf-2`) [2][4][10][11]. Mini (`slm-1`) i Sharp nisu u ponudi:
   Topaz ih opisuje kao varijante za lokalno renderovanje, a Sharp je Deprecated [2].
   Svi ID-jevi su preuzeti iz Topaz dokumentacije (polje „Model name“) [4][10][11]; Faza 0 samo
   potvrđuje da ih naš nalog prihvata.
2. **Rezolucija:** pravi 4K (3840×2160) je u ponudi, uz manje rezolucije (1080p, 2K).
   Ograničenje od 2160 po dužoj strani se ukida za Starlight modele.
3. **MCP:** zaseban alat za Topaz (`upscale_video_topaz`), analogan postojećem
   `upscale_video` koji ostaje na vCube-u.
4. **Podrazumevani dobavljač:** vCube.
5. **Nalog:** klasičan (standardni) Topaz API nalog na kredite, ne Enterprise. Tačna cena po
   kreditu na našem nalogu se čita u Fazi 0 [8].
