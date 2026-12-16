---
name: stvorio-video-kling
description: The Kling family (Kuaishou) in the Stvorio video generator - premium motion between a start and an end frame, motion transfer and voiced characters on Omni, up to 30 seconds with keyframes and always-on sound on 4.0, the one-continuous-take prompt in the order subject, action, expression, camera, environment, light, sound, typical failures and when to leave the family, with one version card per exact model id (4.0, 3.0 Omni, 3.0 Pro, 2.6 Pro, 2.5 Pro). Loaded when one of its models is active.
---

# Kling family (video)

## Tier 1 — how it works

### Best at

- Natural, premium motion, and a clean path from a start frame to an end frame.
- One clear action held well for the whole clip.
- On 3.0 Omni: motion transferred from a clip, many reference images, characters with their own voice.
- Sound made with the picture (not on 2.5 Pro).

### Weak at

- Structured briefs on this page. It interprets; it does not execute a shot list here. Headings and timecodes degrade the result.
- Long prompts. It degrades quietly past about 1000 characters, well under the field's cap.
- Several actions at once.

### How it reads a prompt

One continuous take, 2 to 4 tight sentences, about 50 to 90 words, under 900 characters. What to cover, in this order:

subject, action, how the expression changes, camera movement, how the environment moves, light, sound.

- One main action per clip, at most one supporting motion. Spell out the physical interaction ("her fingers close around the cup and lift it") instead of a style label.
- Start the first sentence with the first beat already happening; never open on background or mood.
- Use "starts with... then... finally..." for flow, and give the motion a defined end.
- Three to five context details at most.
- Explicit orientation helps: "from a side view to a top view".

Example: `A barista tilts a steel jug and pours milk into a cup, her eyes narrowing as the pattern forms. The camera pushes in slowly from chest height to the rim of the cup. Steam drifts through warm window light. Quiet cafe ambience, the soft hiss of milk.`

### Frames

- A start frame is where the clip begins. An end frame guides how it finishes. A last frame alone is not a mode.
- Both frames should share subject and setting, or the path between them turns into a morph.
- With both frames, the camera travels continuously from `#startFrame` to `#endFrame`; an angle change comes from arcing or orbiting at the same or a wider distance, never by tightening.
- A reference image guides the look without becoming the first frame.

### Sound and speech

On the models with audio, end with one short clause for sound ("natural ambient sound"). For speech, keep each speaker's name, exact words and delivery together: `Ana, calmly: "We leave at dawn."` Say so outright when there must be no dialogue.

### Elements and references

- Cite an Element as `@Name`. Do not give two Elements names where one is contained in the other, and do not use an Element's name as an ordinary word in the prompt.
- On Omni every attached `#ref` tag must be cited at the moment it applies; `#video1` describes the motion to transfer, not its look. The plain backdrop of an identity sheet is not the scene.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Generic, mushy output | prompt too long or structured | 2 to 4 sentences, no headings, under 900 characters |
| The action never finishes | no defined end | say where the motion ends |
| Morph between frames | frames differ in subject, scale or light | match the frames, or shorten the path |
| The subject walks into a head crop | "approach" read as the subject moving | static subject, slow camera push-in, no-crop clause |
| A reference had no effect on Omni | attached but never cited | cite its tag at its moment |
| No sound | Kling 2.5 Pro | switch to 2.6 Pro, 3.0 or 4.0 |
| Sound cannot be turned off | Kling 4.0 always makes sound | describe the sound wanted, or use Kling 2.5 Pro for silence |

### When to leave the family

- An ordered multi-shot sequence, or many references with a long take: SeeDance 2.5. Several shots with named cuts: LTX-2.5.
- A talking head from one photo and an audio file: OmniHuman or HeyGen.
- Editing a finished clip by instruction: Gemini Omni Flash.

### Where this comes from

