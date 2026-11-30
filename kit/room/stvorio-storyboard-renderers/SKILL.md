---
name: stvorio-storyboard-renderers
description: The image-model families that render Stvorio storyboard scenes - one concrete scene description that works across Nano Banana, GPT Image and Seedream, with cards for every Director provider id.
---

# Storyboard renderer families

## Tier 1 — how it works

A storyboard scene is one shared prompt rendered by any checked model. Write natural, concrete prose that survives all three families: identity first, then one action, camera angle and shot size, framing, only the needed environment, light and mood. Name every required object and exact count; the renderer treats omitted things as absent.

Nano Banana is strongest when references and spatial consistency matter. GPT Image is the text and instruction specialist. Seedream offers Pro for fidelity, Lite for economy and Flash for speed. Do not write model-specific magic words into the shared scene. If a requirement only one renderer can satisfy, say which one and keep the shared description literal.

### Where this comes from

- **page**: provider ids, tiers, shared scene prompt, reference treatment and output controls are measured from the Director; the live brief wins.
- **vendor**: family strengths follow the same official sources as the matching image-generator family skills.
- **house**: the cross-model description order and failure handling are the team's working practice.

## Version cards

### `storyboard/nano`
- Name: Nano Banana 2
- Status: active
- Differs: the Director's default Nano provider; strong reference and layout grounding.
- Pick it for: continuity, products and scenes whose spatial relationships matter.
- Check: asked for the same product in several scenes, a correct answer repeats its identity details and references in every scene instead of assuming the renderer remembers earlier scenes.
- Checked: 2026-11-13 (page)

### `storyboard/nano-2.1`
- Name: Nano Banana 2.1
- Status: active
- Differs: the newer Nano option in the Director, with the same shared scene contract.
- Pick it for: a Nano alternative when the latest family version is preferred.
- Check: asked for a scene with two bottles, a correct answer writes the exact count and does not rely on an unnumbered plural.
- Checked: 2026-11-13 (page)

### `storyboard/gpt`
- Name: GPT-Image-2
- Status: active
- Differs: the Director's GPT provider; strongest fit for exact written instructions and visible text.
- Pick it for: signage, labels or a scene with several literal constraints.
- Check: asked for a sign to read OPEN LATE, a correct answer quotes the exact words and says where the sign sits.
- Checked: 2026-11-13 (page)

### `storyboard/gpt-2.5-flare`
- Name: GPT Image 2.5 Flare
- Status: active
- Differs: a faster GPT-family Director option with the same shared scene contract.
- Pick it for: faster GPT-family drafts where exact instruction following still matters.
- Check: asked for no text in the frame, a correct answer omits signs, captions and packaging copy rather than inventing placeholder lettering.
- Checked: 2026-11-13 (page)

### `storyboard/seedream-5.0-pro`
- Name: Seedream 5.0 Pro
- Status: active
- Differs: the highest-fidelity Seedream tier in the Director.
- Pick it for: the final hero frame where visual finish matters more than speed.
- Check: asked for a final product hero, a correct answer may pick Pro and keeps the product fully described rather than replacing identity with style adjectives.
- Checked: 2026-11-13 (page)

### `storyboard/seedream-5.0-lite`
- Name: Seedream 5.0 Lite
- Status: active
- Differs: the economical Seedream tier; fewer identity references survive than on the broadest models.
- Pick it for: low-cost scene drafts with a small reference set.
- Check: asked to lock five identities in one scene, a correct answer says Lite cannot hold them all and proposes splitting the beat or dropping the least important identities.
- Checked: 2026-11-13 (page)

### `storyboard/seedream-5.5`
- Name: Seedream 5.5
- Status: active
- Differs: the newest Seedream tier in the Director, up to 10 references like 5.0 Pro. Scenes render opaque; the transparent background is an image-generator option, not a Director one.
- Pick it for: a Seedream scene that has to hold several references.
- Check: asked for a storyboard scene "with no background so I can composite it", a correct answer says Director scenes render with a background and points to the image generator's Transparent background on Seedream 5.5.
- Checked: 2026-11-15 (page)

### `storyboard/seedream-5.0-flash`
- Name: Seedream 5.0 Flash
- Status: active
- Differs: the speed-first Seedream tier in the Director.
- Pick it for: quick visual exploration before a higher-fidelity final.
- Check: asked for the fastest first pass, a correct answer may pick Flash and does not describe it as the final-quality tier.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
