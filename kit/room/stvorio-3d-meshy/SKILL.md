---
name: stvorio-3d-meshy
description: Meshy across Stvorio's 3D pipeline - reliable geometry, smart topology, remesh, UV, retexture and rigging, with version-specific quality and format trade-offs.
---

# Meshy family (3D)

## Tier 1 — how it works

Meshy is the reliable general-purpose chain and the safest fallback when another provider is unavailable. Meshy 7.1 gives the finest geometry controls, Meshy 6 is the stable default, 6 Lite is the fast 2K tier, and T2 is Smart Topology for small clean game-ready meshes.

It can remesh, unwrap, texture and rig geometry from other providers. Meshy 7 is the newest texturing model even though 7.1 is the geometry model; do not substitute one for the other. Texture prompts describe material and finish, not the object or scene. GLB and FBX are returned together without a second generation.

### Where this comes from

- **vendor**: offered geometry and texturing versions, resolutions and Smart Topology follow Meshy's API documentation and changelog.
- **page**: cross-provider downstream support, defaults and output formats are measured page behaviour.
- **house**: reliability and goal-based routing are the team's working practice.

## Version cards

### `meshy`
- Name: Meshy
- Status: active
- Differs: a full-chain provider that accepts other providers' geometry downstream and returns GLB plus FBX together.
- Pick it for: a predictable end-to-end asset, a fallback from provider capacity trouble, or rigging non-Meshy geometry.
- Check: asked for the newest Meshy model to retexture an asset, a correct answer chooses Meshy 7 rather than geometry-only 7.1 and writes a material prompt instead of redescribing the object.
- Checked: 2026-11-13 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
