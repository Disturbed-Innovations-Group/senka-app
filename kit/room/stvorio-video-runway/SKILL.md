---
name: stvorio-video-runway
description: The Runway family in the Stvorio video generator - image-to-video from a required start image with a very short prompt, and Act-Two, which transfers an actor's performance from a driving video onto a character image, what inputs each needs, typical failures and when to leave the family, with one version card per exact model id (Gen-4.5, Act-Two). Loaded when a Runway model is active.
---

# Runway family (video)

## Tier 1 — how it works

### Best at

- Animating a finished still: the image carries the look, the prompt carries the change.
- Act-Two: putting a real actor's facial and body performance onto a character.

### Weak at

- Text-only work: neither model runs without an image.
- Long prompts: the cap is 1000 characters.
- Sound: none.
- Resolution: 720p only on this page.

### How it reads a prompt

**Gen-4.5.** A start image is required. Write 1 to 3 sentences describing the CHANGE from that frame: what moves, how the camera travels, where it ends. Do not re-describe what the image already shows; every word spent on the look is taken from the motion.

Example: `The woman turns her head toward the window and smiles. The camera drifts slowly to the right.`

**Act-Two.** It takes no real prompt. It transfers the driving video's performance onto the character image. The work is in the inputs:

- the character image: clear, front-facing, the face unobstructed;
- the driving video: one person, face visible throughout, good face lighting, no cuts, framed no wider than the waist; keep the hands visible from the first frame when their gestures matter, and start in a pose close to the character image.

The vendor also accepts a character video, but Stvorio exposes a character image only. Advise on the two inputs the page actually has; there is nothing to write.

### Frames

Gen-4.5 takes a start and an end frame. Act-Two is start only (the character image); an end frame is ignored, and say so if one is attached.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Nothing can be generated | no start image | say so first; offer to make one in the image generator |
| The look changed | the image was re-described in the prompt | describe only the motion |
| The prompt was cut | over 1000 characters | 1 to 3 sentences |
| Act-Two performance is weak | face hidden or camera unsteady in the driving video | a steadier clip with the face visible |
| No sound | Runway makes none | name an audio model, or hand off to the audio generator |

### When to leave the family

- Text to video: any SeeDance, Kling, Veo, FLUX 3 Video.
- 1080p or more: Kling, SeeDance, Veo.
- A talking head from a photo and an audio file: OmniHuman or HeyGen.

### Where this comes from

- **vendor**: Runway's Gen-4.5 guide says text-to-video and image-to-video are supported generally; its prompting guides say an image-to-video prompt should focus on motion, camera and timing because the image already carries composition, subject, light and style. Runway's Act-Two guide requires a driving performance and a character image or video, recommends one well-lit subject with the face visible throughout, no cuts, a waist-up-or-closer frame and visible hands for gestures, and supports up to 30 s. Checked 2026-11-13: https://help.runwayml.com/hc/en-us/articles/46974685288467-Creating-with-Gen-4-5, https://help.runwayml.com/hc/en-us/articles/48324313115155-Image-to-Video-Prompting-Guide, https://help.runwayml.com/hc/en-us/articles/42311337895827-Performance-Capture-with-Act-Two
- **page**: Stvorio exposes Gen-4.5 only with a required start image and Act-Two only with a character image; lengths, ratios, 720p, the 1000-character cap and the absence of sound are also page behaviour. The brief wins where the vendor product has more modes.
- **house**: the failure table combines those vendor constraints with the team's earlier practice; entries not stated above are working rules, not vendor facts.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `runway-gen4-turbo`
- Name: Runway Gen-4.5
- Status: active
- Differs: image to video. Start image required, end frame optional. 5 or 10 s; 16:9, 9:16, 1:1, 4:3, 3:4; 720p; no audio; prompt up to 1000 characters.
- Pick it for: giving a finished still a short, controlled move.
- Check: asked to "animate this" with no start image attached, a correct answer says first that this model needs a start image and offers to make one, and writes no scene description as if it could run from text.
- Checked: 2026-11-13 (page)

### `runway-act-two`
- Name: Runway Act-Two
- Status: active
- Differs: a character image plus a driving video; no prompt to speak of. 5 or 10 s; 16:9 and 9:16; 720p; no audio.
- Pick it for: an actor's performance on a character.
- Check: asked for "make my character say this with my expressions", a correct answer may pick this model, asks for or checks a front-facing character image and a steady driving video with the face visible, and does not write a motion prompt.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
