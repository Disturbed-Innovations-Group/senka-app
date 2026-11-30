---
name: stvorio-video-ltx
description: The LTX family (Lightricks) in the Stvorio video generator - clips with native sound up to 4K in landscape, portrait and square, several connected shots with cuts inside one render, the flowing present-tense paragraph the family wants, how a cut is written, first and last frame, which lengths go with which quality and frame rate, typical failures and when to leave the family, with one version card per exact model id (LTX-2.5 Pro, LTX-2.5 Fast, and the retired LTX-2 pair). Loaded when an LTX model is active.
---

# LTX family (video)

## Tier 1 — how it works

### Best at

- Several connected shots in ONE render: it holds character, scene, light, style and voice across the cuts.
- Sound made with the picture: ambience, music, speech, singing.
- Up to 4K, in landscape, portrait and square.
- Long single clips at a low price (up to 20 s on Fast).
- Text only, a first frame, or a first and a last frame.

### Weak at

- Prompts written for another model. Tag syntax and shot lists carried over from Kling or SeeDance underperform; rewrite them as a flowing paragraph.
- On-screen text: short text is better than before, but exact spelling and consistency across frames are not guaranteed. Titles, labels and logos belong on a frame or in post.
- Chaotic physics: simpler, plausible motion is more reliable.
- Crowded frames and mixed light sources.
- Reference images beyond the frames: this page offers none.

### How it reads a prompt

One flowing paragraph in the present tense, about 4 to 8 sentences for a single take. Tell it as a small story from beginning to end, and cover:

1. **the shot**: scale and genre, in cinematography terms;
2. **the scene**: light, palette, surfaces, atmosphere; one coherent light logic;
3. **the action**: a natural sequence, where each sentence has a verb that DOES something (walks, turns, exhales, reaches). Appearance alone gives it nothing to animate;
4. **the character**: age, hair, clothes, distinguishing features; emotion through physical cues, not labels;
5. **the camera**: how and when it moves, and what is seen after the move;
6. **the sound**: ambience, music, speech or singing. Spoken lines go in quotation marks; name the language and accent when it matters.

Match the detail to the shot scale: a close-up needs more than a wide. Pace the action in the words themselves ("she pauses", "a beat of silence"); it does not stretch a moment you did not write.

Example: `A wide shot of a small harbour at dawn, pale gold light on wet rope and peeling paint. A fishing boat rocks at its mooring as an old man in a navy sweater steps aboard and coils a line. The camera cranes up slowly from the waterline until the whole bay is in frame. Water laps against the hull, a distant engine starts, gulls call overhead.`

### Several shots in one render

Write the whole scene as ONE chronological paragraph. No shot list, no numbered beats, no sluglines. At every cut:

1. name the transition in plain words: "A hard cut transitions to...", "The view cuts to a close-up of...", "The image dissolves into...";
2. re-establish the new shot: scale, angle, who is in frame, the light if it changed;
3. keep identity by repeating the same identifiers: "the woman in the red coat, earlier at the table, now...";
4. say what the sound does across the cut: "the piano score continues", "the dialogue drops; only wind remains".

Two to four shots work best. Give each a job (establish, detail, reaction). Keep the order chronological ("Initially...", "A moment later...").

Stay with a single take for unbroken camera motion, an intimate performance, or dialogue that must stay in sync in one framing.

### Frames

- A first frame: prefer one continuous take, written as the change from `#startFrame`, unless you describe a cut away from it on purpose.
- A last frame needs a first frame; alone it is not a mode. The two must share subject, scale and light.

### Lengths, quality and frame rate

Lengths go in steps of 2 s from 6 s. What is allowed depends on quality and frame rate; the brief's lists win. The long lengths (12 to 20 s) exist only on Fast, at 720p or 1080p, at 24 or 25 frames per second. Everything else stops at 10 s.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| Flat or confused result from a pasted prompt | another model's tags or shot list | rewrite as one flowing paragraph |
| The cut did not happen, or identity changed across it | the transition was not named, the subject not re-identified | name each cut, repeat the identifiers |
| 20 s is not offered | Pro, or 1440p/4K, or 48/50 fps | Fast at 720p or 1080p and 24 or 25 fps, or accept 10 s |
| Garbled words on screen | long on-screen text | a word or two, or put the text on the first frame |
| The last frame had no effect | no first frame | add a first frame too |
| Unwanted sound | sound left undescribed | describe the sound you want |

### When to leave the family

- Reference images, an Element as identity, or a reference clip for motion: SeeDance or Kling.
- Shorter than 6 s: Kling, SeeDance, Veo or Gemini Omni Flash.
- Editing a finished clip by instruction: Gemini Omni Flash.

### Where this comes from

- **vendor**: the six things a prompt covers, the single flowing present-tense paragraph of 4 to 8 sentences, verbs that carry action, emotion through physical cues, dialogue in quotation marks, pacing in the words, not pasting another model's prompt, how a multi-shot prompt is written and its two to four shots, when to stay single-shot, a single take from a first frame, the limits of on-screen text and complex physics, the formats, and the table of lengths by quality and frame rate. Checked against the vendor's own documentation on 2026-11-13.
- **page**: which lengths, qualities, ratios and frame rates are offered, first and last frame, the prompt length and the absence of reference images are this page's behaviour; the brief wins when it differs. The vendor also offers an automatic length and driving a clip from audio; this page does not.
- **house**: the failure table and the leave-the-family list are the team's own and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `ltx-2-5-pro`
- Name: LTX-2.5 Pro
- Status: active
- Differs: the higher-fidelity tier. 6, 8 or 10 s at every quality and frame rate; 720p, 1080p, 1440p and 4K; 16:9, 9:16, 1:1, 3:2, 2:3; 24, 25, 48 or 50 frames per second; prompt up to 5000 characters.
- Pick it for: a 4K clip, or a two-to-four-shot scene where fidelity matters.
- Check: asked for "three shots of her arriving, sitting down and answering the phone, in one clip", a correct answer keeps this model, writes one chronological paragraph that names each cut and repeats her identifiers, says what the sound does across the cuts, and uses no shot list or timecodes.
- Checked: 2026-11-13 (vendor, page)

### `ltx-2-5-fast`
- Name: LTX-2.5 Fast
- Status: active
- Differs: the quick, cheap tier with the same formats and qualities. Up to 20 s, but only at 720p or 1080p and 24 or 25 frames per second; at 1440p, 4K, 48 or 50 it stops at 10 s.
- Pick it for: a long, cheap take, and iterations before a Pro render.
- Check: asked for "a 20 second clip in 4K" while this model is active, a correct answer says 20 s exists only at 720p or 1080p, offers 20 s at 1080p or 10 s at 4K, and sets the chosen values in their controls, not in the prompt.
- Checked: 2026-11-13 (vendor, page)

### `ltx-2-pro`
- Name: LTX-2 Pro
- Status: retired
- Differs: replaced by LTX-2.5 Pro; the page maps this id to `ltx-2-5-pro`. Old clips may name it. Never set or recommend it.
- Checked: 2026-11-13 (page)

### `ltx-2-fast`
- Name: LTX-2 Fast
- Status: retired
- Differs: replaced by LTX-2.5 Fast; the page maps this id to `ltx-2-5-fast`. Old clips may name it. Never set or recommend it.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
