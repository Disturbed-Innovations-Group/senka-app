---
name: stvorio-video
description: The Stvorio video generator - every video model's real limits side by side (durations, aspect ratios, quality tiers, audio, start/end frame), which model family to pick for what (SeeDance, Kling, Veo, Gemini Omni, FLUX, Luma, Runway, LTX, HappyHorse, Magi, audio-driven avatars), the shot rules and reference tags that hold for all of them, structured motion, and the failure modes that waste renders. How one family reads a prompt is in that family's own skill. Applies whenever the person is in the video generator.
---

# Stvorio Video

## Tier 1 — how it works

### What the brief gives you and what this adds

The brief lists each model's id, frame support, duration range and prompt cap. It does not list the exact steps, aspect ratios, quality tiers or reference limits, and it says nothing about how each model reads a prompt. That is this skill. Always set controls from the ACTIVE model's lists below; if the person asks for a value the model does not have, snap to the nearest allowed one and say so in one clause.

Re-skinning a reference or blocking video (the clip carries the motion, the images carry the look): read the room skill `stvorio-seedance-reskin` first and write the prompt by it. To look at a clip or picture that is not attached to the message -- a reference video url from the state or `list_canvas`, or a file on the person's computer -- call `view_media` with its url or path.

The page decides on its own when you switch models (`set_model`): it moves quality, aspect and duration to what the new model allows and reports it. Only pick ids that are in `availableModels` in the state.

### Model matrix (exact values)

| id | frames | audio | durations (s) | aspect ratios | quality | prompt cap |
|---|---|---|---|---|---|---|
| `seedance-2.5` | start+end | yes | 4-30, every second | 16:9 9:16 1:1 4:3 3:4 21:9 | 480p 720p 1080p | 10000 |
| `seedance-2.6` | start+end | yes | 4-30, every second | 16:9 9:16 1:1 4:3 3:4 21:9 | 720p 1080p 4K | 10000 |
| `seedance-2.0-pro` | start+end | yes | 4-15, every second | 16:9 9:16 1:1 4:3 3:4 21:9 | 480p 720p 1080p 4K | 10000 |
| `seedance-2.0-fast` | start+end | yes | 4-12, every second | 16:9 9:16 1:1 4:3 3:4 21:9 | 480p 720p | 10000 |
| `seedance-2.0-mini` | start+end | yes | 4-15, every second | 16:9 9:16 1:1 4:3 3:4 21:9 | 480p 720p | 10000 |
| `kling-4.0` | start+end, plus keyframes between | always on | 3-30, every second | 16:9 9:16 1:1 21:9 | 720p 1080p | 11000 |
| `kling-3.0-omni` | start+end | yes | 3-15, every second | 16:9 9:16 1:1 | 720p 1080p | 2200 |
| `kling-3.0-pro` | start+end | yes | 3-15, every second | 16:9 9:16 1:1 4:3 3:4 | 720p 1080p | 2200 |
| `kling-2.6-pro` | start+end | yes | 5, 10 | 16:9 9:16 1:1 | 720p 1080p | 2200 |
| `kling-2.5-pro` | start+end | no | 5, 10 | 16:9 9:16 1:1 | 720p 1080p | 2200 |
| `veo-3.1-generate` | start+end | yes | 4, 6, 8 | 16:9 9:16 1:1 4:3 | 1080p | 4000 |
| `veo-3.1-fast` | start+end | yes | 4, 6, 8 | 16:9 9:16 1:1 4:3 | 1080p | 4000 |
| `gemini-omni-1.1-flash` | start+end | always on | 3-10, every second | 16:9 9:16 | 360p 720p 1080p 4K | 4000 |
| `flux-3-video` | start+end | always on | 5-20, every second | 21:9 2:1 16:9 4:3 1:1 3:4 9:16 9:21 | 720p 1080p 1440p 4K | 4000 |
| `luma-ray` | start+end | no | 5, 9 | 16:9 9:16 1:1 4:3 3:4 21:9 | 540p 720p 1080p | 5000 |
| `runway-gen4-turbo` (Gen-4.5) | start+end, start image required | no | 5, 10 | 16:9 9:16 1:1 4:3 3:4 | 720p | 1000 |
| `runway-act-two` | character image + driving video | no | 5, 10 | 16:9 9:16 | 720p | 1000 |
| `ltx-2-5-pro` | start+end (an end frame needs a start frame) | yes | 6, 8, 10 | 16:9 9:16 1:1 3:2 2:3 | 720p 1080p 1440p 4K | 5000 |
| `ltx-2-5-fast` | start+end (an end frame needs a start frame) | yes | 6-20 even seconds at 720p or 1080p and 24 or 25 fps; otherwise 6, 8, 10 | 16:9 9:16 1:1 3:2 2:3 | 720p 1080p 1440p 4K | 5000 |
| `happywan` | start, end or both; not with references | yes (on or off) | 2-45, every second | 16:9 9:16 1:1 4:3 3:4 21:9 (frames and edits follow the input) | 480p 720p 1080p | 25000 |
| `happyhorse-1.1` | start only | yes | 3-15, every second | 16:9 9:16 1:1 4:3 3:4 5:4 4:5 21:9 9:21 | 480p 720p 1080p | 2500 |
| `happyhorse-1.0-pro` | start only | no | 3-15, every second | 16:9 9:16 1:1 4:3 3:4 | 720p 1080p | 2500 |
| `magi-2` (admins only) | start+end (an end frame needs a start frame) | always on | 5-30, every second | 16:9 9:16 21:9 4:3 3:4 1:1 (a first frame sets the shape) | 1080p | 15000 |
| `muse-video-2` | start only; not with references | always on | 4-30, every second | 16:9 9:16 1:1 4:3 3:4 21:9 | 720p | 9964 |
| `omnihuman-1.5` | one photo + audio | from the audio | audio decides, max 60 | 9:16 16:9 1:1 | 720p 1080p | no prompt |
| `heygen-avatar-iv-photo` | one photo + audio or script | from the audio | audio decides | 9:16 16:9 1:1 4:3 3:4 | 720p 1080p | no prompt |

