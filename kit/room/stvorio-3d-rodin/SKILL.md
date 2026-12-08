---
name: stvorio-3d-rodin
description: Rodin in Stvorio's 3D pipeline - choosing its Gen 2.5 quality tier, steering hero assets, understanding HighPack and FBX cost, and knowing the downstream limits.
---

# Rodin family (3D)

## Tier 1 — how it works

Rodin is the hero-asset choice when shape and surface detail matter more than speed or price. Use a clean single image or multi-view source and choose the lowest Gen 2.5 tier that meets the target: Extreme-Low for a blockout, Low or Medium for iteration, High or Extreme-High for final detail.

Gen 2.5 is still Rodin's newest model (checked 2026-12-08). High and Extreme-High allow up to 2 million faces, the other tiers up to 1 million and Quad mode up to 200,000; the Hybrid material is free. HighPack adds 4K textures; it is a paid opt-in, never a silent quality switch. The 12K extreme-high texture mode is not offered yet: the page does not bill it. Rodin produces one file format per job, so asking for FBX beside GLB starts another billed job. Rodin geometry cannot use Tripo-only retopology, texturing or rigging later; use Meshy or Hunyuan downstream.

### Where this comes from

- **vendor**: the tier and format behaviour follows Hyper3D Rodin's Gen 2.5 contract.
- **page**: the offered tiers, HighPack, GLB/FBX behaviour and phase compatibility are this page's measured controls; the brief wins.
- **house**: the hero-versus-blockout choices are the team's working practice.

## Version cards

### `rodin`
- Name: Rodin
- Status: active
- Differs: phase-2 geometry with Gen 2.5 quality tiers, optional paid HighPack and one output format per job.
- Pick it for: the best-looking hero asset when extra cost and a heavier mesh are acceptable.
- Check: asked for a cheap rough mesh plus GLB and FBX, a correct answer avoids HighPack and Extreme-High, says FBX is a second billed job, and recommends a cheaper engine if both formats matter.
- Checked: 2026-12-08 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
