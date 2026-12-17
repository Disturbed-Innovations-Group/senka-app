---
name: stvorio-video-muse
description: Meta Muse Video 2 in the Stvorio video generator, with text and first-frame generation through fal.
---

# Muse family (video)

## Tier 1 — how it works

Describe the scene, action, camera motion, and desired sound or dialogue. For a first-frame request, describe what changes after the supplied image.

### Where this comes from

- [Text to video](https://fal.ai/models/meta/muse-video-2/text-to-video/api)
- [Image to video](https://fal.ai/models/meta/muse-video-2/image-to-video/api)

## Version cards

### `muse-video-2`
- Name: Muse Video 2
- Status: active
- Differs: generates at 720p with audio, from text or an optional first frame. Duration is 4–30 whole seconds. The documented ratios are 16:9, 9:16, 1:1, 4:3, 3:4, and 21:9. Fal bills per generated second.
- Pick it for: generating scenes with audio or animating a still with instructions about motion and camera.
- Check: asked for a seven-second clip from a still, a correct answer attaches it as the first frame, selects seven seconds at 720p, and prompts for motion and sound.
- Checked: 2026-12-17 (vendor)

## Learned in use
_Nothing yet._
