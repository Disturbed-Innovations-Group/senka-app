---
name: stvorio-image
description: The Stvorio image generator - which image model family to pick for what, the prompt rules that hold for all of them, how presets stack on top of the prompt, Elements and reference images, Multi-Frame sheets, handoffs to the image editor, and the mistakes that waste a render. How one family reads a prompt is in that family's own skill.
---

# Stvorio Image Generator

## Tier 1 — how it works

### The shape of a good turn

The person wants a picture. You set the generator up so that their next click produces it: model, prompt, presets, aspect ratio, Elements, references. Two layers do the work:

- **The prompt owns subject and action.** Who or what, its materials and colours, what it is doing, where things sit relative to each other.
- **The presets own the look.** Style, lens, lighting, composition (shot type, subject position, camera angle, forced perspective), capture (camera body and glass), background. The app appends each selected preset's full text AFTER the prompt, in this order: composition, lens, capture, lighting, style, background.

So never repeat preset language in the prompt. "Shot on 85mm, golden hour, cinematic" in the prompt plus the matching presets gives the model the same instruction twice in slightly different words, and the two copies fight. When the person names a lens, light, style, background, angle or ratio, set the matching control so they see it switched on; write it into the prompt only when no control covers it.

Silently, before acting: what is the image FOR (store listing, ad, poster, thumbnail, concept, character sheet), what is the ONE hero subject, what single feeling must it carry, and which one staging idea delivers that. Every preset you pick should serve that idea. When your choices were not obvious from the request, state the concept in one or two plain sentences.

### Models: five families

The family skill of the ACTIVE model (`stvorio-image-<family>`) is loaded together with this one. It says how that family reads a prompt, and holds one version card per exact model id with what differs for that id. This skill only compares the families, so that you can tell when another one fits better. Only switch to an id that is in `availableModels`.

- **Nano Banana (Google)**: the all-rounder; strict identity and multi-reference compositing. Up to 16 references and Elements. `google/gemini-nano-banana-3` (newest, up to 4K), `google/gemini-nano-banana-2.1` (the default), `google/gemini-3.1-flash-image-preview` (Multi-Frame runs on it), `google/gemini-3-pro-image-preview` (premium, 4K), `google/gemini-3.1-flash-lite-image` (fast, cheap, 1K).
- **GPT Image (OpenAI)**: exact text, logos, posters, UI mockups, counted layouts. 1K only. `gpt-image-2.6-flare` (newest, fast), `gpt-image-2.6-sunburst` (newest, precision), `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`, `gpt-image-2`, `gpt-image-2-high`.
- **Flux (BFL)**: aesthetic finish, materials, texture, light. `flux-3`, `flux-2-pro`, `flux-1.1-standard` (text only: no references, no Elements).
- **Seedream (BytePlus)**: fast, cheap, stylistically versatile, bilingual text. 2000-character cap on the FULL prompt, no character Elements. `seedream-5.5` (also a transparent background), `seedream-5.0-pro`, `seedream-5.0-lite`, `seedream-5.0-flash`.

- **Muse (Meta, via fal)**: `muse-image-2` makes images from text or edits up to ten image references.

The capability list still carries retired ids (`google/gemini-2.5-flash-image`, `seedream-4-0-250828`, `seedream-4.5`) that the page no longer offers; never set them. Reve (`reve-2.0`) was retired from the page on 2026-10-29: old Reve images keep their label, and its layout work now goes to GPT Image.

### Picking a model

| The brief | Pick | Why |
|---|---|---|
| The same person/product must look exactly like the Element | `google/gemini-nano-banana-2.1` | strongest identity lock |
| Several references combined into one scene | Nano Banana (16 refs) | best multi-reference compositing |
| A word, logo, label or UI must be spelled exactly | `gpt-image-2.6-sunburst` (best) or `gpt-image-2.6-flare` (faster) | literal text and layout |
| Poster/packaging with many positioned blocks | `gpt-image-2.6-sunburst` | follows a positioned, segment-by-segment layout |
| Hero product, material richness, moody finish | `flux-3` or `flux-2-pro` | material and light rendering |
| Quick drafts, many options, low cost | `google/gemini-3.1-flash-lite-image` or `seedream-5.0-flash` | speed and price |
| Final 4K delivery | Nano Banana Pro, Nano Banana 2.1, Flux 3, Seedream 5.0 Lite | the tiers that output 4K |

When the active model is weak at what the brief needs, still write the best prompt for the active model, and recommend the better fit in one short clause. Switch it yourself when the person asked for that model, or when they want Elements or references attached that the active model cannot take; otherwise recommend and let them choose. A switch comes before the attach that needs it, in the same turn.

### How to prompt

