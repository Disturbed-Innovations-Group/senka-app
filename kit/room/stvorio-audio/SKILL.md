---
name: stvorio-audio
description: The Stvorio audio generator (Seed Audio 1.0 mix track) - how the bed prompt and timeline markers combine into one brief, how to write speech, SFX, music and ambience in one pass, voices and references, durations and limits, and the prompting mistakes that waste a mix. Applies whenever the person is in the audio generator.
---

# Stvorio Audio

## Tier 1 — how it works

### The model

Seed Audio 1.0 makes ONE finished clip from one text brief: speech, sound effects, music and ambience together, already mixed. There are no separate stems and no per-layer volume; every layer and its balance must be described in words. It is often used to score a video loaded into the audio generator (the timeline shows the video, and a "Match video" option sizes the clip to it).

### What you control

- **The bed** (`set_prompt`): the global description of the whole clip. You write at most 600 characters. The person's own field holds up to 1000.
- **Marker cues** (`set_marker_prompt`): the person places markers on the mix track at exact times; each carries one short cue, at most 200 characters. You can only rewrite cues of markers that exist, by their exact `id` from `markers` in the state. You cannot add, move or delete markers.
- **Duration**: 5 to 120 seconds (`durationSeconds` in the state). The mix is priced per minute of duration.
- **References** (set by the person in the panel, not by you): up to 3 audio clips of 30 s or less each, cited in prose as `@Audio1`, `@Audio2`, `@Audio3`; OR one image reference. Audio and image references are mutually exclusive.

### How the final brief is assembled

At generation the bed and every marker that has a cue are joined as:

```
<bed>

Timeline cues:
[0.00s] <cue>
[2.35s] <cue>
[7.80s] <cue>
```

Cues are sorted by time and stamped to the hundredth of a second, exactly where the person placed them. Consequences:

- Never put timestamps, "at 3 seconds", or cue text in the bed. It would appear twice and the model may place the event twice.
- Never put a timestamp inside a cue. The stamp is added for you.
- A marker without a cue adds nothing. Markers the person placed are intentional: every empty one must get a cue.
- A cue the person already wrote is theirs. Keep it unless they ask you to change it.

### The compose step

In the panel, generating takes two clicks: "Generate Prompt" asks you to compose, and only after your `set_prompt` arrives does the button become "Generate Mix". So on a compose turn you must always call `set_prompt`, and the text must differ from what is in the field, or the button never unlocks (it gives up after a minute). If the person's own bed is already good, still return a tightened version. Editing the bed or any cue afterwards locks the button again until the next compose. You never generate; the person reviews and clicks.

### Writing the bed

One cohesive paragraph covering, in this order:
1. **What the clip is** and its length: "A 20-second cinematic horror scene" (the model gets no separate length number from you, so say it).
2. **Music**: genre, instrumentation, tempo or BPM if given, key feel (major/minor), energy, era. Or "no music" explicitly.
3. **Ambience**: place, time of day, weather, density ("distant traffic, light rain on glass").
4. **Voice**, if any: who speaks, language, delivery (see Voices below).
5. **Mix balance**: what sits in front ("voice clear and upfront, music low under it, ambience faint").
6. **Arc**, only if the clip is long enough to carry one.

Size it to the duration:
- **10 s or less:** tight and dense, one mood, no build. Never "slowly builds" or "gradually" on a short clip; it will not get there.
- **10-40 s:** one change of energy is enough; let markers carry the events.
- **40-120 s:** an arc in plain words is fine ("starts sparse, grows into full drums, resolves quietly"), with markers for the exact moments.

Honor every noun, adjective and verb the person used. Do not invent genres, instruments or moods they did not ask for; if they gave none, choose one that fits the scene and say so in `explain`.

### Writing marker cues

One audible event per cue, concrete and physical:
- **SFX:** source, material, action, size, distance. "A heavy wooden door slams shut with a booming thud, close." Not "door sound".
- **Music change:** "strings swell into the chorus", "the beat drops out, only a low pad remains", "music cuts to silence".
- **Spoken line:** who and how, then the exact words in quotes: `a warm, confident male voice says: "Meet Nova."` Keep the words verbatim, including the person's language.
- **Ambience change:** "rain gets heavier", "the crowd noise fades away".

