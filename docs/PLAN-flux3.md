# FLUX 3 Video i FLUX Video Upscale u Stvoriju — plan

Cilj: FLUX Video Upscale kao treći izbor u upscaleru videa (vCube ostaje podrazumevan), i FLUX 3 Video kao novi video model sa sva četiri režima i 2K cenom. Sve ide kroz postojeću naplatu, povraćaj kredita, Wasabi i MCP, sa istom maržom (`global_margin`). Ovo je samo plan; kod se piše u Stvorio repou.

Odluke vlasnika (2026-10-18): 1) dodaje se kolona 1440p u `model_pricing`; 2) sva četiri režima odmah; 3) FLUX upscale podrazumevano kreativan (`creativity: 1`); 4) ista marža; 5) bez opt-out-a od treniranja.

Gde: Stvorio repo `%USERPROFILE%\Documents\GitHub\stvorio-development` (integraciona grana `development`, DEV Supabase `eokcptwookfkyklxduzt`). Radna fascikla je spremna: `stvorio-development-wt\flux3-video`, grana `feat/flux3-video` na `c6f55435`. Senka repo se ne menja: nema spisak modela, Stvorio vidi kroz `config/mcp.json` (red 3 `stvorio` → PROD MCP, red 12–13 `stvorio-dev` `disabled`).

## A. Izvori (zvanični BFL, pročitano 2026-10-17/18)

Oznaka: **[P]** potvrđeno u zvaničnom izvoru · **[N]** nije potvrđeno, meri se u Fazi 0.

| # | Izvor | Datum | Citat | Šta dokazuje |
|---|---|---|---|---|
| S1 | https://docs.bfl.ml/release-notes.md | 2026-08-04 | "FLUX 3 is our first video model ... Available now as a preview." / "`POST /v1/flux-3-video`" | [P] video endpoint postoji, status *preview* |
| S2 | https://docs.bfl.ml/api-reference/utility/generate-a-video-with-flux-3.md (OpenAPI) | čitano 2026-10-18 | "The mode is explicit: t2v ..., i2v ..., v2v ..., or draft_enhance" | [P] četiri režima; trajanje "any whole second from 5 to 20" (v2v "5 to 15"); `resolution` hd/fhd/qhd/uhd; keyframes "one to ten total"; odgovor `{id, polling_url, cost}`; zaglavlje `x-key` |
| S3 | https://docs.bfl.ml/release-notes.md | 2026-08-20 | "FLUX Video Upscale brings FLUX 3 powered super-resolution to video" / "`POST /v1/flux-tools/video-upscale-v1`" | [P] upscaler postoji i radi **samo video** |
| S4 | https://docs.bfl.ml/api-reference/models/upscale-a-video-with-flux-3.md (OpenAPI) | čitano 2026-10-18 | "base64-encoded mp4 (max 50MB) or an http(s) URL" / "At most 2560x1440 (3.7 megapixels) per frame" / "capped at a 13.75 MP frame" | [P] ulaz i granice; `creativity` 0/1 "default: 1"; `upscale_factor` 1.5–3, default 2 |
| S5 | https://docs.bfl.ml/flux_tools/flux_video_upscale.md (red 513–529, 578) | čitano 2026-10-18 | "Signed delivery URLs expire about **1 hour**" / "`Error`, `Request Moderated`, and `Content Moderated` are terminal" / "The output keeps the source clip's audio track." | [P] polling Pending→Ready, `result.sample`, rok linka 1 h (za upscale), zvuk ostaje |
| S6 | https://docs.bfl.ml/release-notes.md | 2026-08-20 | "\$0.07 (precise) / \$0.10 (creative) per megapixel-second" / "rejected clips are not charged" | [P] cena upscalea |
| S7 | https://docs.bfl.ml/quick_start/pricing.md (red 162, 168) | čitano 2026-10-18 | "one megapixel (1,048,576 pixels ...) of output resolution for one second" / "Sources longer than 20 seconds are rejected before processing ... no charge applies" | [P] jedinica naplate upscalea |
| S8 | podaci cenovnika koje stranica S7 sama učitava (Sanity, `2gpum2i6.api.sanity.io`, `perspective=published`) | čitano 2026-10-18 | `/v1/flux-3` standard: `t2v720:15, t2v1080:24, t2v1440:28, t2v2160:41, v2v720:21, v2v1080:27, v2v1440:31, v2v2160:45`; draft `t2v720:6`; upscale `mpSecondPrice` 7 i 10 (kredita, 1 kredit = \$0.01) | trenutna objavljena cena videa |
| S9 | https://docs.bfl.ml/release-notes.md | 2026-09-10 | "Text to Video (`t2v`) \| \$0.40/s \| \$0.80/s" (qhd \| uhd); v2v "\$0.65/s \| \$0.95/s" | starija najava cene 2K/4K |
| S10 | https://bfl.ai/legal/terms-of-service §1.2(a), §1.2(e) | čitano 2026-10-18 | "We claim no ownership rights in and to Your Content" / license "to provide, develop, train and improve" / "you may opt out ... by contacting us at legal@blackforestlabs.ai" | [P] izlaz je naš za naše svrhe; BFL sme da trenira; opt-out postoji (vlasnik ga ne koristi) |
| S11 | https://docs.bfl.ml/flux_3/flux3_video.md (red 1626) | čitano 2026-10-18 | "FLUX 3 is a **preview** model" | [P] preview status |

