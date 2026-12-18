---
name: stvorio-video-muse
description: Meta Muse Video 2 in the Stvorio video generator through fal - text, a first frame, reference images and voice/music, editing a clip, or continuing one.
---

# Muse family (video)

## Tier 1 — how it works

Describe the scene, action, camera motion, and desired sound or dialogue; put dialogue in quotes with the speaker. For a first-frame request, describe what changes after the supplied image.

The page picks the mode from what is attached, in this order: a first frame (then references are not used), one reference video with Continue on (the new clip starts at the clip's last frame: describe only what happens next), reference videos (the clip is edited: say what to change in #video1 and what to keep), reference images or voice/music clips (cite them as #image1, #audio1 by role), otherwise text alone. Elements join the reference images. Whole-clip changes (time of day, weather, outfits) edit best.

### Where this comes from

- [Text to video](https://fal.ai/models/meta/muse-video-2/text-to-video/api)
- [Image to video](https://fal.ai/models/meta/muse-video-2/image-to-video/api)
- [Reference to video](https://fal.ai/models/meta/muse-video-2/reference-to-video/api)
- [Video to video](https://fal.ai/models/meta/muse-video-2/video-to-video/api)
- [Continue video](https://fal.ai/models/meta/muse-video-2/continue-video/api)

## Version cards

### `muse-video-2`
- Name: Muse Video 2
- Status: active
- Differs: 720p with audio, 4–30 whole seconds, ratios 16:9, 9:16, 1:1, 4:3, 3:4, 21:9. Up to 20 reference images (elements count as images), 5 voice or music clips, 5 reference videos (each at least 4 s, 30 s together); a first frame excludes references. Every input video second is billed like an output second on top of the clip.
- Pick it for: scenes with sound and dialogue, casting people, products or places from several references, restyling or editing an existing clip, and continuing a clip.
- Check: asked to put the person from one picture into the place in another, a correct answer attaches both as reference images (no first frame), cites #image1 and #image2 by role, and prompts motion and sound.
- Checked: 2026-12-17 (vendor)

## Learned in use
_Nothing yet._
