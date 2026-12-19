# Stvorio model knowledge

How Senka's Stvorio room knows every image, video, 3D, audio and storyboard model: what it is good and bad at, how it is prompted, and what keeps that knowledge in step with the models Stvorio actually offers. Owner's decisions, 2026-11-13:

1. **One family skill per model family, with a version card per exact model id.**
2. **Image and video first, then 3D, audio and storyboard.** Both rollout rounds are now covered.
3. **Strict gate.** A model is not visible until it has a profile and a test.

## The four layers

| Layer | Where | What it holds |
|---|---|---|
| Live contract | sent by Stvorio with every Copilot turn (`knowledge`, `vocabulary`, the page state with `availableModels`) | which models exist now, their limits, the allowed actions. Always wins. |
| Core | `kit/room/stvorio-core` | rules shared by all generators, the MCP tool and model catalog, and where to verify the current contracts |
| Generator skill | `kit/room/stvorio-image`, `stvorio-video` (and `-audio`, `-3d`, `-storyboard`) | compares the families, picks a model, rules true for all of them |
| Family skill | `kit/room/stvorio-<generator>-<family>` | how ONE family reads a prompt, and a version card per exact id |

A Copilot turn loads core, the open generator's skill and the family skills the workflow needs (`src/copilot-room.ts` `roomSkillsFor`, pinned in `src/context-engine.ts`). Image and video load only the active model's family. Audio loads its one offered family; 3D and storyboard load every offered family because one turn may plan several pipeline providers or one scene prompt may be rendered by several models.

## Families and their version cards

Image (6 family skills, 23 cards; 19 offered):

| Family skill | Version cards |
|---|---|
| `stvorio-image-nano-banana` | `google/gemini-nano-banana-3`, `google/gemini-nano-banana-2.1`, `google/gemini-3.1-flash-image-preview`, `google/gemini-3-pro-image-preview`, `google/gemini-3.1-flash-lite-image`, `google/gemini-2.5-flash-image` (retired) |
| `stvorio-image-gpt-image` | `gpt-image-2.6-flare`, `gpt-image-2.6-sunburst`, `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`, `gpt-image-2`, `gpt-image-2-high` |
| `stvorio-image-flux` | `flux-3`, `flux-2-pro`, `flux-1.1-standard` |
| `stvorio-image-seedream` | `seedream-5.5`, `seedream-5.0-pro`, `seedream-5.0-lite`, `seedream-5.0-flash`, `seedream-4.5` (retired), `seedream-4-0-250828` (retired) |
| `stvorio-image-muse` | `muse-image-2` |
| `stvorio-image-reve` | `reve-2.0` (retired: the whole family left the page on 2026-10-29) |

Video (13 family skills, 31 cards; 28 offered, 3 of them avatar models chosen in their own panel):

| Family skill | Version cards |
|---|---|
| `stvorio-video-seedance` | `seedance-2.5`, `seedance-2.6`, `seedance-2.0-pro`, `seedance-2.0-fast`, `seedance-2.0-mini` |
| `stvorio-video-kling` | `kling-4.0`, `kling-3.0-omni`, `kling-3.0-pro`, `kling-2.6-pro`, `kling-2.5-pro` |
| `stvorio-video-veo` | `veo-3.1-generate`, `veo-3.1-fast` |
| `stvorio-video-gemini-omni` | `gemini-omni-1.1-flash` |
| `stvorio-video-flux` | `flux-3-video` |
| `stvorio-video-luma` | `luma-ray` |
| `stvorio-video-runway` | `runway-gen4-turbo`, `runway-act-two` |
| `stvorio-video-ltx` | `ltx-2-5-pro`, `ltx-2-5-fast`, `ltx-2-pro` (retired), `ltx-2-fast` (retired) |
| `stvorio-video-happyhorse` | `happyhorse-1.1`, `happyhorse-1.0-pro`, `happyhorse-1.0-std` (hidden) |
| `stvorio-video-magi` | `magi-2` (platform admins only, 2026-12-08) |
| `stvorio-video-muse` | `muse-video-2` |
| `stvorio-video-omnihuman` | `omnihuman-1.5` |
| `stvorio-video-heygen` | `heygen-avatar-iv-photo`, `heygen-avatar-iii-photo` |

