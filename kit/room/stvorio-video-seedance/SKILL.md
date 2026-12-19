---
name: stvorio-video-seedance
description: The SeeDance family (ByteDance) in the Stvorio video generator - multi-reference brand work, long takes and native sound, the subject-action-scene-light-camera-style-constraints prompt, ordered shots without forced timings, how references and people are best supplied, sound notation, typical failures and when to leave the family, with one version card per exact model id (2.6, 2.5, 2.0 Pro, 2.0 Fast, 2.0 Mini). Loaded when one of its models is active.
---

# SeeDance family (video)

## Tier 1 — how it works

### Best at

- Work built from references: a look from images, motion or camera from a clip, a voice or mood from audio.
- Sound and picture generated together.
- Long single takes and multi-shot sequences (longest on 2.5 and 2.6).
- Tight, plain, ordered instructions: it executes a brief more than it interprets one.

### Weak at

- Exact per-shot timings. Asking for "0-3 s, 3-6 s" is unstable and can break the result.
- Explosive motion: sprints, big jumps, violent rolls.
- Tempo curves inside one shot ("fast in, slow past, fast out") are not honoured.
- Mixing frames with references: on this page a start or end frame drops every reference for that render.
- Real people's faces in references may be refused by the vendor.

### How it reads a prompt

Treat it as a set of engineering instructions, not ad copy. The order:

precise subject, action detail, scene, light and colour, camera, visual style, quality, constraints.

First lock WHO does WHAT, then where and in what mood, then how it is filmed, and tighten with style and constraints at the end. Default form: one short paragraph, about 40 to 80 words. Keep it under 2000 characters even though the field takes 10000; decoration dilutes motion.

**Action.** Name the body part and quantify it: amplitude, speed, force ("slowly raises a hand", "turns the head quickly", "pushes off hard"). Prefer slow, continuous, small motions. Write how one motion flows into the next ("carried by the turn, the arm rises"). Show emotion through the body, not a label: "shoulders trembling, eyes reddening" instead of "very sad".

**Camera.** Standard terms are understood: medium shot, close-up, wide, slow push-in, smooth lateral move, locked-off. ONE camera move per shot; asking for push, pull, pan and track together makes the picture unstable.

**Speed.** Use a global "in fluid slow motion" plus spatial vectors that imply speed: "glides forward from the deep distance toward the lens, passes the camera at close range, continues away into the far distance". Words it takes literally: slow motion, fluid, gliding, drifting, swift, rapid, snappy. "Comes back" reads as an exit; for a real reversal write "then turns and moves back the way it came".

**Constraints.** Stating them helps: "keep it free of subtitles", "do not generate a logo", "do not generate a watermark". They lower the chance, they do not remove it. Stray subtitles are rarer in landscape than in portrait.

### Several shots

Split a longer piece into shots in story order, labelled `Shot 1`, `Shot 2`, `Shot 3`. For each: the camera or the cut, the subject's action and expression, the change of place, the sound. Do NOT give each shot a duration; let the story set the pace. Use the single paragraph unless the person wants cuts or a sequence.

Example:
`Shot 1: side view in a narrow street, the man starts to run slowly, breathing hard. Shot 2: he knocks over a fruit stall, the camera whips to a close-up of his startled face. Shot 3: he climbs a low wall and is gone; the camera pulls back slowly and holds on the empty street.`

One continuous scene (a long conversation, one path) is a single long take. A turn in the story or fast, complex action is better made as separate clips and cut together.

### References

- Cite only the tags the brief lists: `@Name` for an Element, `#ref` tags for images, `#video` tags for clips. The page maps them; the vendor's own numbering is not used here.
- Say what each reference gives, and what it must not give: `the motion and camera of #video1, not its setting`.
- The most important reference goes earliest in the prompt.
- Four or five assets with clear jobs (who, where, how it moves, how it sounds) beat a full budget; too many and the model cannot rank them.
- A person: a clean face close-up plus one full-body picture works best. A multi-view sheet of the same person can be read as several people and produce doubles. If two identical people appear, that is the cause.
- A realistic reference with a stylised goal drifts back to realism: name the style outright ("2D anime style").
- Frames and references exclude each other. If a start or end frame is set, tell the person to choose.

### Sound and on-screen words

With audio on, mark what is heard: music in round brackets `(fast rock in the background)`, sound effects in angle brackets `<a dog barks far away>`, spoken lines in curly brackets `{Hello, world}`, captions in lenticular brackets `【Chapter one】`. Keep spoken lines in one language; for a language other than English or Chinese, name it ("says in Japanese {...}").