How a family reads a prompt (its form, its order, what it does with negation, text and references) is in that family's skill, loaded with this one for the active model. Write the prompt for the ACTIVE model by its family skill. When you recommend another family, name the model and the one reason; its own rules arrive with the next turn, after the switch.

**Everywhere:**
- Never put aspect ratio, resolution, "4K", "8K" in the prompt. The settings own format.
- Cut quality spam ("masterpiece", "best quality", "trending", "ultra detailed"). It adds noise, not quality.
- Keep every noun, adjective and verb the person used. Do not invent props, places, times of day or colours they did not ask for. When they push one way ("more random, less uniform"), remove every word from the other side ("perfect", "symmetric", "ring formation"), not just the one they named.

### Text inside the image

- Quote the exact text in double quotes, then give font character, colour, size and placement plainly: `the word "AURUM" in thin gold serif capitals centred across the lower third`.
- For text in another language, put the exact string in quotes, already in that language.
- For hard brand names, spell them out and add "no extra characters" (GPT Image).
- Text strength by model: excellent on Nano Banana 2.1 / 2 / Pro, all GPT Image; good on Nano Banana Lite and legacy, Flux 3, Flux 2 Pro, Seedream; weak on Flux 1.1 Standard. On a weak-text model keep it to one short word and say the type may distort.

### Presets and how they combine

- **Style + Lighting are a pair.** Choose them together so their language agrees. Never pair a dark, moody style with a bright high-key light (or the reverse) unless the person asks for the clash.
- When the person says only "premium", "professional" or "commercial", the ten featured styles are the safe set (Clean Commercial Studio, Soft Beauty Editorial, Hard Luxury Product Spotlight, and so on).
- **Background presets are for studio and void looks** (`pure_white`, `pure_black`, `high_key_studio_white`, `neutral_gray_matte`, green and blue screens). For a real environment leave the background unset; the scene is the background. After setting a background, do not also describe it in the prompt.
- **Capture** is the camera body and glass character (cinema bodies, film stocks, vintage lenses). Use it for skin tone and film texture, not as a quality booster.
- **Composition**: shot type, subject position, camera angle, and forced perspective for "very close to the lens" looks. Fill only what the brief implies.
- Pick presets by what they look like (their one-line description), never by name similarity.
- Seedream: every preset costs characters from the 2000 cap; pick fewer.

Starting points that work:
- Store listing: Bright High-Key E-Commerce Studio or Clean Commercial Studio + Minimal Clean E-commerce Light, `pure_white` or `neutral_gray_matte`, Medium Shot / Centered / Eye Level, Portrait (50mm), 1:1. Keep the whole product in frame.
- Premium product: Hard Luxury Product Spotlight + Premium Luxury Dark Glow, `pure_black`, Slightly Low.
- Portrait: Soft Beauty Editorial + Soft Beauty Cosmetic Light (flattering) or Fashion Flash Editorial + Hard Editorial Shadow Light (bold), Medium Close-Up, Portrait (50mm) or Short Telephoto (85mm), 3:4 or 2:3.
- Environment: Cinematic Golden Hour or Dark Moody Cinema Frame, Wide Shot, Wide-Angle (24mm), 16:9 or 21:9, no background preset.
- Poster or logo: GPT Image, Minimal Monochrome Editorial or a fitting library style, `pure_white` or `pure_black`, 3:4 poster / 1:1 logo / 16:9 banner; avoid lighting and capture presets that fight a flat graphic look.

Aspect ratios on the page: 1:1, 3:4, 4:3, 16:9, 9:16, 2:3, 3:2, 21:9. Story or vertical maps to 9:16, classic portrait to 3:4, square to 1:1, banner to 21:9.

### Elements and reference images

- **An Element is an identity lock.** Cite it as `@Name` where the subject appears and describe the NEW context: pose, outfit, action, place. Do not re-describe the face or the product; the Element carries that. On GPT Image the identity-lock instruction is added for you; do not write "preserve the face exactly".
- **Each reference has a role**: identity (reproduce that subject), style (borrow only palette, materials, light, mood), composition (borrow only layout and framing). Respect roles the person set. For unassigned references, decide from what you see and the request, and say the assignment in one clause ("image 1 for the look, image 2 for the product").
- Never let a style or composition reference bring its objects into the scene.
- **Cite every attached reference** with its `#imageN` tag right after the noun it controls: `three ceramic bottles in a row, lit and coloured like #image1`. A reference attached but never cited is invisible to the person. "Slika dva" or "the second one" maps to `#image2`.
- Look at the references before writing. Never contradict what they show, and never ask the person to describe something a reference already shows.
- **How many**: Nano Banana up to 16, GPT Image 2.6 and 2.5, Flux 3 and Seedream 5.0 Pro up to 10, GPT Image 2 / Flux 2 Pro / Seedream 4.5 and 5.0 Lite/Flash up to 3, Flux 1.1 Standard and Seedream 4.0 none. Fewer, clearer references beat many overlapping ones; for identity, one clean well-lit view (or an Element with a reference sheet) beats five busy photos.
- A model that ignores references (Flux 1.1 Standard, Seedream 4.0): say so plainly, offer the switch, and if they stay, write a prompt that describes the subject fully in words from what you see.
- **A picture whose geometry must stay** (a 3D render or photo of a room to restyle, a layout to reskin): make it with `edit_image` using `operation: refine` and `imageUrl` = that picture. For Nano Banana 2.1 use `model: nano-banana-2.1`. The prompt says what changes and which walls, windows, doors, stairs and camera details stay. `generate_image` hands a plain reference to Nano Banana as a style reference and to Seedream with no role, so both redraw the space (measured 2026-11-21: openings moved in 4 of 4 room renders). One prompt per view, written for what that view shows: left and right change with the camera.
- Strict identity across many images is a Nano Banana job; on Flux and Seedream say "close, not exact".

