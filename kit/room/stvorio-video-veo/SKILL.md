---
name: stvorio-video-veo
description: The Veo family (Google) in the Stvorio video generator - cinematographer-style prose with native ambience, effects, music and speech, what the prompt should cover, how sound is written, the fixed 4, 6 and 8 second lengths, typical failures and when to leave the family, with one version card per exact model id (Veo 3.1 Pro, Veo 3.1 Fast). Loaded when one of its models is active.
---

# Veo family (video)

## Tier 1 — how it works

### Best at

- Flowing, filmic shots described the way a cinematographer would.
- Native sound: ambience, effects, music and spoken lines made with the picture.
- Lens, camera and light language, time of day and light direction.
- Start and end frames.

### Weak at

- Length: only 4, 6 or 8 s. A "5 second" ask snaps to 4 or 6.
- Reference images beyond the frames: this page offers none on Veo.
- Several subjects with several actions in one clip.
- 1080p only on this page.

### How it reads a prompt

Clear, descriptive prose, not keywords. Start from the core idea and add detail. What to cover:

- **subject**: who or what;
- **action**: what it does;
- **style**: the genre or look, only where no control covers it;
- **camera**: position and movement (eye level, aerial, dolly, tracking);
- **composition**: wide, close-up, single shot, two shot;
- **focus and lens**: shallow or deep focus, macro, wide angle;
- **ambience**: light and colour that set the mood.

No fixed order is required. One subject plus one clear action.

Example: `A red fox trots through a snowy pine forest at dawn. Low tracking shot, slowly pushing in, shallow focus. Cool blue shadows and warm first light. Snow crunches underfoot, a bird calls far off; no dialogue.`

### Sound

Describe what should be heard, and keep the kinds apart:

- spoken lines in quotation marks, with who says them: `the woman says, "We made it."`;
- sound effects named plainly: "a door slams", "tyres on wet asphalt";
- ambience and music as a short description: "a quiet hum of traffic", "soft piano".

Say "no dialogue" when nobody should speak.

### Frames

Write the prompt as a change on top of `#startFrame`: what moves, how the camera travels, where it ends. Start and end frames must share subject, scale and light.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Wrong length | 5, 7 or 10 s asked | snap to 4, 6 or 8 and say so |
| Unwanted speech | sound left undescribed | describe the ambience and add "no dialogue" |
| Flat, stock look | keyword list | rewrite as prose with camera, lens and light |
| Busy, confused action | two or more subjects acting | one subject, one action |
| Morph between frames | frames differ in scale or light | match the frames |

### When to leave the family

- Longer than 8 s: SeeDance 2.5, Kling 4.0 or 3.0, FLUX 3 Video or LTX-2.5 Fast.
- Reference images or a reference clip: SeeDance or Kling 3.0 Omni.
- 4K: SeeDance 2.0 Pro, LTX-2.5, FLUX 3 Video or Gemini Omni Flash.
- Editing a finished clip by instruction: Gemini Omni Flash.

### Where this comes from

- **vendor**: descriptive prose over keywords, the list of what a prompt should cover with no fixed order, speech in quotation marks, effects and ambience described plainly, and start and end frames. Checked against the vendor's own documentation on 2026-11-13.
- **page**: lengths, ratios, 1080p, prompt length and the absence of reference images are this page's behaviour; the brief wins when it differs. The vendor also documents reference images and extending a clip; this page does not offer them on Veo.
- **house**: one subject and one action, the frame rules and the failure table come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `veo-3.1-generate`
- Name: Veo 3.1 Pro
- Status: active
- Differs: the full-quality tier. 4, 6 or 8 s; 16:9, 9:16, 1:1, 4:3; 1080p; prompt up to 4000 characters.
- Pick it for: a filmic hero shot with native sound.
- Check: asked for "a 5 second shot of rain on a window with a woman whispering goodbye", a correct answer sets 4 or 6 s and says which, writes prose with camera and light, and puts the spoken word in quotation marks with who says it.
- Checked: 2026-11-13 (vendor, page)

### `veo-3.1-fast`
- Name: Veo 3.1 Fast
- Status: active
- Differs: the quicker, cheaper tier with the same lengths, ratios and controls.
- Pick it for: iterations and variants before a Pro render.
- Check: asked for "three quick tries of this idea, no talking", a correct answer may pick this model, describes the ambience, adds "no dialogue", and leaves generating to the person's click.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