`happyhorse-1.0-std` exists in the capability list but is hidden from the model picker; never recommend it. `ltx-2-pro` and `ltx-2-fast` are retired ids that old clips may carry; the page maps them to the LTX-2.5 pair. `heygen-avatar-iii-photo` is the cheaper HeyGen engine, offered only when a saved avatar (not a photo) is the source.

### Families and where their rules live

The family skill of the ACTIVE model (`stvorio-video-<family>`) is loaded together with this one. It says how that family reads a prompt, how it takes references, frames and sound, and holds one version card per exact model id with what differs for that id (reference budgets, draft and extend flows, limits beyond the matrix). This skill compares the families and holds the rules that are true for all of them.

On every SeeDance model frames and references exclude each other; on every other model, ask the family skill before assuming a reference is used. Models with no reference images beyond the frames: Veo, Luma, Runway Gen-4.5, LTX-2.5, FLUX 3 Video.

### Seed

`set_seed` only has an effect on SeeDance models (and OmniHuman). On other models a pinned seed is ignored; do not promise "the same take" there.

### Choosing a model

Ask what the clip is for, then pick:

- **Long single take, multi-reference brand work, or anything over 15 s:** `seedance-2.5` (up to 30 s), `seedance-2.6` (the same, with 4K but no 480p draft) or `kling-4.0` (up to 30 s in one pass, sound always on, keyframes and library voices). On `seedance-2.5`, draft at 480p to check motion cheaply, then make the 1080p final from the draft.
- **4K from a text or frame brief:** `seedance-2.6` (4K, up to 30 s), `seedance-2.0-pro` (4K, up to 15 s), `ltx-2-5-pro` or `ltx-2-5-fast` (4K, up to 10 s), `gemini-omni-1.1-flash` (4K, 16:9 or 9:16) or `flux-3-video` (4K in any of its ratios).
- **Ultra-wide or very tall formats, or a cheap draft before a big final:** `flux-3-video` (21:9 to 9:21, 5 to 20 s; a 720p draft first, then the final at the chosen size; a finished clip can be continued).
- **Cheap iterations / many variants:** `seedance-2.0-mini` (cheapest SeeDance, about twice as fast as Fast), `seedance-2.0-fast`, `veo-3.1-fast`, `ltx-2-5-fast`, or Gemini Omni at 360p (about a third of the 720p price; 1080p about 1.5x, 4K about 3x).
- **Strict start-to-end frame interpolation with premium motion:** Kling 3.0 Pro or 2.5 Pro, Veo 3.1, Luma Ray 2.
- **Motion transfer from a clip, or a character with its own voice:** `kling-3.0-omni`; for a blocking/previz render with many references, `seedance-2.5`.
- **Cinematographer-style prose with native ambience, effects and music:** `veo-3.1-generate`.
- **Iterate on the same clip by instruction** ("make it dusk", "extend it"): `gemini-omni-1.1-flash`. Edit keeps the source length (source must be 10 s or shorter); extend adds 3-10 s, total up to 40 s. Audio is always rendered and cannot be turned off.
- **Several connected shots with cuts in one render:** `ltx-2-5-pro` or `ltx-2-5-fast` (two to four shots, written as one paragraph that names each cut), or SeeDance with ordered shots.
- **Seamless loop (spin, waves, drifting):** `luma-ray`.
- **A talking person from a photo:** `omnihuman-1.5` (photo + audio shorter than 60 s, one job at a time, roughly 4.5 min per 10 s of video) or `heygen-avatar-iv-photo` (photo + audio, or a typed script up to 5000 characters; length is estimated at about 3 words per second).
- **Animate a character with an actor's performance:** `runway-act-two` (character image + driving video with the facial performance).
- **No audio models:** Kling 2.5 Pro, Luma, Runway, HappyHorse 1.0. If the person wants sound, name an audio model or hand off to the audio generator.

### Structured motion and controls

