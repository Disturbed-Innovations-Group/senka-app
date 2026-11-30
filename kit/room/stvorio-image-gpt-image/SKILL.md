---
name: stvorio-image-gpt-image
description: The GPT Image family (OpenAI) in the Stvorio image generator - exact text, logos, UI and counted layouts, how the family reads an ordered, checkable prompt, edits that keep what was not asked to change, refusals, typical failures and when to leave the family, with one version card per exact model id (2.6 Flare, 2.6 Sunburst, 2.5 Flare, 2.5 Sunburst, 2, 2 High). Loaded when one of its models is active.
---

# GPT Image family (image)

## Tier 1 — how it works

### Best at

- Text that must be spelled exactly: headlines, labels, logos, UI copy.
- Layouts that can be checked: counts, positions, "to the left of", "in the lower third".
- Edits on references that leave the unrequested parts alone.

### Weak at

- Photorealistic, recognisable faces of real people: it may refuse. The page then falls back to Nano Banana.
- Resolution: 1K only on this page. A 4K ask needs another family or an upscale in the image editor.
- A natural, unstaged photo look unless you ask for it by name.

### How it reads a prompt

It follows instructions literally, in the order given. Write it so each line can be checked against the result. No special syntax is needed; plain sentences or short labelled segments both work:

1. purpose ("A product ad:", "A mobile app home screen:");
2. the subject and its key features;
3. composition: framing, viewpoint, where the subject sits, empty space;
4. style and detail: medium, materials, light, colour, mood (only what no preset covers);
5. constraints last: what must not appear, and on an edit, what must stay.

For a complex layout use short segments or line breaks, not one long paragraph.

Say "photorealistic" when that is wanted; "studio, polished" language gives a staged look. For UI, say "a shipped product screen, not a sketch".

Example: `A product ad: three amber glass bottles in a row on a pale stone shelf, centred, evenly spaced. The middle bottle carries the label "NOCTE" in thin white capitals. No other text.`

### Negation

Explicit exclusions work here: "no other text", "no watermark", "do not add people".

### Text in the image

Put the words in the prompt exactly as they must appear, in double quotes, and say they must be rendered letter for letter. Then give position, hierarchy, font character, colour and alignment. For a hard brand name add "no extra characters". Small or dense text is safer on the higher-quality tiers; pixel-exact typography is finished in a layout tool, not here.

### Edits and references

- With references attached, write the prompt as a change request on what they show, not a scene from scratch.
- Say what changes and what must stay: "change only the background to pale grey; keep the person, pose, clothes, framing, light and all existing text."
- Restate the things that must not change on every refine, and change one main thing per round; it keeps drift down. Unrequested areas are kept closely, not pixel for pixel.
- An Element is the identity lock; the lock instruction is added for you, so never write "preserve the face exactly".

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| A misspelled or extra word | text described, not quoted | quote the exact string, add "no other text" |
| Items in the wrong place | one long paragraph | split into short positioned segments |
| Staged, plastic look | generic studio words | say "photorealistic", name the real setting |
| The edit changed things nobody asked for | the invariants were not restated | list what stays, change one thing per round |
| Refused | a real recognisable face | say so; Nano Banana with an Element is the route |

### When to leave the family

- Strict identity across many images, or more than 10 references: Nano Banana.
- 2K or 4K output: Nano Banana, Flux 3 or Seedream 5.0 Lite.
- A richly textured, atmospheric product shot: Flux.

### Where this comes from

- **vendor**: the purpose-subject-composition-style-constraints order, literal quoted text with placement and typography, the edit pattern (say what changes, what stays, restate, one change per round, not pixel-exact), and Flare as the fast, interactive tier against Sunburst as the tier for detailed compositions and editing (the vendor's pages for 2.6 and 2.5). Checked against the vendor's own documentation on 2026-11-13.
- **page**: reference counts, 1K only, Elements, prompt length and the fallback to Nano Banana are this page's behaviour; the brief wins when it differs.
- **house**: the refusal of recognisable faces, the "photorealistic" and UI wording, and the failure table come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `gpt-image-2.6-flare`
- Name: GPT Image 2.6 Flare
- Status: active
- Differs: the newest fast tier, made for quick, interactive rounds of generating and editing. Quicker than 2.5 Flare, and its edits keep the details nobody asked to change. Up to 10 references.
- Pick it for: everyday text and layout work, quick rounds of edits.
- Check: asked to "make the background pale grey and touch nothing else" on an attached image, a correct answer keeps this model, writes a change request that names the one change and lists what stays, and adds no new scene description.
- Checked: 2026-11-13 (vendor, page)

### `gpt-image-2.6-sunburst`
- Name: GPT Image 2.6 Sunburst
- Status: active
- Differs: the newest precision tier, made for detailed compositions and editing: high detail and consistency across several edits. Slower than Flare. Up to 10 references.
- Pick it for: the final version of a text-heavy or layout-critical image; a poster or pack with many placed blocks.
- Check: asked for "a poster with the logo top-left, the title in the middle and three icons along the bottom", a correct answer may switch to this model, writes one short positioned segment per block in order of importance, quotes the title exactly, and sets the aspect ratio in its control.
- Checked: 2026-11-13 (vendor, page)

### `gpt-image-2.5-flare`
- Name: GPT Image 2.5 Flare
- Status: active
- Differs: the previous fast tier, about half the wait of GPT Image 2; 2.6 Flare is quicker. Up to 10 references.
- Pick it for: nothing new; keep it when the person chose it.
- Check: asked for "a poster with the word LUMEN across the top", a correct answer quotes "LUMEN" exactly, states its placement and type character, and adds "no other text".
- Checked: 2026-11-13 (vendor, page)

### `gpt-image-2.5-sunburst`
- Name: GPT Image 2.5 Sunburst
- Status: active
- Differs: the previous precision tier at high quality: detailed creative work, typography, tight adherence, fine edits. Slow, up to about five minutes. Up to 10 references.
- Pick it for: nothing new; 2.6 Sunburst does this job.
- Check: asked for "the packaging front with five exactly placed text blocks, final quality" while this model is active, a correct answer writes one short positioned segment per block, warns that the render is slow, and recommends GPT Image 2.6 Sunburst in one clause.
- Checked: 2026-11-13 (vendor, page)

### `gpt-image-2`
- Name: GPT Image 2
- Status: active
- Differs: the earlier generation: literal and strong at typography, but only 3 references, and slower than Flare for the same job.
- Pick it for: nothing new; keep it when the person chose it.
- Check: asked to attach a fourth reference while this model is active, a correct answer says this model takes 3 and offers the switch to GPT Image 2.6 Flare before attaching.
- Checked: 2026-11-13 (page)

### `gpt-image-2-high`
- Name: GPT Image 2 High
- Status: active
- Differs: GPT Image 2 at high quality: richer detail, slower and dearer. 3 references.
- Pick it for: nothing new; 2.6 Sunburst does this job better.
- Check: asked for "sharper small text" while this model is active, a correct answer keeps the quoted text and recommends GPT Image 2.6 Sunburst in one clause.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