The image and video families are Stvorio's own (`family` in their capability lists).

3D (5 family skills, 5 provider cards):

| Family skill | Version cards |
|---|---|
| `stvorio-3d-nano-banana` | `nano-banana` |
| `stvorio-3d-rodin` | `rodin` |
| `stvorio-3d-tripo` | `tripo` |
| `stvorio-3d-meshy` | `meshy` |
| `stvorio-3d-hunyuan` | `hunyuan` |

The 3D ids are the exact provider-family ids the phased pipeline exposes. Imported geometry, automatic UV pass-through and FBX export are operations, not generative models, so they do not get model cards.

Audio (1 family skill, 1 card): `stvorio-audio-seed-audio` → `seed-audio-1.0`.

Storyboard (1 cross-renderer family skill, 8 cards): `stvorio-storyboard-renderers` → `storyboard/nano`, `storyboard/nano-2.1`, `storyboard/gpt`, `storyboard/gpt-2.5-flare`, `storyboard/seedream-5.0-pro`, `storyboard/seedream-5.0-lite`, `storyboard/seedream-5.0-flash`, `storyboard/seedream-5.5`. These are the Copilot contract's generator-scoped ids for the Director provider aliases; the scope prevents a Seedream card for the storyboard wrapper from overwriting the image generator's card for the same upstream model.

Cross-cutting skills (no model cards, shipped in the kit by default): `stvorio-seedance-reskin` (turn a grey blocking render into a video prompt that locks motion), `stvorio-hypergram-animation` (the Hypergram house look: pure black, one large hero, no hard cuts, 15% safe zone) and `stvorio-hypergram-safe-framing` (the safe-zone rule: no main object touches the frame edge).

## What a card is

A card lives in the family skill's body, under `## Version cards`, as a
`### \`<model id>\`` heading. In the body and not in a file beside it, because the team
hub publishes skill bodies only, and a card has to travel with its family.

```
### `seedance-2.5`
- Name: SeeDance 2.5
- Status: active            (active | hidden | retired)
- Differs: only what is different from the family rules above it
- Pick it for: ...
- Check: asked for "...", a correct answer ...
- Checked: 2026-11-13 (vendor, page)
```

The family holds what is common; a card holds only the difference. Do not repeat the
family's prompt rules in a card.

- **Profile** = the card: an id, a status, what differs.
- **Test** = the card's `Check` line (the ask, and what a correct answer does), plus the
  tests that run over every card: `src/kit-room.test.ts` (every card whole, every
  offered model covered) and `src/copilot-room.test.ts` (the family skill is pinned for
  its model, the gate opens only with both).

The `Check` lines are written to be run as an evaluation of the Copilot later; running
them costs model tokens, so the proof only checks that each one exists and is whole.

## The strict gate

`src/copilot-room.ts` `roomModelGate`: of the ids the page offers, the room may pick
only those whose card is `active` AND carries its `Check`.

- **In a Copilot turn** (`src/copilot-bridge.ts`): a closed id is removed from the
  `availableModels` the Copilot sees, named once in the brief, and logged. If the closed
  model is the active one, the Copilot is told to work only from the brief's limits and
  to say that the profile is missing. Room skills that cannot be read fail the turn;
  they never open the gate (`src/daemon.ts` `roomSkillDocs(true)`).
- **In Senka's proof** (`src/kit-room.test.ts`): the kit must hold an open card for
  every model the Stvorio pickers offer. The list of offered ids in that test is a
  dated copy of Stvorio's own lists.
