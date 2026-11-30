---
name: stvorio-image-flux
description: The Flux family (Black Forest Labs) in the Stvorio image generator - material, texture and light finish, the subject-action-style-context prompt order, why negative phrasing does nothing, text and references, typical failures and when to leave the family, with one version card per exact model id (Flux 3, Flux 2 Pro, Flux 1.1 Standard). Loaded when one of its models is active.
---

# Flux family (image)

## Tier 1 — how it works

### Best at

- Aesthetic finish: materials, surface texture, how light falls and bounces.
- Hero product shots and moody, atmospheric frames.
- On Flux 3: generating and editing in one model, with several references.

### Weak at

- Exclusions. Negative phrasing is not supported at all.
- Exact likeness: identity is medium. Say "close, not exact".
- Long or dense text. Short text is fine on Flux 3 and Flux 2 Pro, weak on Flux 1.1 Standard.
- Thin prompts: they underperform here more than in any other family.

### How it reads a prompt

Front-load what matters. The order that works:

1. the subject;
2. what it does;
3. style;
4. context: setting, then secondary details.

Start from a medium-length prompt and add specifics only where control is needed: composition, light, mood. Concrete descriptor chains work well: "oxidised copper, hairline scratches, cold rim light, desaturated teal shadows".

Example: `A hand-thrown ceramic espresso cup on raw concrete, steam rising, matte charcoal glaze with a single glossy drip, cold window light from the left, deep soft shadow.`

### Negation

There is none. "No blur", "no people", "without text" are ignored or, worse, put the thing in. Describe what is there: "sharp focus throughout", "an empty room", "a blank unmarked surface".

### Text in the image

Quote the exact wording, then say where it sits and its typography: style, size, colour, alignment. Keep the text short when accuracy matters.

### References

- Cite each attached reference with its tag from the brief right after the noun it controls, and say what it contributes: `the jacket from #image1, lit like #image2`.
- Elements work on Flux 3 and Flux 2 Pro as identity guidance, not as a hard lock.
- Flux 1.1 Standard ignores references and Elements entirely: say so, offer the switch, and if the person stays, describe the subject fully in words from what you see.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| The excluded thing appears | negative phrasing | state the positive condition |
| Flat, generic result | thin prompt | add materials, light behaviour, setting |
| The person looks like a relative | medium identity | say "close, not exact", or move to Nano Banana |
| Garbled words | long text | shorten to a word or two, or move to GPT Image |
| References ignored | Flux 1.1 Standard | switch to Flux 3 or Flux 2 Pro |

### When to leave the family

- Exact text, a counted layout, or many placed blocks on a poster: GPT Image.
- The same face or product in every image: Nano Banana.

### Where this comes from

- **vendor**: the subject-action-style-context order with the most important part first, medium length as a start, no negative prompts with positive rephrasing, quoted text with placement and typography kept short, references named with their role, and Flux 3 as the model that can enrich a short prompt by itself. Checked against the vendor's own documentation on 2026-11-13.
- **page**: reference counts, Elements, resolutions and prompt length are what this page accepts; the brief wins when it differs. The vendor allows more references on Flux 2 Pro than this page offers; the page's number is the one that counts.
- **house**: descriptor chains, the identity wording and the failure table come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `flux-3`
- Name: Flux 3
- Status: active
- Differs: newest; generation and editing in one. It can enrich a short prompt by itself, so begin concise and state explicitly only what must be controlled: positions, appearance, light, text. Up to 10 references. 1K, 2K and 4K; 4K is expensive, prefer 1K or 2K unless asked.
- Pick it for: hero product and material work, edits with several references.
- Check: asked for "a moody hero shot of the perfume bottle, no reflections", a correct answer leads with the bottle, describes "a matte, evenly lit surface" instead of "no reflections", and leaves the resolution to the control.
- Checked: 2026-11-13 (vendor, page)

### `flux-2-pro`
- Name: Flux 2 Pro
- Status: active
- Differs: strong aesthetics and character references. Up to 3 references on this page. 1K and 2K.
- Pick it for: a stylised character or product look when Flux 3 is not wanted.
- Check: asked to attach five references while this model is active, a correct answer says this page gives Flux 2 Pro 3 references and offers Flux 3 before attaching.
- Checked: 2026-11-13 (vendor, page)

### `flux-1.1-standard`
- Name: Flux 1.1 Standard
- Status: active
- Differs: text to image only. No references, no Elements, weak text, 1K.
- Pick it for: a quick text-only picture; nothing that needs a reference or a word in the image.
- Check: asked to "use @Mila here" while this model is active, a correct answer says this model takes no Elements, offers the switch to Nano Banana 2.1, and attaches nothing until the model is changed.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