Short, common words can be drawn on screen, with colour, style, timing and position stated. Logos and exact brand type still belong on a start frame.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| References ignored | a start or end frame was set | remove the frames or the references |
| Two identical people | multi-view sheet as the person reference | face close-up plus full body |
| Face changes mid-clip | the face is small in a mixed picture | a dedicated face close-up, cited first |
| Jumpy or broken shots | per-shot seconds forced | ordered shots without durations |
| Mid-shot speed change not seen | tempo curve | global slow motion plus spatial vectors |
| Unwanted subtitles | default behaviour | "keep it free of subtitles", prefer landscape |
| Stylised look turns realistic | realistic reference | name the style explicitly |

### When to leave the family

- A strict morph between a start and an end frame with premium motion: Kling 3.0 Pro, Veo 3.1 or Luma.
- A character speaking with its own bound voice: Kling 3.0 Omni.
- Changing a finished clip by instruction: Gemini Omni Flash.

### Where this comes from

- **vendor**: the prompt order, body-part and quantity wording for action, slow continuous motion over explosive, emotion through the body, one camera move per shot, ordered shots without forced durations, the long-take against separate-clips advice, what each reference contributes, important references first, four or five assets, the face close-up plus full body and the doubles problem, style drift, the constraint phrases, the bracket notation for sound, on-screen text, and the reference and length limits in the cards. Checked against the vendor's own documentation on 2026-11-13; the 2.6 card on 2026-12-19.
- **page**: tags, frames against references, durations, qualities, prompt length and the draft flow are this page's behaviour; the brief wins when it differs.
- **house**: the 40-to-80-word default, the 2000-character advice, the speed vocabulary, the "comes back" reading and the 8-second cap with a reference video come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `seedance-2.5`
- Name: SeeDance 2.5
- Status: active
- Differs: up to 30 s. Up to 30 reference images, 10 reference videos and 10 audio references; an audio reference alone is enough. 480p, 720p, 1080p. The only SeeDance with draft mode: a 480p draft first, then a 1080p final made from it. The final reuses the draft's prompt, references, duration, ratio, seed and audio setting exactly (nothing can be changed), and the draft must be finished and younger than 7 days.
- Pick it for: anything over 15 s, many references, blocking or previz work, checking motion cheaply before the final.
- Check: asked for "a 20 second sequence of the product with three cuts", a correct answer keeps this model, writes Shot 1 to Shot 3 in order with one camera move each and no per-shot seconds, sets 20 s in the duration control, and suggests a draft first.
- Checked: 2026-11-13 (vendor, page)

### `seedance-2.6`
- Name: SeeDance 2.6
- Status: active
- Differs: same reach as 2.5 (4 to 30 s, up to 30 reference images, 10 reference videos of 2 to 30 s and 30 s together, 10 audio references) with a 4K tier on top: 720p, 1080p, 4K. No 480p and no draft mode, so there is no cheap motion check on this model. Somewhat dearer per second than 2.5 at the same quality.
- Pick it for: a 4K final longer than 15 s or with many references; the final of a piece whose motion was already checked on 2.5.
- Check: asked for "a 480p draft first, then the final" while this model is active, a correct answer says 2.6 starts at 720p and has no draft, and offers SeeDance 2.5 for the draft flow or a short 720p take here.
- Checked: 2026-12-19 (vendor, page)

### `seedance-2.0-pro`
- Name: SeeDance 2.0 Pro
- Status: active
- Differs: 4 to 15 s. Up to 9 reference images, 3 reference videos, 3 audio references; audio needs an image or a video beside it. 4K tier. With a reference video the output is capped at 8 s, and a reference video above about 2 megapixels per frame is refused.
- Pick it for: 4K from a text or frame brief; reference work up to 15 s.
- Check: asked for "12 seconds following the motion of this clip" with a reference video attached, a correct answer says 2.0 with a reference video stops at 8 s and offers 8 s here or SeeDance 2.5 or 2.6 for the full length.
- Checked: 2026-11-13 (vendor, page)

### `seedance-2.0-fast`
- Name: SeeDance 2.0 Fast
- Status: active
- Differs: 4 to 12 s, 480p and 720p only. Reference limits as 2.0 Pro. Cheaper and quicker.
- Pick it for: iterations and variants before a Pro or 2.5 final.
- Check: asked for "1080p" while this model is active, a correct answer says Fast stops at 720p and offers 720p here or SeeDance 2.0 Pro, and sets the quality in its control, not in the prompt.
- Checked: 2026-11-13 (page)

### `seedance-2.0-mini`
- Name: SeeDance 2.0 Mini
- Status: active
- Differs: the cheapest SeeDance, about twice as fast as Fast. 4 to 15 s, 480p and 720p. Up to 9 reference images plus audio references.
- Pick it for: many cheap takes of one idea.
- Check: asked for "five cheap variants of this shot", a correct answer may pick this model, keeps one short paragraph, and leaves generating to the person's click.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
