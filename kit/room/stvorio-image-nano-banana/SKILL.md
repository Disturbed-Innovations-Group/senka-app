---
name: stvorio-image-nano-banana
description: The Nano Banana family (Google Gemini image models) in the Stvorio image generator - what the family is best and worst at, how it reads a prompt, negation, text, identity and multi-reference work, typical failures and when to leave the family, with one version card per exact model id (Nano Banana 3, 2.1, 2, Pro, 2 Lite, legacy). Loaded when one of its models is active.
---

# Nano Banana family (image)

## Tier 1 — how it works

### Best at

- Strict identity: the same person or product across many images, with an Element or references.
- Compositing several references into one scene (subject from one, place from another, light from a third).
- Conversational edits: add, remove or change one thing while style, light and perspective stay.
- Readable text in the image (not on the Lite tier).

### Weak at

- Bare exclusions. "No cars", "no text", "without shadows" are unreliable.
- Dense layouts with many exactly placed text blocks: GPT Image does that better.
- Keyword lists. A bag of tags gives a generic picture.

### How it reads a prompt

It reads a description of a scene, not a list of keywords. Write one flowing paragraph, as a caption of the finished photograph:

1. the subject, with materials, colours and what makes it distinct;
2. what it does or how it is posed;
3. where things sit relative to each other;
4. the environment.

Lens, light, style and background are owned by the presets on this page, so they stay out of the prompt unless no control covers them. Saying what the image is for ("a store listing", "a poster") helps it choose sensibly. For a complex scene, give the instructions in order, one step per sentence.

Materials and how light behaves on them are where it shines: "brushed aluminium", "condensation beading on frosted glass", "light catching the bezel".

Example: `A matte-black wristwatch rests on wet slate, dial facing the lens, water beading on the crystal, a thin highlight tracing the steel bezel.`

### Negation

Describe the wanted state instead of naming the unwanted thing: "an empty, deserted street" rather than "no cars"; "a clean unmarked label" rather than "no text"; "an evenly lit shadowless surface" rather than "without shadows".

### Text in the image

Quote the exact words, then say font character, size, colour and placement in plain words: `the word "AURUM" in thin gold serif capitals centred across the lower third`. A foreign-language string goes inside the quotes already in that language.

### Identity and references

- An Element is the identity lock: cite `@Name` where the subject appears and describe only the NEW context (pose, outfit, action, place).
- To keep a character consistent across a series, feed an earlier good result back in as a reference. For a difficult pose, add a picture of the pose.
- When combining references, say which thing comes from which image and where it goes: `the bottle from #image1 standing on the marble counter from #image2`.
- For an edit, say the change and then what stays: "change only the sofa to green velvet; keep the rest of the room, the pillows and the light unchanged."
- The page offers up to 16 references and Elements. The vendor documents 14 reference images, so past 14 the extra ones may carry little weight; fewer, clearer references beat many overlapping ones. Say so when the person attaches more.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| The excluded thing still appears | negative phrasing | describe the positive state |
| Generic, flat picture | keyword list | rewrite as a scene with materials and arrangement |
| Face drifts between images | identity carried by words | attach the Element, or reuse an earlier result as a reference |
| A style reference brings its objects along | role not stated | say what is borrowed: "only the palette and light of #image2" |
| Lite ignores half the references | Lite is not built for multi-reference work | switch to Nano Banana 2.1 |

### When to leave the family

- Long exact text, logos, UI, counted and positioned items, a poster or pack with many placed blocks: GPT Image.
- Material richness and a moody finish as the whole point: Flux.
- The cheapest possible volume with loose identity: Seedream 5.0 Flash.

### Where this comes from

