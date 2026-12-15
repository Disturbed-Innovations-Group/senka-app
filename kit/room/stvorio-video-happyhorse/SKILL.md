---
name: stvorio-video-happyhorse
description: The HappyHorse family (Alibaba) in the Stvorio video generator - its ways of working (text only, start frame, reference images, and on 1.0 a video edit), which input wins when several are set, sound on 1.1 and none on 1.0, how to prompt each way, typical failures and when to leave the family, with one version card per exact model id (HappyWan, HappyHorse 1.1, HappyHorse 1.0, and the hidden Standard variant). Loaded when a HappyHorse model is active.
---

# HappyHorse family (video)

## Tier 1 — how it works

### Best at

- Several ways in with one model: text only, a start frame, or up to 9 reference images.
- Lengths from 3 to 15 s, every second.
- On 1.1: sound made with the picture, and the widest choice of aspect ratios.
- On 1.0: changing an existing clip by description, with up to 5 images.

### Weak at

- End frames: start frame only.
- Mixing inputs: a start frame wins over reference images; they are not combined.
- Sound on 1.0: none. Video edit on 1.1: none. The two do not overlap, so the task picks the version.

### How it reads a prompt

It depends on the way in:

- **Text only, or reference images**: a full prompt is needed. One subject, one action, one camera move, concrete light. With references, cite each tag the brief lists and say what it gives.
- **Start frame**: the prompt can be short. Write the change from `#startFrame`: what moves and how the camera travels.
- **Video edit (1.0 only)**: describe what changes and what stays: "replace the red car with a white van; keep the street, the light and the camera move".

With sound on (1.1), say what should be heard, and name the spoken language when someone speaks.

Example (text only): `A golden retriever shakes water from its coat on a wooden jetty. The camera holds at the dog's eye level. Bright midday sun, droplets catching the light.`

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Reference images ignored | a start frame is also set | remove the start frame, or drop the references |
| The end frame had no effect | start frame only | remove it, or switch to a start-and-end model |
| The edit changed everything | only the new thing was described | say what stays as well |
| No sound | HappyHorse 1.0 | switch to HappyHorse 1.1 |
| Video edit is not offered | HappyHorse 1.1 | switch to HappyHorse 1.0 |

### When to leave the family

- A start and an end frame: HappyWan inside this family, or Kling, Veo 3.1, Luma or LTX-2.5.
- More than 9 reference images, or a reference clip for motion: SeeDance 2.5 or Kling.
- Several shots with cuts in one render: LTX-2.5 or SeeDance.

### Where this comes from

- **vendor**: Alibaba Cloud Model Studio lists the HappyHorse 1.1 text-to-video, image-to-video and reference-to-video endpoints, and the 1.0 versions of those modes plus video edit. Its model table confirms 3-15 s and the available 480p/720p/1080p tiers by version. Checked 2026-11-13: https://docs.modelstudio.console.alibabacloud.com/en/model-studio/video-generate-edit-model
- **vendor (HappyWan)**: the HappyWan API reference lists `happywan` and `happywan-prime`, the four ways in, frames exclusive with references, 2-45 s, 480p/720p/1080p, six ratios plus adaptive, audio on/off at the same price and a 25000-character prompt; the model page prices an input-video second like an output second. Checked 2026-12-11: https://docs.modelstudio.console.alibabacloud.com/en/model-studio/happywan-video-generation-api-reference
- **page**: the exact ways in, start frame winning over references, which version has sound, ratios, prompt cap and which variants Stvorio offers are page behaviour; the brief wins where it differs from the wider vendor API.
- **house**: the prompt forms and failure fixes are the team's working rules. The official model table does not publish a prompt formula or a failure catalogue, so do not present those parts as vendor guarantees.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `happywan`
- Name: HappyWan
- Status: active
- Differs: Alibaba's all-in-one successor of HappyHorse and Wan (standard tier). Four ways in, never mixed: text only; a start frame, an end frame or both (`#startFrame`, `#endFrame`); 1 to 9 reference images; or a source video to edit, with up to 9 images beside it. Frames and references are exclusive: with both set the page refuses the render, so ask which one the person wants. 2 to 45 s, every second; 480p, 720p and 1080p; 16:9, 9:16, 1:1, 4:3, 3:4, 21:9 (from frames, and in an edit, the clip follows the input's shape); sound on or off at the same price (`set_audio`); prompt up to 25000 characters. An edit keeps the clip's length and is billed for the clip twice (input and output), so a 10 s clip costs like 20 s.
- Prompt: with references, cite each tag and say what it gives. For an edit, say what changes and what stays. For frames, write the move from the first frame to the last.
- Pick it for: long takes up to 45 s, a start-and-end transition, or an edit with sound.
- Check: asked for "a 40 second shot from this first frame to this last frame" while this model is active, a correct answer sets 40 s and both frames, attaches no reference images, and does not switch models; asked to also add three reference pictures, it says frames and references cannot be combined on HappyWan and asks which to keep.
- Checked: 2026-12-11 (vendor, page)

### `happyhorse-1.1`
- Name: HappyHorse 1.1
- Status: active
- Differs: the newer version, with sound. Text, a start frame, or 1 to 9 reference images; NO video edit. 3 to 15 s; 480p, 720p and 1080p; 16:9, 9:16, 1:1, 4:3, 3:4, 5:4, 4:5, 21:9, 9:21 (from a start frame the clip follows the frame's shape); prompt up to 2500 characters.
- Pick it for: a HappyHorse clip that needs sound, an unusual format, or a cheap 480p pass.
- Check: asked to "replace the car in this clip with a van" while this model is active, a correct answer says 1.1 has no video edit, offers HappyHorse 1.0 for the edit, and does not write an edit prompt for 1.1.
- Checked: 2026-11-13 (page)

### `happyhorse-1.0-pro`
- Name: HappyHorse 1.0
- Status: active
- Differs: the earlier version, kept for video edit (a source clip plus up to 5 images). 3 to 15 s; 720p and 1080p; 16:9, 9:16, 1:1, 4:3, 3:4; start frame only; no sound; prompt up to 2500 characters.
- Pick it for: a described change to an existing clip.
- Check: asked to "use these three pictures as references" with a start frame also set, a correct answer says the start frame wins and the references would be dropped, and asks which the person wants before writing the prompt.
- Checked: 2026-11-13 (page)

### `happyhorse-1.0-std`
- Name: HappyHorse 1.0 Standard
- Status: hidden
- Differs: exists in the capability list but is not offered in the model picker. Never set or recommend it; older canvas results may name it.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
