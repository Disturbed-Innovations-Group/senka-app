---
name: stvorio-video-luma
description: The Luma family in the Stvorio video generator - short, punchy clips and seamless loops from text or keyframes, the two-to-four-sentence prompt, how to ask for a loop, no sound, typical failures and when to leave the family, with the version card for Luma Ray 2. Loaded when a Luma model is active.
---

# Luma family (video)

## Tier 1 — how it works

### Best at

- Seamless loops: a spin, waves, drifting smoke, anything that naturally repeats.
- Clean interpolation between a start and an end frame.
- One dominant motion, stated briefly.
- Format range on this page, including 21:9.

### Weak at

- Sound: none.
- Length: 5 or 9 s only.
- Long, vague or multi-idea prompts: they get worse, not better.
- Reference images beyond the frames: this page offers none.

### How it reads a prompt

Short and clear: 2 to 4 sentences, about 30 to 80 words. Open with a strong verb and give ONE dominant motion. If a prompt grew long or vague, cut it; that helps more than adding detail.

Example: `A paper lantern sways gently on its cord above a still pond. The camera holds low and steady. Warm glow against deep blue dusk.`

Keyframes alone can carry a clip: with a start and an end frame set, a few words about the motion between them are enough.

### Loops

Choose an action that is cyclical by nature, and say so in the prompt: "a smooth seamless loop". A motion with a clear beginning and end (a door opening, a person walking off) will not loop well; pick a different model or accept a visible seam.

### Frames

Write the change from `#startFrame`: what moves and how the camera travels. Start and end frames must share subject, scale and light.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| The loop has a visible jump | the action is not cyclical | choose a repeating motion, say "seamless loop" |
| Muddled motion | long or vague prompt | cut to 2 to 4 sentences, one motion |
| No sound | Luma makes none | name an audio model, or hand off to the audio generator |
| 7 s asked | 5 or 9 s only | set the nearer one and say so |

### When to leave the family

- Sound needed: Veo 3.1, Kling 3.0, SeeDance or FLUX 3 Video.
- Longer than 9 s: SeeDance 2.5, Kling 4.0 or 3.0, FLUX 3 Video or LTX-2.5 Fast.
- References or an Element as identity: SeeDance or Kling 3.0 Omni.

### Where this comes from

- **vendor**: clear prompts of 2 to 4 sentences, shortening a long or vague prompt, keyframes carrying a clip by themselves, and asking for a loop by saying so. Checked against the vendor's own documentation on 2026-11-13.
- **page**: lengths, ratios, qualities, prompt length and the absence of sound are this page's behaviour; the brief wins when it differs.
- **house**: the strong opening verb, the word count, the cyclical-action rule and the failure table come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `luma-ray`
- Name: Luma Ray 2
- Status: active
- Differs: the only Luma model on the page. 5 or 9 s; 16:9, 9:16, 1:1, 4:3, 3:4, 21:9; 540p, 720p, 1080p; start and end frames; no audio; prompt up to 5000 characters.
- Pick it for: a seamless loop; a short silent move between two frames.
- Check: asked for "a looping shot of the logo slowly spinning", a correct answer may pick this model, writes 2 to 4 sentences with one motion and the words "seamless loop", sets `primary_motion: spin`, and says the clip has no sound.
- Checked: 2026-11-13 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
