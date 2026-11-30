---
name: stvorio-video-flux
description: The FLUX video family (Black Forest Labs) in the Stvorio video generator - text or keyframes to video with sound on every clip, the cheap 720p draft that is then made final at a chosen size, continuing a finished clip, the widest choice of aspect ratios, how to prompt it, typical failures and when to leave the family, with the version card for FLUX 3 Video. Loaded when a FLUX video model is active.
---

# FLUX video family (video)

## Tier 1 — how it works

### Best at

- A draft-then-final workflow: try the idea at 720p for about a sixth of the price, then make the one you keep final at the size you choose.
- Continuing a finished clip from its last frames.
- Format range: from ultra-wide 21:9 to tall 9:21, and up to 4K.
- Lengths between 5 and 20 s, with sound on every clip.
- Text only, a start frame, or a start and an end frame.

### Weak at

- Silence: on this page audio is always on and cannot be switched off (the price already includes it).
- Reference images beyond the frames: this page offers none.
- Short clips: nothing under 5 s.
- Exclusions: like the Flux image models, describe what is there instead of what is not.

### How it reads a prompt

Put what matters first: the subject, then what it does, then style, then context. Write plain prose with one subject, one action and one camera move, and say what should be heard, since sound is always made.

Example: `A glass teapot on a dark oak table fills with amber tea, leaves unfurling as steam rises. The camera circles slowly at table height. Soft side light through linen curtains. Water pouring, a quiet room.`

Describe the positive state: "an empty table" rather than "no cups".

### Draft, final, continue

- **Draft**: renders at 720p. Use it to judge motion and timing cheaply.
- **Make final**: on the draft's card. It reproduces the same generation at the size chosen then; pick the delivery size at that step, not in the prompt. Nothing else is rewritten.
- **Continue**: right-click a finished clip and choose Continue with FLUX. It carries on from the clip's last frames by 5 to 15 s, keeping motion, framing and scene logic. Write only what happens NEXT.

These are the person's clicks. Say where the button is; never start a render.

### Frames

A start frame sets the opening; a start and an end frame pin both ends and the model makes the motion between them. Write the prompt as the change from `#startFrame`, and cite `#endFrame` in the last sentence. The two frames must share subject, scale and light.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Unwanted music or voices | sound left undescribed | describe the sound; it cannot be switched off |
| The continuation restarts the scene | the whole scene was re-described | write only what happens next |
| The final differs from what was wanted | the prompt was changed after the draft | the final repeats the draft; make a new draft to change it |
| A 3 s clip asked | 5 s minimum | set 5 s and say so |
| The excluded thing appears | negative phrasing | describe the positive state |

### When to leave the family

- Reference images, a reference clip, or an Element as identity: SeeDance or Kling 3.0 Omni.
- A clip under 5 s: Kling 3.0, Gemini Omni Flash or SeeDance.
- A silent clip: Kling 2.5 Pro, Luma, Runway or HappyHorse 1.0.

### Where this comes from

- **vendor**: lengths of 5 to 20 whole seconds, sound made in the same generation, a start frame or start and end frames, the draft that is then enhanced to the delivery size while reproducing the generation, continuing a clip from its final frames, and positive phrasing with the important part first (from the vendor's image guidance). Checked against the vendor's own documentation on 2026-11-13. No vendor guide written specifically for prompting this video model was found.
- **page**: audio always on, the 720p draft and Make final, Continue by 5 to 15 s, ratios, qualities and prompt length are this page's behaviour; the brief wins when it differs.
- **house**: the one-subject, one-action, one-camera-move form and the failure table follow the team's practice on the other video models and are not vendor-confirmed for this one.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `flux-3-video`
- Name: FLUX 3 Video
- Status: active
- Differs: the only FLUX video model on the page. 5 to 20 s, every second; 21:9, 2:1, 16:9, 4:3, 1:1, 3:4, 9:16, 9:21; 720p, 1080p, 1440p and 4K (1440p is priced separately); prompt up to 4000 characters.
- Pick it for: an ultra-wide or very tall format, a cheap draft before a 4K final, carrying a finished clip further.
- Check: asked for "a 12 second ultra-wide shot, cheap first, then the good version", a correct answer keeps this model, sets 12 s and 21:9 in their controls, describes the sound, proposes a draft, and says the final is made with Make final on the draft's card at the size chosen then.
- Checked: 2026-11-13 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
