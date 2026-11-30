---
name: stvorio-hypergram-animation
description: The Hypergram house look for product films - pure black world, one large hero turning in forced perspective, no hard cuts, logo open and packshot close, hero kept inside a 15% safe zone. Use when the owner asks for a "hypergram", a film "u bitovima", a product beat on black, or wants a video prompt, a storyboard or a review that must match the studio's delivered 2023-2024 style.
---

# Hypergram animation (house style)

## Tier 1 — how it works

### What a Hypergram film is

A product film of about one minute on a pure black background. One hero (product, logo or character) per beat floats alone on black, enters from depth, rests while turning slowly, and leaves to depth. Nothing is cut hard: the frame goes black between beats and the next beat enters from depth.

### The rules that decide a result

- Format 1720x1190, 60 frames per second, pure black world, nothing full-frame behind the hero.
- Structure: logo opens, one beat per product or claim, logo or packshot (often with a tagline) closes. Whole film about a minute unless the scene says otherwise.
- Timing per beat: entry about 1.2 s and decelerating, exit about 0.7 s and accelerating, black gap between beats about 0.4 s, first picture within half a second.
- Nothing is static: the hero keeps turning or drifting during its rest. Short captions sit above, below or beside the hero, never over it.
- Hard rule: the hero never leaves frame and never enters the outer 15% on any side, on every frame. Fix a violation by staging (move the camera back, shorten the travel toward the lens), never by shrinking the beat or cropping the hero. This is stricter than the old portfolio, so heroes come out a little smaller.
- Forced perspective lives in the hero itself: one short lens close to a large, centred hero, raked 20-30 degrees so its near side is clearly bigger than its far side. It turns one direction per beat: fast in, slow through the frontal pose at rest, fast out. No floor, rails, horizon lines or guide geometry; a logo gets real thickness so the rake shows an edge.

### Prompting a video model for this look

- Write the black world as a denial of everything else: "pure black, no floor, no horizon, no backdrop, no glow spilling into the black".
- Name the single hero, its size in frame (about 55-70% of height at rest), the lens (short, about 24 mm), the rake, and the one turn direction. Say that the camera does not spin.
- Count what repeats: one hero per beat, one turn, no second object. Forbid hard cuts and say each beat exits to black.
- Models invent light bloom and soft floor reflections on black; deny both. Keep glow words only inside a NOT.
- A model cannot guarantee the 15% zone. For a film that must pass it, the hero is staged and measured in 3D first (Blender, outside this room) and the model re-skins that motion; see the re-skin skill.

### Not a rule

Framed footage on tilted panels, product particles and repeating equal modules appear in some delivered films, but only as devices, not defaults. A 28 mm lens or a locked camera is not part of the style.

### Checks

- Asked for a Hypergram film with a floor and a horizon, a correct answer refuses the floor and horizon and keeps pure black.
- Asked for a hero that fills the whole frame, a correct answer holds the hero inside the 15% zone and shrinks it instead.

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