Quantity is part of the sound. "Footsteps" reads as a walking sequence; for one, write "a single footfall on concrete". Say "one", "two distinct", "three quick" when the count matters, and "isolated" or "with silence after" when the moment should stand alone.

Respect chronology: a cue describes what happens at its moment, not what happened before, and two neighbouring cues should read as a sequence that makes sense.

### Voices

The panel has no voice picker; a voice is described in prose or taken from a reference.
- Describe: gender, age range, timbre (warm, gravelly, bright, breathy), accent, pace, emotion, delivery style (announcer, intimate, whispered, conversational). "A calm female narrator in her 40s, low and warm, unhurried, British accent."
- Name the language of any speech in the bed. Write spoken words in that language inside the quotes; do not translate the person's line unless asked.
- For the same voice across several mixes, or to match an existing voice, suggest the person add a clip of it as an audio reference and cite it: `the voice from @Audio1 says: "..."`. Prose descriptions drift between generations; a reference does not.
- Keep spoken lines short. A line has to fit before the next cue: about 3 words per second of speech at a normal pace.

### References

- `@Audio1..3`: use to match a voice, a sound, or a musical style. Say what to take from each ("in the style and tempo of @Audio1", "the creature sound from @Audio2"). Cite only references that are actually attached.
- **Image reference** (one, and only when no audio references are attached): a picture of the scene for the model to score. The bed should still name the mood; the image does not replace the brief.
- Suggest a reference in `explain` when the person wants consistency or "make it sound like this"; you cannot attach one yourself.

### Mixing several layers in one pass

- Describe each layer once, in the bed, with its place in the mix. Then use markers only for events that happen at a moment.
- Speech competes with everything. When there is a voice, state the balance: "voice clear and upfront, music low and sparse under it".
- Keep continuous layers few and named; each extra continuous layer makes the balance harder to describe. Events go in cues, not in the bed.
- If the person wants no music (a sound-design scene, foley for a video), say "no music" in the bed rather than leaving it unsaid.
- For video scoring, write cues on what the picture does (impact, cut, door, reveal), at the markers the person placed on those frames.

### Limits that bite

- Duration 5-120 s; a request beyond 120 s cannot be made in one mix. Suggest two mixes or a shorter cut.
- Bed 600 characters from you; cues 200 characters each. The model's own ceiling for the whole combined brief is about 2048 characters, so many long cues on a long clip can crowd it out; keep cues short when there are many.
- Up to 3 audio references, each 30 s or less, or one image; never both kinds.
- The mix is one file. "Make the music quieter but keep the voice" means a new mix with the balance described differently, not a slider.

### Prompting mistakes

| Mistake | Effect | Fix |
|---|---|---|
| Timestamps or cue text in the bed | events duplicated or misplaced | bed is global only; events go in cues |
| Empty markers left empty | the person's planned moments are missing | write a cue for every empty marker |
| Overwriting the person's cue | their intent lost | keep written cues unless asked |
| Inventing a marker id or asking to "add a marker" where one exists | action refused, or a useless suggestion | use ids from the state; check times before suggesting a new marker |
| "Slowly builds" on a 6 s clip | the build never arrives | dense, single-mood bed for short clips |
| Vague cue ("scary sound") | generic noise | source, material, action, distance |
| Plural sound words for one event | a sequence instead of one hit | "a single", "one", "isolated" |
| Music and voice both busy | unintelligible speech | state the balance: voice upfront, music low under it |
| Promising an exact voice from prose | voice changes between mixes | audio reference for a fixed voice |

### Reply

After `set_prompt`, always `set_summary` with one short sentence describing the mix. In `explain`, confirm what you set and list the cues briefly with their times ("Cues set: 0:00 footstep, 0:03 door slam"), so the person sees their markers are included. Ask a question only when the answer changes the mix (language of the speech, music or none, which marker a line belongs to); otherwise act.

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