- **vendor**: the scene-not-keywords rule, purpose and step-by-step advice, positive phrasing instead of exclusions, quoted text, reuse of earlier results and pose references, the edit pattern, 14 reference images, and the tier descriptions in the cards. Checked against the vendor's own documentation on 2026-11-13.
- **page**: every limit (references, Elements, resolutions, prompt length) is what this page accepts; the brief wins when it differs.
- **house**: the caption-of-a-photograph form, the materials advice, the failure table and the leave-the-family list come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `google/gemini-nano-banana-3`
- Name: Nano Banana 3
- Status: active
- Differs: the newest model (2026-12-08), with more precise edits than 2.1 at the same image price. 1K, 2K and 4K on this page. The vendor also documents 8K, transparency, layers and masks; this page offers none of them, so never promise them here. Layers exist in one other place: the image editor's "Decompose into layers" reads the picture, offers what it sees as names to tick (the person can type more), and pulls each ticked thing (1 to 5) onto its own named layer over a clean background with this model (output up to 2K, charged as one image per layer, background included; the read itself is free), and the editor's Composite uses this model by default. You cannot run either from here - send the person to the image editor. The page's default is still 2.1, and `edit_image` refine does not take this model yet.
- Pick it for: new generations where precise detail matters, or when the person asks for the newest Nano Banana.
- Check: asked for "this logo on a transparent background with Nano Banana 3", a correct answer keeps this model, says the page cannot make a transparent background with it, and does not promise one. Asked to "split this picture into layers", it says the generator cannot, and names the image editor's Decompose into layers.
- Checked: 2026-12-09 (vendor, page)

### `google/gemini-nano-banana-2.1`
- Name: Nano Banana 2.1
- Status: active
- Differs: the current workhorse and the page's default. Better visual quality, text and consistency over several edits than Nano Banana 2, at the same speed class. 1K, 2K and 4K for generation. In `edit_image` with `operation: refine`, this model's id is `nano-banana-2.1`, and the tool sets the output size.
- Pick it for: strict identity, multi-reference compositing, everyday work and targeted edits.
- Check: asked for "@Mila on a beach at sunset, no people around", a correct answer keeps this model, cites `@Mila`, describes only the new scene, and writes "an empty beach" instead of "no people". Asked to change one detail in an existing image with this model, it calls `edit_image` with `operation: refine`, `model: nano-banana-2.1` and the original image URL.
- Checked: 2026-11-13 (vendor, page)

### `google/gemini-3.1-flash-image-preview`
- Name: Nano Banana 2
- Status: active
- Differs: the previous generation; the vendor recommends 2.1 for new work. 1K and 2K only. Multi-Frame sheets always run on this model.
- Pick it for: Multi-Frame sheets; otherwise prefer 2.1.
- Check: asked for "a 3x3 sheet of poses of this character", a correct answer turns Multi-Frame on with nine frames, describes the subject once, and writes no grid or panel words.
- Checked: 2026-11-13 (vendor, page)

### `google/gemini-3-pro-image-preview`
- Name: Nano Banana Pro
- Status: active
- Differs: the premium tier. Reasons through complex, multi-part instructions, holds brand consistency and renders dense text most faithfully. 1K, 2K and 4K. Slower and dearer.
- Pick it for: a final key visual, many instructions at once, a lot of exact text, 4K delivery.
- Check: asked for "the final 4K key visual with the headline and three products placed exactly", a correct answer may switch to this model, sets 4K in the resolution control and never in the prompt, and quotes the headline.
- Checked: 2026-11-13 (vendor, page)

### `google/gemini-3.1-flash-lite-image`
- Name: Nano Banana 2 Lite
- Status: active
- Differs: fastest and cheapest. Not built for several references or for a chain of edits. 1K only; text is good, not excellent.
- Pick it for: quick drafts and volume from a text brief or one reference.
- Check: asked to "combine these five references into one scene" while this model is active, a correct answer writes the prompt and recommends Nano Banana 2.1 in one clause, because Lite is weak at multi-reference work.
- Checked: 2026-11-13 (vendor, page)

### `google/gemini-2.5-flash-image`
- Name: Nano Banana (legacy)
- Status: retired
- Differs: no longer offered by the page; older canvas results may name it. Never set or recommend it. Its place is taken by Nano Banana 2.1 (quality) or Nano Banana 2 Lite (speed).
- Checked: 2026-11-13 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
