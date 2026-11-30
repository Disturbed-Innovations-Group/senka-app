---
name: stvorio-hypergram-safe-framing
description: Safe-zone rule for Hypergram and blocking shots - no main object may touch or cross the frame edge. Use when a storyboard, blocking render or video prompt must keep the hero and logo inside an exact safety margin, or when a shot is being checked for cropped objects.
---

# Hypergram safe framing

## Tier 1 — how it works

### The rule

- No main object touches or crosses the frame edge on any frame. Define the camera, the delivery aspect (16:9, 9:16, 1:1) and the safe zone BEFORE the motion.
- Usual zone: 15% inset on all four sides for a hero object, 5% for a locked logo. A zone is checked per delivery aspect: a 16:9 master can break in 9:16.
- Judge the whole shape, not its centre: every visible corner of the object, on every frame, must stay inside the zone.

### Staging, not shrinking

- Get depth from the camera and the object's position in depth, never by growing the object past the zone.
- A violation is fixed by moving the camera back or shortening the travel toward the lens, not by cropping or scaling the hero down mid-beat.
- Leave at least six frames of settling before every cut or fade to black.

### Handing it over

- A blocking render or Blender clip that must pass this rule is measured in 3D first; the report says how many frames were checked and at which aspect.
- A video model cannot guarantee the zone. When the shot must pass, the model re-skins an already measured motion (see the re-skin skill) and the result is checked again frame by frame.
- Safe framing does not turn a hand-keyed curve into a Hypergram: the Hypergram motion still comes from the approved source clip.

### Prompting

- Say it in the prompt: the hero stays fully inside the frame with generous empty margin on all four sides, never cropped, never touching an edge.
- Name the size at rest (about 55-70% of frame height) so the margin is real.

### Checks

- Asked to fill the whole frame with the hero, a correct answer keeps the margin and says why.
- Asked for a hero that drifts off the edge during the exit, a correct answer exits it in depth or to black, not through the frame edge.

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