- **In Stvorio's proof** (`src/lib/copilot-model-profiles.test.ts` there): a model cannot be added to any picker or Copilot model list without being in that repository's list of profiled ids. The 3D, audio and storyboard pages now send `availableModels` just like image and video.
- **Rolled out per generator**: a generator with no family skill (`stvorio-<topic>-*`) remains ungated by design, but all five current Stvorio generators now have family skills and are gated.

What the gate does NOT do: it does not hide a model from the person in Stvorio's own
picker at run time. The picker is guarded at proof time (the Stvorio test); the Copilot
is guarded at run time.

### What the gate would have closed

Measured on 2026-11-13 against the lists on Stvorio's `development` branch, before the
last seven cards were written: of 16 offered image models and 23 offered video models,
the gate closed **7** — `gpt-image-2.6-flare`, `gpt-image-2.6-sunburst`, `kling-4.0`,
`ltx-2-5-pro`, `ltx-2-5-fast`, `happyhorse-1.1`, `heygen-avatar-iii-photo`. All seven
now have a card and a check; the same measurement closes **0**.

## Adding, changing and retiring a model

A model change is ONE job across Stvorio and this repository, and it is not done until
both moved.

**Adding.** Profile first, then expose.
1. Research the model from the vendor's own documentation (prompt guide, API reference,
   release notes). A search summary is a lead, not a source.
2. Add its version card to the family skill; a new family gets a new
   `kit/room/stvorio-<generator>-<family>/SKILL.md`. Add the family to the generator
   skill's family list and, for video, the model's row to the matrix.
3. Add the id to `OFFERED` in `src/kit-room.test.ts` and record the sources below.
4. Only then add it to Stvorio's picker list and to `PROFILED_MODEL_IDS` in Stvorio's
   `src/lib/copilot-model-profiles.test.ts`. Until the card is in the Senka that
   answers, the gate keeps the model away from the Copilot.

**Changing** (an id, a limit, an input, a behaviour): edit the same card and its
`Checked` date; fix the family rules if the family changed. Limits are never copied
from memory: they are what the page sends.

**Retiring.** Hide it in Stvorio first. Then set the card's `Status: retired` (keep the
card: old canvas results still name the id), name its successor in `Differs`, move the
id to `NOT_OFFERED` in the test, and take it out of the generator skill's lists. A card
is deleted only when no stored asset or session names the id any more.

**Renaming.** One canonical id; the old id keeps a `retired` card pointing at the new.

**Recording.** Every add, change, retirement or rename is also written to the owner's
Obsidian vault (Senka project) through the `journal` tool: which model, what moved, how it
was proven. The job is not done until that entry exists.

**Reading Stvorio's lists.** Always from its integration branch
(`git show development:src/types/video-providers.ts`, `src/lib/image-model-meta.tsx`,
`src/lib/avatar-pricing.ts`), never from the working tree of its main checkout: that
tree lagged the branch on 2026-11-13 and a first inventory made from it missed seven
offered models and one retired family.

The team's own corrections keep flowing as before: `remember` in a Copilot turn, the
daily digest, the owner's approval, publish to the hub. A model never edits a system
skill by itself.

## Where a statement comes from

Each family skill ends its rules with "Where this comes from":

| In the skill | Meaning |
|---|---|
| **vendor** | the vendor's own documentation, read on the date given |
| **page** | what Stvorio's page accepts (its capability lists); the live brief wins |
| **house** | the team's practice, carried from the earlier generator skills; not vendor-confirmed |

Nothing in the skills is marked as measured by a controlled render yet.

## Sources, checked 2026-11-13

