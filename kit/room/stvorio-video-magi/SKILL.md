---
name: stvorio-video-magi
description: The Magi family (Sand AI, served through Atlas Cloud) in the Stvorio video generator - long single takes of 5 to 30 seconds, always 1080p with native sound, from text, from a first frame with an optional last frame, or from references (up to 10 images, 5 clips, 5 audio), how a prompt should cover subject, motion, camera and sound, typical failures and when to leave the family, with one version card per exact model id (Magi-2). Loaded when a Magi model is active.
---

# Magi family (video)

## Tier 1 — how it works

### Best at

- Long single takes: any whole second from 5 to 30 s in one render.
- Sound made with the picture: ambience, effects, music; it is always on and cannot be switched off.
- Text only, a first frame with an optional last frame, or references: up to 10 images, 5 video clips and 5 audio clips (each clip 2 to 30 s, together at most 30 s).
- Six shapes from text: 16:9, 9:16, 21:9, 4:3, 3:4, 1:1.

### Weak at

- Resolution choice: there is none. Every clip is 1080p; a cheap low-resolution preview does not exist.
- Speed: a 5 s clip took about two minutes on the first measured render; long clips take longer.
- Frames and references together: the model takes one or the other. When both are set the page sends the frame only and tells the user the references were not used.
- Elements: an Element goes in as its reference sheet image, counted inside the 10 images; there is no separate identity slot.

### How it reads a prompt

One plain paragraph that covers four things, in the order they happen:

1. **the subject**: who or what, how it looks, where it is;
2. **the motion**: what happens from the first second to the last, with verbs that do something;
3. **the camera**: the framing and how and when it moves;
4. **the sound**: ambience, effects, music, or "no music" when you want none.

Up to 15,000 characters are accepted, but a long take needs a clear order of events more than many words. For 20 to 30 s, write the beats in time order ("at first…", "then…", "by the end…") so the take has somewhere to go.

Example: `At blue hour a red fox pauses on a fallen birch in a misty forest, then trots toward the camera. Slow dolly-in. Natural forest ambience, no music.`

### Frames

- A first frame makes the clip continue from that image; write the change from `#startFrame`, not a description of it.
- A last frame needs a first frame; alone it is not a mode. The two should share subject, scale and light.
- With a first frame the output follows the image's shape; the aspect ratio control does not apply.

### References

- References are a separate mode from frames: remove the first frame to use them.
- Name what each reference is for in words, in the order they sit in the panel: "the woman from the first reference image", "matching the camera movement of the reference video", "the voice from the reference audio".
- A reference clip lends motion, camera or scene; a reference audio lends a voice or a sound.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| A long take drifts or repeats | no order of events for the length chosen | write the beats in time order, or pick a shorter length |
| Unwanted music | sound left undescribed | name the sound you want, and say "no music" |
| The last frame had no effect | no first frame | add a first frame too |
| Asked for 720p or 4K | the model has only 1080p | keep 1080p, or leave the family |
| Asked for 3 or 4 s | the shortest clip is 5 s | 5 s, or leave the family |
| References had no effect | a first frame was also set | remove the frame to use the references |
| Refused: too many references | more than 10 images (Elements included), 5 clips or 5 audio | remove some |

### When to leave the family

- A first frame AND references in one render: Kling 4.0 or Gemini Omni Flash (they take both).
- More than 10 reference images: SeeDance 2.5 (30).
- 4K: SeeDance 2.0 Pro, LTX-2.5, Gemini Omni Flash or FLUX 3 Video.
- Shorter than 5 s: Kling, SeeDance, Veo or Gemini Omni Flash.
- A cheap preview before the final: SeeDance 2.5 draft.
- Editing a finished clip by instruction: Gemini Omni Flash.

### Where this comes from

- **vendor**: the three modes, 5 to 30 s, the six aspect ratios, image-to-video without an aspect ratio, the prompt limit of 15,000 characters, the "subject, motion, camera and sound" prompt and the fox example are from the Atlas Cloud model pages for sand-ai/magi-2 (text, image and reference to video), read on 2026-12-07.
- **measured**: one 5 s text-to-video render on 2026-12-07 came back as 1920x1080, 25 fps, with sound, after 114 s.
- **page**: text, first/last frame and references (the SeeDance reference panel: images, clips, audio, Elements as sheet images) are offered since 2026-12-08; a frame beside references sends the frame only and says so; the model is shown to platform admins only until the provider account is topped up.
- **house**: the failure table and the leave-the-family list are the team's own and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `magi-2`
- Name: Magi-2
- Status: active
- Differs: the only Magi model. 5 to 30 s in whole seconds; 16:9, 9:16, 21:9, 4:3, 3:4, 1:1 from text or references; 1080p only; sound always on; prompt up to 15,000 characters; references 10 images, 5 clips, 5 audio. Shown to platform admins only for now.
- Pick it for: one unbroken take longer than 15 s with sound, from text, a first frame, or references.
- Check: asked for "a 25 second take of a train crossing a snowy valley, in 4K", a correct answer keeps this model at 25 s, says Magi-2 renders only 1080p and offers another family for 4K, writes the beats of the take in time order with the sound named, and sets the length in its control, not in the prompt.
- Checked: 2026-12-08 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
