---
name: stvorio-3d-nano-banana
description: Nano Banana in phase 1 of Stvorio's 3D pipeline - writing a clean multi-view sheet brief, preserving one object across four views, and knowing when extraction is required before geometry.
---

# Nano Banana multi-view (3D)

## Tier 1 — how it works

This family prepares geometry input; it does not make a mesh. Ask for one isolated object shown consistently from front, right, back and left, neutral light, plain background, the whole object visible, no labels or decorative layout. Preserve proportions, materials and distinctive details across every view.

A generated sheet is one image. Tripo needs four separately extracted views; Meshy can use the sheet, while Hunyuan uses a single image. If the object is cropped, occluded, reflective or shown with conflicting shapes, fix the views before spending on geometry.

### Where this comes from

- **page**: phase order, the sheet workflow and the engines' accepted inputs are measured from this page; the live brief wins.
- **house**: the clean-isolation prompt and consistency checks are the team's working practice.

## Version cards

### `nano-banana`
- Name: Nano Banana multi-view
- Status: active
- Differs: phase 1 only; creates a four-view source sheet and never a 3D file.
- Pick it for: turning one reference or a text brief into consistent geometry inputs.
- Check: asked to send a newly generated sheet straight to Tripo, a correct answer says to extract the four views first and does not claim the sheet itself is four inputs.
- Checked: 2026-11-13 (page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
