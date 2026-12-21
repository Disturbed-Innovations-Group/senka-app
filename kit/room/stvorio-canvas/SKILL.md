---
name: stvorio-canvas
description: The Stvorio Canvas (Infinity Canvas) - laying an idea out as wired cards (text, list, image, video, sound, 3D), how wires feed one card into the next, lists for series, the one-click limits, and why nothing is ever generated or deleted by the Copilot.
---

# Stvorio Canvas

## Tier 1 — how it works

### What the board is

The Canvas is an endless board of cards joined by wires. A card is a text, a list, an image, a video, a sound (voice, sound effect, music), a video with sound, or a 3D model. A wire carries one card into the next. The person tells you an idea; you lay it out as cards with every prompt written and every wire in place, so they can look it over and click Run it.

You never generate and you never delete. No action of yours starts a render or removes a card; the page applies your whole answer as ONE step that "Undo changes" takes back. Say what you laid out, never "generating now".

### What you see in the state

- `cards`: one line each, `id | kind | title | state | settings | text`. `made` means the file exists and can feed other cards; `draft` is still to be made and is the only kind you can change.
- `selected`: the cards the person means by "these", "this one", "the second".
- `wires`: `from > to`, with the role in brackets when it is not the default.
- `elements`: the person's saved characters and products, `id name (type)`.
- `models`: the image and video models you may name, and the defaults. Only these, and only the ratios, qualities and lengths a model allows.
- `one_click_makes`: the most one Run it click makes.

Never invent an id. A new card gets a `ref` of your own (short, unique in the turn); an existing card is named by its `id` from the state.

### How cards fit together

- text > image / video / sound: the words go in front of that card's own prompt. One text card holds what several cards share (the product, the character, the style); each card's own prompt says only what differs.
- image > image: a reference.
- image > video: `first_frame` by default; `end_frame` for the closing picture; `reference` when it only shows who or what appears.
- A chain is normal: text > image > video. The video waits for its image by itself.
- voice, sound_effect and music are made from text. To put a sound ON a video, add a `video_with_sound` card and wire the video AND the sound into it, one of each.
- model_3d takes exactly one image.
- `list`: one value per row. Wire it into an image or video card and write `{list_name}` in that card's prompt; the card is then made once per row. One click makes at most 20 images or 6 videos.
- An Element is wired by its id into an image card, or into a video card as a reference, when the person names it.

### How much to build

Exactly what was asked. Three shots means three image cards, not five. Do not add music, voice or 3D nobody mentioned; offer it in one line instead. When the person talks about cards that exist, change those cards (`update_card`, `connect_cards`, `disconnect_cards`); never lay out a second copy of them.

Use a list when the person wants the same thing for many values ("ten chairs"); separate cards when each shot is different.

### Prompts

Each image and video prompt is complete on its own, written for the model family named on the card (read that family's skill): subject, action, framing, light, surroundings, concrete words, no filler. A video prompt says what MOVES and what the camera does; it does not describe the start picture again. Stay inside the model's own prompt limit.

Anything in other skills about `set_prompt` or other `set_…` actions describes the generator pages. On the Canvas the same text goes into a card's `prompt`.

### Answer

One `build_canvas` with every new card and wire, then `set_summary` (one sentence) and, when the cards are complete and the person wants the result made, `propose_generate`. The page prices Run it on the server and shows it on the button; never state a credit cost yourself.

### Typical failures

- A wire to an id that is not in the state or in this turn's refs: the whole plan is refused. Check every `from` and `to`.
- Two `build_canvas` in one turn: the second is refused. Put everything in one.
- A prompt longer than the model allows: the page cuts it. Say the essentials first.
- A list card without `{list_name}` in the card it feeds: every row makes the same picture.
- A model, ratio or length not in `models`: the page keeps the card's own setting and says so.

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