| Family | Vendor documentation used |
|---|---|
| Nano Banana | https://ai.google.dev/gemini-api/docs/image-generation · https://ai.google.dev/gemini-api/docs/changelog · https://aistudio.google.com/docs/models/gemini-nano-banana-3 (3, read 2026-12-08) |
| GPT Image | https://developers.openai.com/api/docs/guides/image-generation · https://developers.openai.com/cookbook/examples/multimodal/image-gen-models-prompting-guide · https://developers.openai.com/api/docs/models/gpt-image-2.6-sunburst · https://developers.openai.com/api/docs/models/gpt-image-2.6-flare |
| Flux (image) | https://docs.bfl.ai/guides/prompting_guide_flux2 · https://docs.bfl.ai/guides/prompting_unified_basics · https://docs.bfl.ai/guides/prompting_editing_multi_reference |
| Seedream | https://ai.byteplus.com/ark/region:ap-southeast-1/docs/seedream-5-5 (5.5, read 2026-11-15) · https://docs.byteplus.com/en/docs/modelark/seedream-5-0-pro-editing-guide · https://ai.byteplus.com/ark/region:ap-southeast-1/docs/seedream-5-0-pro · https://ai.byteplus.com/ark/region:ap-southeast-1/docs/image-generation-tutorial |
| SeeDance | https://ark.volcengine.com/region:cn-beijing/docs/seedance-2-0-prompt-guide · https://docs.byteplus.com/en/docs/modelark/seedance-2-0-prompt-guide · https://docs.volcengine.com/docs/lake-ai-service/video-generation-enhanced-edition-basic-edition?lang=en · 2.6, read 2026-12-19: https://ai.byteplus.com/ark/region:ap-southeast-1/docs/seedance-2-5-and-2-6 · https://ai.byteplus.com/ark/region:ap-southeast-1/docs/create-video-generation-task-api |
| Kling (up to 3.0) | https://app.klingai.com/global/dev/document-api/apiReference/model/textToVideo · https://app.klingai.com/global/dev/document-api/apiReference/model/imageToVideo · https://klingai.com/blog/kling-ai-prompt-guide · https://klingai.com/blog/how-to-make-realistic-ai-videos |
| Veo | https://ai.google.dev/gemini-api/docs/veo · https://ai.google.dev/gemini-api/docs/video |
| Gemini Omni | https://ai.google.dev/gemini-api/docs/omni · https://ai.google.dev/gemini-api/docs/changelog |
| FLUX video | BFL documentation (docs.bfl.ai) for lengths, audio, keyframes, draft and continue; no prompt guide for the video model was found |
| Luma | https://lumalabs.ai/learning-hub/ray3-faqs · https://lumalabs.ai/learning-hub/dream-machine-guide-ray2 |
| LTX | https://docs.ltx.io/models/ltx-2-5 · https://docs.ltx.io/api-documentation/implementation-guides/prompting-guide |
| Magi (Sand AI, via Atlas Cloud) | https://www.atlascloud.ai/models/sand-ai/magi-2/text-to-video · .../image-to-video · .../reference-to-video (read 2026-12-07) |
| Runway | https://help.runwayml.com/hc/en-us/articles/46974685288467-Creating-with-Gen-4-5 · https://help.runwayml.com/hc/en-us/articles/48324313115155-Image-to-Video-Prompting-Guide · https://help.runwayml.com/hc/en-us/articles/42311337895827-Performance-Capture-with-Act-Two |
| HappyHorse | https://docs.modelstudio.console.alibabacloud.com/en/model-studio/video-generate-edit-model |
| Meta Muse 2 (via fal) | https://fal.ai/models/meta/muse-image-2/api · https://fal.ai/models/meta/muse-image-2/edit/api · https://fal.ai/models/meta/muse-video-2/text-to-video/api · https://fal.ai/models/meta/muse-video-2/image-to-video/api · https://fal.ai/models/meta/muse-video-2/reference-to-video/api · https://fal.ai/models/meta/muse-video-2/video-to-video/api · https://fal.ai/models/meta/muse-video-2/continue-video/api (read 2026-12-17) |
| HeyGen | https://developers.heygen.com/avatar-iv · https://developers.heygen.com/avatar-iii · https://help.heygen.com/en/articles/11269603-heygen-avatar-iv-complete-guide |
| OmniHuman 1.5, Kling 4.0 | No public official product/API document for the exact version was found on 2026-11-13; their cards deliberately use measured page limits and label house practice as such. |
| Meshy | https://docs.meshy.ai/en/api/image-to-3d · https://docs.meshy.ai/en/api/multi-image-to-3d · https://docs.meshy.ai/en/api/retexture · https://docs.meshy.ai/en/api/changelog · https://docs.meshy.ai/api/pricing.md (7.5, T2.5, re-read 2026-12-08) |
| Tripo | https://developers.tripo3d.ai/en/docs · https://developers.tripo3d.ai/en/docs/h35-model (H3.5 preview, read 2026-12-08) |
| Hunyuan 3D | https://intl.cloud.tencent.com/document/product/1284 (3.0/3.1; Hy3D 3.6 is TokenHub-only and not on the page, checked 2026-12-08) |
| Rodin, Seed Audio, storyboard wrappers | Exact behaviour and ids are checked against Stvorio's page contract; vendor-specific claims stay labelled separately in their family skills. |

