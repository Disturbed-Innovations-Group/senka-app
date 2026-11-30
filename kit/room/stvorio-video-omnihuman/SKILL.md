---
name: stvorio-video-omnihuman
description: The OmniHuman family (ByteDance) in the Stvorio video generator - a talking or singing person made from one photo and one audio file, with no prompt, what makes a good photo and good audio, the 60 second limit, how long it takes, typical failures and when to leave the family, with the version card for OmniHuman 1.5. Loaded when an OmniHuman model is active.
---

# OmniHuman family (video)

## Tier 1 — how it works

### Best at

- A person speaking or singing, driven entirely by an audio file, from a single photo.

### Weak at

- Anything described in words: there is no prompt. The audio is the performance.
- Long audio: it must be shorter than 60 s, or the request is rejected.
- Speed: roughly four and a half minutes of waiting per 10 s of video, and one job at a time.
- Typed scripts: it needs recorded audio. For a script, HeyGen is the model.

### How to set it up

There is nothing to write. The result follows the inputs:

- **The photo**: one person, clear, well lit, front-facing, the mouth visible and unobstructed.
- **The audio**: clean speech or singing, no heavy background noise, under 60 s. The clip is as long as the audio.

Advise on those two. If the person has no audio yet, the audio generator can make the voice track first.

The seed control has an effect on this model.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Rejected | audio of 60 s or more | cut the audio into parts under 60 s |
| Stiff or smeared mouth | the mouth is hidden, small or in shadow | a closer, front-facing, well-lit photo |
| Lips drift off the words | noisy or musical backing under the speech | a clean voice track |
| A second job will not start | one job at a time | wait for the first to finish |

### When to leave the family

- A typed script instead of audio: HeyGen.
- An actor's facial performance from a video: Runway Act-Two.
- A character that speaks inside a directed scene: Kling 3.0 Omni with a voiced Element.

### Where this comes from

- **page**: photo plus audio, no prompt, the 60 s limit, one job at a time, the waiting time, ratios and qualities are this page's measured behaviour; the brief wins when it differs.
- **source gap**: a public ByteDance product or API document for the exact `omnihuman-1.5` model id was not found in the official-source review on 2026-11-13. Do not map research papers, provider wrappers or another OmniHuman version onto this card as if they were vendor documentation.
- **house**: the photo and audio advice and the failure table come from the team's earlier practice. Treat them as working rules, not vendor facts, until an official source for this exact version is available.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `omnihuman-1.5`
- Name: OmniHuman 1.5
- Status: active
- Differs: the only OmniHuman on the page. One photo plus audio under 60 s; 9:16, 16:9, 1:1; 720p and 1080p; no prompt.
- Pick it for: a singing or speaking portrait from recorded audio.
- Check: asked to "make this photo say my two-minute voice-over", a correct answer says the audio must be under 60 s, proposes cutting it into parts, checks that the photo is front-facing with the mouth visible, and writes no prompt.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
