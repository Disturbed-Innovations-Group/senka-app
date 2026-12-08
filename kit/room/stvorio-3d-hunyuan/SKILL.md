---
name: stvorio-3d-hunyuan
description: Hunyuan across Stvorio's 3D pipeline - dense geometry and rapid mode, version constraints, topology, texturing and rigging, with honest handling of provider capacity failures.
---

# Hunyuan family (3D)

## Tier 1 — how it works

Hunyuan is for dense geometry or a fast rough single-image mesh. Version 3.1 is the default; 3.0 keeps extra generation modes. Tencent's newer Hy3D 3.6 runs only on its separate TokenHub service and is not offered on the page yet, so do not promise it. Rapid is the speed path and ignores multi-view, face count and generation type, so do not promise those controls while it is on. Geometry mode is untextured and disables PBR.

A ResourceInsufficient result is provider capacity, not a bad prompt or a malformed image. Do not ask the person to repeat the same paid setup immediately; recommend Meshy while capacity is unavailable. Hunyuan can also retopologise, texture and rig geometry from other providers, and exports GLB.

### Where this comes from

- **vendor**: versions, face-count ranges, modes and rig motion ids follow Tencent Cloud's Hunyuan 3D documentation.
- **page**: rapid-mode behaviour, cross-provider phases and output format are measured page behaviour.
- **house**: capacity-failure handling is learned from repeated provider failures in use.

## Version cards

### `hunyuan`
- Name: Hunyuan 3D
- Status: active
- Differs: very high face counts, a rapid single-image mode, and a full downstream chain; provider capacity can be unavailable for hours.
- Pick it for: dense sculpt-level geometry or the fastest rough single-image blockout.
- Check: asked to retry after ResourceInsufficient, a correct answer identifies provider capacity, recommends Meshy instead of changing the prompt, and does not promise that an immediate retry will work.
- Checked: 2026-12-08 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