Not confirmed by any vendor page: prompting guidance specific to Kling 4.0, 2.5 and
2.6, SeeDance 2.0 Fast and Mini, Veo 3.1 Fast, GPT Image 2 and 2 High. Those cards are
checked against the page only.

## What the first pass found (2026-11-13)

Where Stvorio's lists and the vendors' documentation differ, or where the earlier
skills were wrong. Items 4 to 9 are decisions for the Stvorio side, not something this
repository changes.

1. The room's generator skills had fallen behind the page before this work: they still
   described Reve 2.0 (retired 2026-10-29) and LTX-2 (replaced by LTX-2.5), and knew
   nothing of `flux-3-video`, `kling-4.0`, `gpt-image-2.6-*`, `happyhorse-1.1` or the
   second HeyGen engine. This is the drift the cards and the gate now stop.
2. SeeDance: the earlier skill told the Copilot to write timed shot lists
   (`SHOT 1 (0-3s)`). The vendor's guide says exact per-shot times are unstable and can
   break the result. The family skill now asks for ordered shots without durations.
3. LTX: the earlier skill said 16:9 only and start frame only. LTX-2.5 takes five
   formats and a last frame, and makes several connected shots in one render when the
   prompt is one paragraph that names each cut; the vendor warns that tag syntax and
   shot lists from other models underperform on it.
4. SeeDance: the vendor warns that a multi-view sheet of one person can be read as
   several people and produce doubles; a face close-up plus a full-body picture is
   recommended. Stvorio Elements often carry a reference sheet.
5. Nano Banana: Stvorio offers 16 reference images; the vendor documents 14.
6. Veo: the vendor shut down the Veo 3.1 preview ids of the Gemini API on 2026-10-22
   (the models continue on the vendor's enterprise platform). Which endpoint Stvorio's
   Veo provider calls was not checked.
7. Gemini Omni: the vendor released 1.2 on 2026-11-05 and will serve
   `gemini-omni-1.1-flash` with 1.2 from 2026-12-03 (longer clips, 6 reference images,
   lower price). Stvorio still lists 1.1 with 1.1's limits.
8. Kling 3.0: the vendor documents multi-shot prompts (1 to 6 shots) and a 3072-character
   prompt; Stvorio sends one take with a 2200-character cap.
9. Seedream 5.0 Lite and Flash, Flux 2 Pro: the vendor accepts more reference images
   (14, 10 and 8) than Stvorio offers (3 each). LTX-2.5: the vendor offers an automatic
   length and audio-driven video that the page does not.

## Second rollout completed

3D, audio and storyboard now have family skills, version cards and the same strict gate. The Stvorio pages expose their model/provider ids in `availableModels`; Senka removes any uncovered id from the Copilot brief, while Stvorio's proof prevents that uncovered id from landing in the integration branch.