- **vendor**: for the models up to 3.0, the subject, action, expression, camera, environment, light, sound structure, one main action, spelling out physical interaction, start and end frame behaviour with similar frames, speech written as speaker, words and delivery, Element naming rules, and the 3 to 15 s range of the 3.0 models. Checked against the vendor's own documentation on 2026-11-13. A public Kuaishou product or API document for the exact Kling 4.0 version was not found in the official-source review; the 4.0 card therefore rests on measured page behaviour, not on a guessed extension of 3.0.
- **page**: one take per render, durations, ratios, qualities, the 2200-character cap and reference budgets are this page's behaviour; the brief wins when it differs. The vendor also documents multi-shot prompts and a longer prompt limit for 3.0; this page sends one take and its own cap, so neither is used here.
- **house**: the word and character budgets, the first-beat rule, the camera travel between frames and the failure table come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `kling-4.5-preview`
- Name: Kling 4.5 Preview
- Status: active
- Differs: 3 to 45 seconds in one-second steps. Text to video or image to video with a first frame and optional last frame. Pick 480p for a draft or 1080p for a direct render. The provider supports a separately billed 1080p conversion for 14 days after the draft succeeds. Precision requires provider approval. Use only the controls the live Stvorio brief offers. Describe dialogue, music and sound effects in the prompt.
- Pick it for: a longer scene with successive story beats, or a quick lower-resolution draft.
- Check: asked for a 40-second draft from a first frame, a correct answer keeps Kling 4.5 Preview, chooses 40 seconds and 480p, and keeps the first frame.
- Checked: 2026-12-16 (vendor)
- Source: [Kling API](https://kling.ai/document-api/api/video/4-5-preview/image-to-video)

### `kling-4.0`
- Name: Kling 4.0
- Status: active
- Differs: Kling 4.0 on the Omni panel. 3 to 30 s in one pass, every second; 16:9, 9:16, 1:1, 21:9; 720p and 1080p. Sound is ALWAYS made; there is no sound switch. Besides a start and an end frame it takes up to 8 keyframes between them (cited as `#key1`...), up to 3 voices from Kling's voice library (`#voice1`...), reference images and Elements (`#ref1`...; at most 10 images with the frames counted in, and 7 Elements), and one video, either as a motion and style reference or as the clip to edit. Prompt up to 11000 characters. The family's short one-take form was learned on the earlier models; for a long clip add beats in order rather than headings, and cite only the tags the brief lists.
- Pick it for: anything over 15 s on Kling, a path through several keyframes, a character speaking with a library voice, editing a clip.
- Check: asked to "turn the sound off" while this model is active, a correct answer says Kling 4.0 always makes sound and has no switch, writes the wanted sound into the prompt (or "no dialogue, quiet room tone"), and offers Kling 2.5 Pro for a silent clip.
- Checked: 2026-11-13 (page)

### `kling-3.0-omni`
- Name: Kling 3.0 Omni
- Status: active
- Differs: 3 to 15 s, 16:9, 9:16 and 1:1. Element images plus reference images together at most 7 without a reference video, at most 4 with one. One reference video slot for motion or feature transfer. Elements can carry a bound voice.
- Pick it for: motion taken from a clip, a character with its own voice, several look references.
- Check: asked to "make her move like in this clip" with a reference video and an Element attached, a correct answer keeps this model, cites `@Name` once and `#video1` as the motion to follow, describes the motion and not the clip's look, and ends with a short sound clause.
- Checked: 2026-11-13 (vendor, page)

### `kling-3.0-pro`
- Name: Kling 3.0 Pro
- Status: active
- Differs: 3 to 15 s, every second. Adds 4:3 and 3:4. Audio available.
- Pick it for: start-to-end frame work with premium motion, a single strong action.
- Check: asked for "a slow move from this start frame to this end frame", a correct answer cites `#startFrame` in the first sentence and `#endFrame` in the last, describes one continuous camera path, and uses no shot headings or timecodes.
- Checked: 2026-11-13 (vendor, page)

### `kling-2.6-pro`
- Name: Kling 2.6 Pro
- Status: active
- Differs: 5 or 10 s only. 16:9, 9:16, 1:1. Audio available.
- Pick it for: nothing new; keep it when the person chose it.
- Check: asked for "7 seconds" while this model is active, a correct answer says this model offers 5 or 10 s, sets the nearer one in the duration control, and offers Kling 3.0 Pro for an exact 7.
- Checked: 2026-11-13 (page)

### `kling-2.5-pro`
- Name: Kling 2.5 Pro
- Status: active
- Differs: 5 or 10 s only. 16:9, 9:16, 1:1. NO audio.
- Pick it for: a silent frame-to-frame move when the person chose it.
- Check: asked to "add the sound of rain" while this model is active, a correct answer says this model makes no sound and offers Kling 3.0 Pro or the audio generator, without writing sound into the prompt.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
