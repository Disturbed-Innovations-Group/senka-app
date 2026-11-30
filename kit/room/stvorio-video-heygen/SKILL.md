---
name: stvorio-video-heygen
description: The HeyGen family in the Stvorio video generator - a talking person made from one photo and either an audio file or a typed script, with no visual prompt, what makes a good photo, how script length becomes video length and cost, typical failures and when to leave the family, with one version card per exact model id (HeyGen Avatar IV, and Avatar III for saved avatars). Loaded when a HeyGen model is active.
---

# HeyGen family (video)

## Tier 1 — how it works

### Best at

- A presenter-style talking person from a single photo.
- Working from a typed script: no recorded audio is needed.
- More aspect ratios than the other avatar model, including 4:3 and 3:4.

### Weak at

- Anything described in words about the picture: there is no visual prompt. The audio or the script is the performance.
- Singing and strongly acted delivery: OmniHuman follows recorded audio more closely.
- Cost control on long scripts: length follows the text.

### How to set it up

There is no visual prompt field on Stvorio's HeyGen panel. The result follows the inputs:

- **The photo**: one person, clear, well lit, front-facing, the mouth visible.
- **Audio OR a script**: recorded speech, or a typed script of up to 5000 characters.

HeyGen's Avatar IV API also has `motion_prompt` and `expressiveness` for photo avatars and arbitrary images, but Stvorio does not expose those controls. Never imply that prose placed in the script field can steer body motion.

Length is estimated at about 3 words per second, so a 150-word script is about 50 s. A long script is a long and more expensive video: say the estimated length before the person generates. Write the script as it should be spoken: short sentences, numbers and abbreviations spelled the way they are said.

The seed control has no effect on this model.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| The video is far longer and dearer than expected | a long script | state the estimated length first; shorten |
| The script was cut | over 5000 characters | split into parts |
| Stiff or smeared mouth | the mouth is hidden, small or in shadow | a closer, front-facing, well-lit photo |
| Numbers or names read wrongly | written as symbols or abbreviations | spell them as spoken |

### When to leave the family

- Singing, or a performance that must follow recorded audio closely: OmniHuman.
- An actor's facial performance from a video: Runway Act-Two.
- A character that speaks inside a directed scene: Kling 3.0 Omni with a voiced Element.

### Where this comes from

- **vendor**: HeyGen's Avatar IV API supports photo avatars and arbitrary images plus `motion_prompt` and `expressiveness`; Avatar III is the older engine and its photo-avatar output tops out at 1080p. HeyGen's product guide gives the 5000-character photo-video script limit. Checked 2026-11-13: https://developers.heygen.com/avatar-iv, https://developers.heygen.com/avatar-iii, https://help.heygen.com/en/articles/11269603-heygen-avatar-iv-complete-guide
- **page**: Stvorio exposes a photo plus audio or script, but no `motion_prompt` or `expressiveness`; its ratios, qualities and engine availability are page behaviour. The brief wins where the wider vendor API differs.
- **house**: the photo advice, three-words-per-second estimate and failure fixes are working rules unless the page states them; the official API pages do not publish a failure catalogue.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `heygen-avatar-iv-photo`
- Name: HeyGen Avatar IV
- Status: active
- Differs: the engine every photo runs on. One photo plus audio or a script of up to 5000 characters; 9:16, 16:9, 1:1, 4:3, 3:4; 720p and 1080p; no visual prompt.
- Pick it for: a presenter reading a typed script.
- Check: asked to "have her read this 300-word text", a correct answer may pick this model, says the video will run about 100 s and cost accordingly, puts the text in the script and not in a prompt, and leaves generating to the person's click.
- Checked: 2026-11-13 (page)

### `heygen-avatar-iii-photo`
- Name: HeyGen Avatar III
- Status: active
- Differs: the cheaper, older engine, about a third of the price. Despite its id it is NOT for a photo: it can be chosen only when a SAVED avatar is the source. A clip driven by the person's own photo always runs on Avatar IV and is charged as IV.
- Pick it for: a long script on a saved avatar where price matters more than the newest motion.
- Check: asked to "use the cheaper engine" with a photo as the source, a correct answer says Avatar III works only with a saved avatar, that a photo always runs and is charged as Avatar IV, and changes nothing.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