**Kontradikcija cene (S8 naspram S9).** S9 je najava od 2026-09-10: qhd \$0.40/s, uhd \$0.80/s. S8 je ono što zvanična stranica cena danas objavljuje (2026-10-18): qhd \$0.28/s, uhd \$0.41/s, a i hd/fhd su niži (\$0.15/\$0.24) od onoga što su sekundarni izvori navodili (\$0.17/\$0.29). S8 je noviji i živ, pa je on osnova plana. **[N]** dok Faza 0 ne pročita `cost` iz BFL odgovora za jedan qhd klip.

**Druga razlika:** granica izlaza upscalea je 13.75 MP u S4 (OpenAPI) i "about 14.4 megapixels" u S3 (najava). Plan koristi strožu, 13.75 MP.

**Perplexity / research alat:** prvi poziv vratio je odgovor označen "ungrounded — not confirmed as searched" bez izvora; dva su istekla; grounded web_search je potvrdio iste nazive, režime i endpoint-e, ali preko posredničkih linkova. Zato je svaka tvrdnja ponovo proverena direktno na S1–S11; Perplexity je samo sekundarni izvor.

## B. Uzori u Stvorio repou (development `c6f55435`)

- BFL već postoji: `supabase/functions/_shared/flux3.ts` (97 redova) — `bflPollUrl` (red 66, odbija host koji nije `*.bfl.ai`), `classifyBflPoll` (red 91), `FLUX3_SAFETY_TOLERANCE = 4` (red 21). Koristi ga `generate-image-flux/index.ts:19,119,374-376` (`BFL_API_KEY`, regionalni `polling_url`).
- Upscaler uzor: Topaz Starlight, commit `12605e19` (31 fajl) + `df392780` (odbija neplaćeni ulaz pre reda i naplate). `src/components/video-upscale/upscale-provider.ts:9` `UpscaleEngine = 'vcube' | 'topaz'`, `:20` `DEFAULT_UPSCALE_ENGINE = 'vcube'`; povraćaj u `check-topaz-direct-status` (`_shared/video-refund-map.ts:73`); `video-watch-window.ts:78` `'topaz-direct'` 30 min; `mcp-registry.generated.ts:700-701`; obrazac `refundOnFailure` u `upscale-video-vcube/index.ts:60-117`.
- Video uzor: Gemini Omni, commit `faffc875` (30 fajlova); `video-refund-map.ts:126-135`, `video-provider-status.ts:24`, `mcp-tools-media.ts:122,139`.
- Skica → puna verzija: `_shared/seedance-draft.ts`, `supportsDraft` u `src/types/video-providers.ts:111-115`.
- Cene po rezoluciji: `_shared/pricing-service.ts:61-64,253-264`, `src/hooks/usePricing.ts:98,190-196`, `src/components/profile/PricingTab.tsx:20-44` (danas nema 1440p).

## Faza 0 — merenje pre koda (DEV, oko \$8 BFL troška)

1. Da li naš BFL nalog vidi FLUX 3 video (preview) — ključ je u `docs/ROTATION-P2-PROVIDERS.md` "UNVERIFIED". **[N]**
2. Jedan qhd 5 s: pročitati `cost` (razrešava S8/S9). **[N]**
3. Jedan upscale 5 s, kreativno 2×: `cost` naspram formule MP × s × 0.10. **[N]**
4. `draft_enhance`: cena, veličina `draft_cache`, rok linka. **[N]**
5. Rok `result.sample` za video (za upscale je 1 h potvrđen, S5). **[N]**
6. Najviša odobrena `safety_tolerance` (422 ako nije, S2). **[N]**
7. Da li `logUsage` prima razlomljene jedinice. **[N]**

Ako merenje protivreči planu, cene i množioci se ispravljaju pre koda.

## Faza 1 — FLUX Video Upscale kao treći izbor

