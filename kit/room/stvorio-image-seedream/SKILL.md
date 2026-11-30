---
name: stvorio-image-seedream
description: The Seedream family (ByteDance, served by BytePlus) in the Stvorio image generator - fast, cheap, stylistically versatile images with bilingual text, the short ordered prompt the family wants, the 2000-character cap that includes presets, character Element refusals, typical failures and when to leave the family, with one version card per exact model id (5.5, 5.0 Pro, Lite, Flash, and the retired 4.5 and 4.0). Loaded when one of its models is active.
---

# Seedream family (image)

## Tier 1 — how it works

### Best at

- Speed and price: many options for little.
- Stylistic range: illustration, graphic, photographic.
- Text in two languages (Latin and Chinese script).
- On 5.0 Pro and 5.5: blending several references and precise local edits.
- On 5.5: a transparent background (PNG with alpha) when the page's switch is on.

### Weak at

- Exact likeness: identity is medium on every tier. Never promise the same face.
- Character Elements: refused, even where product, prop or location Elements are accepted. For a person, switch to Nano Banana first.
- Long prompts: on this page the cap is 2000 characters for the FULL prompt, presets included.
- Crowded scenes: one subject, one scene works; a busy brief loses parts.

### How it reads a prompt

Clear natural language, short. The order that works:

1. what kind of image it is, or what it is for;
2. the subject and what it does;
3. the environment;
4. style, colour, light and composition (only what no preset covers);
5. on an edit: what to keep and what to change.

Keep it to one or two tight sentences. Past a certain length detail is diluted and elements get dropped.

Because every selected preset is appended and counts toward the 2000 characters, keep your own text under about 450 characters and select only the two or three presets that matter. Past the cap the END of the prompt is lost.

Name things. Avoid "it" and "make it nicer".

Example: `A product photo: a pale green matcha tin on a bamboo tray, lid half open, fine powder dusted beside it, soft morning light.`

### Text in the image

Put the exact words in double quotes: `add the headline "Summer Sale" at the top`. Keep it short.

### References

- Say what is taken from each reference: `the subject from #image1 in the style of #image2`.
- Cite every attached reference with its tag from the brief.
- Never let a style reference bring its objects into the scene.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| The end of the prompt had no effect | the 2000-character cap, presets included | shorten the text, drop presets |
| A character Element was refused | Seedream does not take character Elements | switch to Nano Banana, then attach |
| The face changed | medium identity | say "close, not exact", or move to Nano Banana |
| Parts of a busy brief are missing | too many subjects | reduce to the hero, offer variations for breadth |
| A 4K ask failed on Pro | 5.0 Pro stops at 2K | 2K, or Seedream 5.0 Lite for 4K |

### When to leave the family

- A person who must stay the same: Nano Banana.
- Exact text or logos: GPT Image.
- Material richness: Flux.

### Where this comes from

- **vendor**: natural language in the order type, subject and action, environment, style, then keep-or-change; the warning that long prompts dilute detail; quoted text; saying what each reference contributes; Pro and Flash stopping at 2K while Lite reaches 4K; and location-directed edits on Pro and Flash. Checked against the vendor's own documentation on 2026-11-13; 5.5's ten references, 1K/1.5K/2K presets and native RGBA output (`background: transparent` with `output_format: png`) on 2026-11-15.
- **page**: the 2000-character cap with presets inside it, reference counts, Elements and resolutions are what this page accepts; the brief wins when it differs. The vendor allows more references on Lite and Flash than this page offers; the page's number is the one that counts.
- **house**: the 450-character budget, the refusal of character Elements and the failure table come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `seedream-5.5`
- Name: Seedream 5.5
- Status: active
- Differs: the newest Seedream. Up to 10 references, steadier multi-turn edits, and a native transparent background: with the page's Transparent background switch on, the result is a PNG with an alpha channel, from text alone or from references. 1K and 2K ONLY; a 3K or 4K ask is rejected. With the switch on, describe the subject only and write no backdrop into the prompt.
- Pick it for: a cut-out on a transparent background (sticker, product shot, logo element), or a Seedream image that mixes several references.
- Check: asked for "a sticker of a red fox with no background" while this model is active, a correct answer turns on (or tells the person to turn on) Transparent background, describes only the fox, and writes no background into the prompt.
- Checked: 2026-11-15 (vendor, page)

### `seedream-5.0-pro`
- Name: Seedream 5.0 Pro
- Status: active
- Differs: the high-precision tier: refined typography, blending of up to 10 references, precise local edits. 1K and 2K ONLY; a 3K or 4K ask is rejected.
- Pick it for: a Seedream image that mixes several references or needs cleaner text.
- Check: asked for "this in 4K" while this model is active, a correct answer says 5.0 Pro stops at 2K and offers 2K here or Seedream 5.0 Lite for 4K, without writing "4K" into the prompt.
- Checked: 2026-11-13 (vendor, page)

### `seedream-5.0-lite`
- Name: Seedream 5.0 Lite
- Status: active
- Differs: fast and cheap. Up to 3 references on this page. 2K, 3K and 4K.
- Pick it for: an inexpensive 4K image where identity is loose.
- Check: asked for "ten cheap options of a summer drink poster", a correct answer writes one short sentence, selects at most three presets, and proposes one output per click unless more were asked for.
- Checked: 2026-11-13 (vendor, page)

### `seedream-5.0-flash`
- Name: Seedream 5.0 Flash
- Status: active
- Differs: the fastest and cheapest Seedream 5. 2K only. Up to 3 references on this page.
- Pick it for: quick drafts and volume.
- Check: asked for "a quick draft of @Luka on stage" while this model is active, a correct answer says Seedream refuses character Elements and switches to Nano Banana before attaching `@Luka`.
- Checked: 2026-11-13 (vendor, page)

### `seedream-4.5`
- Name: Seedream 4.5
- Status: retired
- Differs: may no longer be offered by the page; older canvas results can name it. Never set or recommend it. Its place is taken by Seedream 5.0 Lite.
- Checked: 2026-11-13 (page)

### `seedream-4-0-250828`
- Name: Seedream 4.0
- Status: retired
- Differs: may no longer be offered by the page; text only, it took no references or Elements. Never set or recommend it. Its place is taken by Seedream 5.0 Flash.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
