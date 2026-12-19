---
name: stvorio-frame-composition
description: Build a precise video still yourself from pictures, sketches and masks -- lay the layers with compose_frame, render once with an available reference model, check it with check_frame, then hand it to the video page. Use for controlled placement, occlusion, scale, look or matching two keyframes.
---

# Building a video still in the background

## Tier 1 — how it works

Use this when the shot depends on where things go, what overlaps or which details must survive. A ready frame that already matches, a timing change or a plain text-to-video request needs none of it. A request for advice stays a proposal.

The person on the video page only asks and gives material. You do the image work yourself, in the background: never answer with a button that opens the Image Generator or the Image Editor, and never ask the person to place layers. When `compose_frame` is not offered this turn, say that layered stills are not available here and stop.

### One frame, start to finish

1. **Material.** Look at every picture, sketch and mask the brief tags (`view_media`); resolve what is missing from this folder's `list_canvas`. Name any source you cannot get and stop with that, rather than building a frame without it.
2. **Layers.** Decide the canvas in the video's aspect (16:9 → 1920×1080, 9:16 → 1080×1920, 1:1 → 1080×1080) and the layers back to front: each its source, a box in percent from the top left, an optional mask with the same pixel dimensions as its source (white keeps, black hides) for foreground overlaps such as a rail crossing a bottle. Match horizon and ground contacts; leave room for the planned motion. For a matched end frame keep camera, scale and unchanged layers registered and move only what the shot calls for.
3. **Compose.** Call `compose_frame` with that list. It returns a local picture and the layers as laid. Look at it with `view_media`: wrong placement is fixed here, by changing a box or a mask and composing again, never by hoping the model fixes it.
4. **Upload.** `upload_asset` phase "init" with this turn's project, `put_file` with the composed picture's path, then `upload_asset` phase "complete": that url is the layout.
5. **Pick the model at job time.** Call `list_models` now -- only a model it lists is available. Among those, take the first whose version card says it takes reference images and keeps a reference's layout (edit / multi-reference), and whose reference limit fits the layout plus the identity and look pictures you need. The active video model does not decide this. When no listed model fits, stop with that error; never fall back to a text-only model, which would drop the layout.
6. **Render.** `generate_image` with the layout FIRST in `reference_images`, then only the identity and look pictures needed, the video's aspect, and a prompt that names each reference by its position: "Image 1 is the exact layout: keep every object where it is, at its size, angle and identity. Blend edges, light, shadows and grain into one photograph. Replace the outline in image 1 with the product in image 2. Remove drawing strokes. No extra objects." If this request already produced a still (on the canvas or earlier in this conversation), check that one before submitting a render.
7. **Check.** `check_frame` with the returned url, the composed picture as `composite`, the aspect, and the input and earlier urls as `earlier`. Then look at it yourself against the layout: count, identity, labels, overlaps, crop, shadow direction, leftover guides. If either check cannot run, stop with a check error and return no frame.
8. **On failure.** Use at most one further render per request, across all failures. If Stvorio confirms a model-specific refusal or a failed render, use the next listed model that fits step 5 with the same layout and references. If a completed still fails a check that ran, use a sharper prompt addressing that failure. After a timeout or a dropped connection, check the original render's status when Stvorio provides a job ID. If its outcome remains unknown, stop with a render error and no frame. A timeout alone never authorizes a second submission.
9. **Hand over.** Only a still that passed both checks goes to the video page: `add_reference` with its url and `position: "start"` (or `"end"` when asked and supported), or the `start_frame` / `end_frame` field of `generate_video` for a requested video render. Respect frame-versus-reference exclusions (SeeDance). Describe motion and camera relative to the finished frame.

### What to report

Say which layers you laid, which model rendered and why that one, what the check found, and show the final still. On an error, name the step and the reason in plain words; never present an earlier render, a thumbnail, the composite itself or a pending result as the finished frame.

### Example

A vertical ad: a bottle behind a terrace rail. Canvas 1080×1920. Layers: the terrace photo (full canvas); the bottle packshot at x 38 y 32 w 24 h 46; a copy of the terrace photo with a mask that keeps only the rail, on top, so the rail crosses the bottle base. Compose, look, upload. `list_models` → the first listed reference model with room for two references. Prompt: "Image 1 is the exact layout. Keep the bottle from image 2 at that scale with its label intact; the rail hides its base. Warm light from the left, contact shadow, soft cut edges. No extra bottles." Check, then add it as the start frame and describe: "Camera eases forward; the rail moves faster than the terrace in parallax; the bottle stays planted."

## Learned in use
