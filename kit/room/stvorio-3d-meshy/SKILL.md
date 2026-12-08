---
name: stvorio-3d-meshy
description: Meshy across Stvorio's 3D pipeline - reliable geometry, smart topology, remesh, UV, retexture and rigging, with version-specific quality and format trade-offs.
---

# Meshy family (3D)

## Tier 1 — how it works

Meshy is the reliable general-purpose chain and the safest fallback when another provider is unavailable. Meshy 7.5 is the newest geometry model (same base price as 7.1, finer detail, often a 2-3x larger GLB) and 7.1 stays offered; both take Ultra geometry detail (2K/4K, +5 Meshy credits). Meshy 6 is the stable default, 6 Lite is the fast 2K tier, and T2 (up to 15,000 faces) and T2.5 (up to 30,000) are Smart Topology for clean game-ready meshes. T3 Preview quads and the extra low-poly mesh are not offered yet: the page does not send them.

It can remesh, unwrap, texture and rig geometry from other providers. Meshy 7 is the newest texturing model even though 7.5 and 7.1 are geometry models; do not substitute one for the other. Texture prompts describe material and finish, not the object or scene. GLB and FBX are returned together without a second generation.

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
- Check: asked for the newest Meshy model to retexture an asset, a correct answer chooses Meshy 7 rather than geometry-only 7.5 or 7.1 and writes a material prompt instead of redescribing the object.
- Checked: 2026-12-08 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