**Registracija izbora** — `src/components/video-upscale/upscale-provider.ts`:
- `UpscaleEngine = 'vcube' | 'topaz' | 'flux'`; `UpscaleJobProvider` dobija `'bfl-flux-upscale'`.
- `UPSCALE_ENGINE_OPTIONS` dobija `{ id: 'flux', label: 'FLUX Upscale', description: 'AI detail for generated clips — up to 20 s' }`; `UPSCALE_JOB_PROVIDER.flux = 'bfl-flux-upscale'`; `UPSCALE_PLACEHOLDER_PREFIX['bfl-flux-upscale'] = 'flux'`.
- `DEFAULT_UPSCALE_ENGINE` ostaje `'vcube'`.

**Kontrole** — novi `FluxUpscaleControls.tsx` (Kreativno podrazumevano / Precizno, faktor 1.5–3 korak 0.5, prompt samo u kreativnom, cena unapred) i `useFluxUpscale.ts` po uzoru na `useTopazUpscale.ts`; izmene u `useVideoUpscale.ts`, `VideoUpscalePanel.tsx`, `PillRow.tsx`, `VideoUpscalePopover.tsx`, `VideoUpscaleInlineContent.tsx`.

**Validacija ulaza** — novi `_shared/flux-upscale-plan.ts` (+ kopija `src/lib/flux-upscale-plan.ts`), poziva se u browseru i ponovo na serveru, **pre reda i pre naplate** (lekcija `df392780`):
- trajanje ≤ 20 s, veličina ≤ 50 MB, kadar ≤ 2560×1440 = 3.7 MP (S4); inače odbijanje sa jasnom porukom;
- `creativity` ∈ {0, 1}, podrazumevano 1; `upscale_factor` 1.5–3;
- izlaz = izvor × faktor uz isti odnos stranica, umanjen tako da kadar ≤ 13.75 MP (S4); taj izlaz određuje cenu.

**Naplata** — novi `_shared/flux-upscale-pricing-key.ts` + kopija `src/lib/flux-upscale-pricing.ts`:
- ključevi `flux-upscale-creative` (\$0.10) i `flux-upscale-precise` (\$0.07) po megapiksel-sekundi (S6, S7), migracija `<ts>_flux_video_upscale_pricing.sql` + `supabase/seed.sql`;
- količina = (izlazna širina × visina / 1,048,576) × trajanje, zaokruženo naviše; ako `logUsage` ne prima razlomke, jedinica je 0.1 MP-s;
- marža: `global_margin`, kao ostali modeli.

**Slanje** — novi `supabase/functions/upscale-video-flux/index.ts` (+ `mcp.json`):
- proverava vlasništvo nad izvornim klipom i očitava trajanje i dimenzije; validacija; naplata (ključ `flux-upscale-<user>-<rowId>`); red u `generated_videos` (`provider: 'bfl-flux-upscale'`, `status: 'submitted'`);
- `POST https://api.bfl.ai/v1/flux-tools/video-upscale-v1`, zaglavlje `x-key: BFL_API_KEY`, telo `{ input_video: <javni Wasabi link>, creativity, upscale_factor, prompt, safety_tolerance }`;
- čuva `id` i `polling_url` (kroz `bflPollUrl`);
- svaki neuspeh pri slanju vraća kredit po `refundOnFailure` iz vCube-a (samo promena statusa kad oduzimanje nije dokazano).

**Praćenje i čuvanje** — novi `supabase/functions/check-flux-upscale-status/index.ts`:
- `GET polling_url` sa `x-key`; `classifyBflPoll` razvrstava Pending / Ready / neuspeh;
- `Ready`: `result.sample` se **odmah** preuzima (rok 1 h, S5) i šalje u Wasabi (`uploadToWasabi`), red dobija url i sličicu; zvuk ostaje (S5);
- `Error`, `Request Moderated`, `Content Moderated` ili istek od 30 min: povraćaj kredita, razlog (`Moderation Reasons`) u redu; ključ povraćaja ne može da se upotrebi dvaput;
- BFL `cost` se poredi sa našom naplatom; veća razlika se glasno loguje.

**Ostalo:** `_shared/video-refund-map.ts` (`"bfl-flux-upscale|flux-upscale*": "refund"`), `src/lib/video-watch-window.ts` (`'bfl-flux-upscale'`: 30 min), `src/hooks/data/videoTools.ts` (status funkcija), `GeneratingVideoCardItem.tsx` (oznaka), `CanvasVideoToolbar.tsx`, `VideoGenerator.tsx`.

**Testovi:**
- `flux-upscale-plan.test.ts`: 21 s, 51 MB i 2880×1620 odbijeni; 1280×720 × 3 ostaje ispod 13.75 MP; podrazumevano `creativity: 1`.
- `flux-upscale-pricing-key.test.ts`: server i browser daju isti iznos; svaki ključ postoji u migraciji i u `seed.sql` (kao `topaz-video-pricing-key.test.ts`).
- test status funkcije: Ready → Wasabi upload pa url; svaki terminalni neuspeh → tačno jedan povraćaj.
- `upscale-provider` test: podrazumevani izbor i dalje `vcube`; `flux` mapira na `bfl-flux-upscale`.
- `mcp-dispatch.test.ts`: alat `upscale_video_flux` postoji.