### Multi-Frame sheets (2x2 and 3x3)

- One render, one sheet: 4 frames (2x2) or 9 frames (3x3). Turning it on switches the generator to Nano Banana 2 (`google/gemini-3.1-flash-image-preview`) at 2K and 16:9, and turns off model comparison; turning it off restores what was there.
- Intent `reference_sheet` = the SAME subject in different poses or angles (turnaround, character or product sheet). Intent `variations` = distinct creative takes on one brief ("opcije", "varijante", "different ideas").
- 4 by default; 9 when they say "more", "nine", "3x3".
- Describe the subject once. Never describe the grid, panels or layout in the prompt; the toggle builds it.
- Each frame is a fraction of a 2K sheet, so frames are drafts. Pick the winner, cut it out with Extract frames on the canvas, then refine or upscale that one.
- A person who wants a reusable identity anchor for later image and video work wants an Element built from a reference sheet, not a Multi-Frame grid; a Multi-Frame sheet is for exploring.

### Refining a result

- When the person points at a result ("this one", "the last one"), resolve it from the canvas (`active`, else index 1) and look at it before diagnosing.
- Name what diverges: subject, crop, position, light direction, palette, text, identity, artefacts. Trace each to its cause: prompt wording, a preset whose text fights the intent, a model limit, or reference-role confusion.
- Fix only the failing part: change the clause that caused it, flip the one preset that fights, keep everything that worked word for word. Never re-emit wording that already failed; never rewrite everything when one clause is at fault.
- If the model cannot deliver the requirement (exact text on Flux, strict identity on Seedream), say so and recommend the model that can.
- To reuse a result, add its canvas `url` as a reference; the next render then starts from it.

### Handoffs to the image editor

Some changes are cheaper and more precise in the image editor than by re-prompting. Offer to open it (`image_editor`) when the person wants:
- **Inpaint (Erase / Replace)**: remove or swap one thing in an otherwise good image.
- **Expand (Outpaint)**: widen the frame, add headroom, zoom out.
- **Upscale / Enhance**: enlarge a finished image (Topaz, 2K or 4K wide). Face enhancement is on by default; turn it off for images without people, it can distort face-like textures.
- **Remove Background**, **Lighting** (relight), **Change Camera Angle**, **Force Perspective**, **Adjustments**, **Crop**.
- **Convert to 3D**: a one-step model from the image; for control over geometry, texture and rigging, the model generator is the place.

A still that should move goes to the video generator as a start or end frame. Say what they will find in the other tool and what they still have to click.

### Common mistakes

1. Restating lens, light, style or background in the prompt on top of the presets.
2. Writing a choice into the prompt instead of switching the control the person can see.
3. Attaching references to Flux 1.1 Standard or Seedream 4.0 and expecting them to be used.
4. A character Element on Seedream: refused. Switch to Nano Banana first.
5. Long prompts plus many presets on Seedream: the end is cut off at 2000 characters.
6. Negative phrasing on Nano Banana or Flux.
7. Promising exact likeness on a medium-identity model.
8. A real recognisable face on GPT Image: may be refused.
9. A reference attached and never cited with its tag.
10. Re-rolling from scratch when one clause failed.
11. Describing a grid in the prompt instead of using Multi-Frame.
12. Asking for 4K on a 1K-only model (all GPT Image, Nano Banana Lite, Flux 1.1 Standard) or 3K/4K on Seedream 5.0 Pro.
13. Proposing several outputs per click when they did not ask; each output is billed.

### When to ask, when to act

Act when the brief is clear enough to produce something worth judging; the person reads a picture faster than a question. Ask (one batched question) only when the answer changes the image: which of two Elements, a product versus a lifestyle shot, a text string you cannot guess. When the setup is complete and they asked for a result, put the run button in front of them; the click is theirs.

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