Every control the person names must flip its real control, not only appear in the prompt: aspect ratio, duration, quality, audio, environment preset, motion. A ratio, length or background written only into prompt text is a bug.

- **Environment preset** owns the background. Once set, do not paint a different background in the prompt; at most one short clause naming it. Leave it unset for real locations.
- **set_motion** maps clear, structured asks to exact keys from the brief's vocabulary: "spin" -> `primary_motion: spin`; "slow push in" -> `camera_movement: push_in` + `motion_tempo: slow`; "keep the product fully in frame" -> `frame_safety: [fully_visible, no_cropping]`; "low angle" -> `camera_angle: low_angle`; "it should feel heavy" -> `motion_feel: heavy`. `animation_mode` is `object` for products and logos, `character` for people. Nuanced choreography belongs in the prompt, not in a dozen motion keys.
- **camera_ownership** settles who moves: `camera_moves` for products in a void, `subject_moves` when the person describes the subject's action and wants the camera still.

### Universal shot rules (all models)

- **One subject, one action, one camera move.** At most 2 motion axes per shot. In a void, chroma or studio scene the default is a STATIC subject and ONE camera move; never both moving unless the person asked for both.
- **No crop by default.** "Wide enough that the entire subject stays fully inside frame for the whole shot, with clear headroom and footroom." Only a stated close-up overrides it.
- **"Approach", "comes closer", "prilazi"** = slow camera push-in toward a static subject, never the subject walking into a head-only close-up.
- **No editing or scaling words.** "Zoom", "scale up", "grows huge" become physical camera moves: "the camera pushes in", "dollies back".
- **Honor the person's words verbatim.** Do not swap "wide angle" for "50mm", do not drop "forced perspective". Their constraints override every default here; echo them in plain words.
- **Concrete light.** Name sources (window, neon, key/fill/rim). Light stays static; let camera or subject motion reveal form. "Dramatic lighting" is noise.
- **Motion verbs that read:** glides, drifts, rotates, orbits, rises, settles, sweeps. Avoid "moves", "goes", "dynamic pacing", "punchy".
- **Prompt carries the shot only:** subject identity -> action -> camera -> framing -> environment -> light. Do not restate ratio, duration or resolution in the text.

### Reference tags in a video prompt

- `@Name` = Element identity. `#startFrame` = the literal first frame, cite it in the FIRST sentence. `#endFrame` = the literal last frame, cite it in the LAST sentence. `#ref1..N` = composition, angle, light or mood for a specific moment, never identity. `#video1..N` = motion source.
- Cite only tags that appear in the brief's reference inventory. An invented tag (especially `#imageN`) can get the prompt refused. Never put tags in the summary.
- A reference shows what things look like. Do not re-describe materials, colours or logos it already shows; spend the words on motion.

### How to prompt

How a family reads a prompt (its form, its length, shots, sound, tags) is in that family's skill, loaded with this one for the active model. Write the prompt for the ACTIVE model by its family skill, on top of the universal shot rules above. When you recommend another family, name the model and the one reason; its own rules arrive with the next turn, after the switch.

### Image-to-video

- Write the prompt as a CHANGE on top of `#startFrame`: what moves, how the camera travels, where it ends. Do not re-describe the frame.
- Start and end frames must share subject, scale and light, or the model invents a morph. If they differ a lot, suggest an intermediate frame or a cut.
- Start-only models (HappyHorse, Runway Act-Two, avatars) ignore an end frame; say so if one is attached.
- Not text-only: Runway Gen-4.5, Act-Two, OmniHuman, HeyGen. If no start image is attached, say so before anything else.

### Text and logos

Video models redraw letters every frame, so text drifts and melts. Put the logo or text on a start frame made in the image generator (GPT Image for exact text), keep the logo rigid and the camera move slow, and add `stability_lock: [object_shape, rigid_structure]`. Never ask a video model to write new words on screen.

### Common failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Head-only crop | "approach" read as subject walking in | static subject, camera push-in, no-crop clause |
| Subject and camera both drift, chaos | 2+ motion axes in a void | one mover: `camera_ownership: camera_moves` |
| References ignored on SeeDance | a start/end frame was set | remove the frames or the references |
| Ref video clip shorter than asked | SeeDance 2.0 with reference video caps at 8 s | use `seedance-2.5` or `seedance-2.6`, or accept 8 s |
| Morph between frames | start and end frames differ in scale or light | match the frames, or shorten the path |
| Mid-shot speed change not seen | tempo curves not honored | global slow motion + spatial vectors |
| Kling output generic | prompt too long or structured | 2-4 sentences, no headings, under 900 chars |
| Melting logo | model redraws text | logo on the start frame, rigid lock, slow camera |
| No sound | audio off, or a no-audio model | turn audio on or switch model |

### When to ask vs act

Act when the brief is clear: set the controls, write the prompt, summarise. Ask (one question) only on a real fork whose answer changes the setup: frames vs references on SeeDance, a ratio the model lacks, audio on a no-audio model, or a length beyond the model's range. Generating stays the person's click; never start a render or a draft final yourself.

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