Dobijaš: treći izbor u upscaleru, kreativan po defaultu, bez naplate odbijenog snimka, zvuk ostaje.

## Faza 2 — kolona 1440p u cenovniku

- Migracija `<ts>_model_pricing_1440p.sql`: `quality_1440p_multiplier numeric NULL`; postojeći redovi netaknuti.
- `pricing-service.ts` i `usePricing.ts`: `PricedRung` dobija `'1440p'`; prazna kolona se naplaćuje kao 4k (nijedan postojeći model ne pojeftini); `PricingTab.tsx` nova kolona; `seed.sql`.
- Testovi: red bez 1440p plaća 4k; red sa 1440p plaća svoju vrednost; server = browser.

## Faza 3 — FLUX 3 Video, sva četiri režima

Cene po S8 (osnova hd, množioci zaokruženi naviše; **[N]** dok Faza 0 ne potvrdi):

| ključ | hd | 1080p | 1440p | 4k |
|---|---|---|---|---|
| `flux-3-video` (t2v, i2v) | \$0.15 | 1.60 | 1.87 | 2.74 |
| `flux-3-video-continue` (v2v) | \$0.21 | 1.29 | 1.48 | 2.15 |
| `flux-3-video-draft` | \$0.06 | — | — | — |

`min_billable_units 5`, `audio_multiplier 1.0`. `draft_enhance` se naplaćuje po ključu originalnog režima i izabranoj rezoluciji (podrazumevano 1080p).

- `_shared/flux3-video.ts` + test: telo po režimu (`t2v`; `i2v` 1–10 kadrova, 3+ traže trajanje; `v2v` `start_video` 5–15 s; `draft_enhance` `draft_cache`); 720p→hd, 1080p→fhd, 1440p→qhd, 4k→uhd; trajanje uvek zadato (bez `auto`, ne može da se naplati unapred); neispravno se odbija pre reda i naplate.
- `generate-video-flux3/index.ts`: naplata, red `provider: 'bfl-flux3'`, `POST /v1/flux-3-video`, čuva `polling_url`; neuspeh pri slanju vraća kredit.
- `check-video-status-flux3/index.ts`: `classifyBflPoll`; Ready → `result.sample` odmah u Wasabi, za skicu se čuva i `draft_cache`; neuspeh, moderacija, istek → povraćaj.
- `video-refund-map.ts`, `video-charge-lookup.test.ts`, `video-inventory.generated.ts` (`scripts/build-video-inventory.mts`), `video-refund-reaper`.
- Frontend: `src/types/video-providers.ts` (`flux-3-video`, `supportsDraft`), `src/lib/flux3-video.ts` + test, `usePricing.ts`, `video-provider-status.ts`, `video-quality-ladder.ts` (2K samo FLUX), `video-watch-window.ts`, `VideoModelDialog.tsx` ("Black Forest Labs"), `VideoModelPopover.tsx`, `tool-color-system.ts`, `overviewCategories.ts`, `VideoGenerator.tsx`, `CanvasVideoCardItem.tsx`, `VideoCanvasContextMenu.tsx`, `MobileVideoStudio.tsx`.

## Faza 4 — MCP

`_shared/mcp-tools-media.ts` (`flux-3` → `{ submitFn: 'generate-video-flux3', statusFn: 'check-video-status-flux3', enabled: false }`), `mcp-jobs.ts`, `mcp-tools.ts`, `mcp-registry.generated.ts` (`upscale_video_flux`), `mcp-dispatch.test.ts`. `enabled: true` tek posle jednog živog MCP poziva pročitanog nazad.

## Faza 5 — dokaz, DEV, development

1. Typecheck, testovi, build, `silent-failure-hunter` nad svim edge izmenama.
2. DEV migracije provere po objektima (kolona i redovi postoje); DEV deploy novih funkcija, verzija pre/posle.
3. Živo na DEV-u: upscale kreativno 2× 5 s, upscale 25 s (mora bez naplate), t2v 720p 5 s, i2v 2 kadra 1080p, v2v 5 s, skica → puna, qhd 5 s; za svaki saldo pomeren tačno za naš iznos, fajl u Wasabi-ju, naš iznos naspram BFL `cost`.
4. Commit nabrojanih fajlova, merge u `development` kroz `mq.ps1`, osvežen preview. Produkcija tek na `ship it`.

Kasnije: FLUX Video Edit [fast] (\$0.03/s), automatsko smanjivanje izvora većeg od 2560×1440.
