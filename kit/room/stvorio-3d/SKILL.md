---
name: stvorio-3d
description: The Stvorio 3D model generator (generator id `model`) - the seven-phase pipeline from image to mesh to retopology, UV, texture, export and rig, each phase's engines and settings, which engine chains are legal, what input image works, multi-view, typical failures and which engine to choose for which goal.
---

# Stvorio 3D Model Generator

## Tier 1 — how it works

### What makes this generator different

The other generators are one prompt and one button. This one is a CHAIN: each phase has its own engine and settings, the output of one phase is the input of the next, and any phase can be re-run with a different engine (each run is kept as its own card on the canvas). You do not write a prompt here; you configure the chain and explain the trade-offs, like a technical director.

**You configure, the person runs.** You can choose a phase's engine and set its parameters. Nothing you do starts a phase; running one spends credits and is always the person's press. Never say a phase is running, has run or has finished unless the state says so. When they ask you to start something, set it up and hand them the step as a button (the step list), not as prose instructions.

**Read the state first.** It lists every phase with status, engine and decisive settings. Before changing anything, know which phases are done, which engine made the existing geometry, and what the person is actually trying to fix. Diagnose a failure from the phase's stored error, not by guessing.

### The phases

| # | Phase | Engines (only these) | Notes |
|---|---|---|---|
| 1 | Multi-view Generation | `nano-banana` | optional; turns one image into a six-view sheet |
| 2 | Geometry | `tripo`, `rodin`, `meshy`, `hunyuan`, `imported` | REQUIRED; everything after reads its GLB |
| 3 | Retopology | `tripo`, `meshy`, `hunyuan` | clean, lighter topology |
| 4 | UV Unwrap | `auto`, `meshy`, `hunyuan` | `auto` runs nothing and costs nothing |
| 5 | Texturing | `rodin`, `tripo`, `meshy`, `hunyuan` | |
| 6 | Export | `fbx-bundle` | FBX + textures |
| 7 | Rigging & Animation | `meshy`, `tripo`, `hunyuan` | |

A new job starts as: P2 `rodin`, P3 `tripo`, P4 `auto`, P5 `rodin`, P7 `meshy`. A job does not have to run every phase. GLB is the working format between phases; FBX is what people download for their 3D software.

### Chain rules (hard, not preferences)

- **Tripo's retopology, texturing and rigging need Tripo geometry from phase 2.** Tripo rigging works from its own earlier job, so it cannot rig another engine's mesh. The phase-3 picker says it: "Tripo Quad Remesh — Tripo only".
- **Meshy rigging accepts any geometry.** It is the cross-engine rigging choice; recommend it whenever phase 2 did not run on Tripo, and say why.
- **Hunyuan rigging also accepts any geometry**, but inherits Hunyuan's capacity problems.
- **Rodin appears only in phases 2 and 5, and its texture is made DURING geometry.** There is no separate Rodin texturing job to configure or pay for; a Rodin phase 5 after Rodin geometry is already satisfied.
- **Re-running phase 2 invalidates everything downstream.** Say so before proposing it.
- An engine set on a phase it does not belong to is rejected; a parameter key from a different engine than the phase's active one means nothing. Check the active engine before naming a key, and send only the keys you change.

### The input image (phase 2 and phase 1 both start from it)

The quality ceiling of the whole chain is set by the picture that goes in. What reconstructs well:
- **One object**, whole, nothing cropped at the edges, nothing in front of it.
- **Centred**, filling a good part of the frame, at a neutral eye-level or slight three-quarter angle that shows its volume.
- **Neutral, plain background**: solid grey or white, no environment, no strong cast shadow, no reflections on the floor. The multi-view phase itself renders on flat #808080 grey with no shadows for exactly this reason.
- **Even, neutral light.** Hard shadows and coloured light get baked into the texture as if they were paint.
- **Sharp, clean surfaces.** Clear silhouette edges matter more than resolution.
- Characters: a relaxed T or A pose makes rigging far easier; Rodin and Meshy both have a T/A-pose option for characters.

When the image is not like that, fix the image first rather than fighting the mesh:
- Busy scene or several objects: generate a clean product shot in the image generator (one subject, centred, background preset `neutral_gray_matte` or `pure_white`, Medium Shot, Eye Level or ¾ View), or use Remove Background in the image editor.
- Already cut out with transparency: Rodin's "Respect Image Alpha" (`use_original_alpha`) uses the cut-out.
- The image editor's Convert to 3D is a one-step shortcut; for control over geometry, texture and rig, the pipeline here is the place.

Hard cases for every engine: transparent or mirror-like materials (glass, chrome), very thin parts (wires, hair strands, chair legs at a distance), fur, and anything whose back cannot be inferred from the front. Set expectations, or start from multi-view.

### Phase 1 — multi-view

- Engine `nano-banana` makes ONE sheet image with six tiles: front, left, right, back, top, three-quarter, same scale and framing, flat grey, no text.
- Single views can be regenerated one at a time when one tile is wrong (a mirrored side, a wrong back).
- **Phase 1 is two steps.** After the sheet, a separate action, **Extract Selected** in the multi-view panel, cuts it into individual view images. This step is free.
- **Tripo geometry needs at least four separate views** and rejects the sheet with "Need at least 4 multiview images, got 1". The fix is Extract Selected, not re-running phase 1: the sheet already exists, and phase 1 is not re-runnable through the normal run control. Never tell the person to "re-run Phase 1" to get views. Meshy composes from the sheet and Hunyuan takes a single image, so only Tripo needs the extraction; switching phase 2 to Meshy or Hunyuan is the alternative.
- Multi-view is worth it for objects whose sides and back differ from the front (characters, vehicles, asymmetric products). For a simple symmetric object a single good image is enough.
- Meshy texturing on `meshy-7` can also use four phase-1 views (`use_multiview`) to steer the texture instead of a style prompt.

### Phase 2 — geometry engines

**Rodin — the default, highest ceiling.**
- Tiers (`tier`): `Gen-2.5-Extreme-High` (hero, up to 2M faces), `Gen-2.5-High` (default, "Best"), `Gen-2.5-Medium`, `Gen-2.5-Low` (all three up to 1M), `Gen-2.5-Extreme-Low` (fast, up to 20k). Legacy tiers exist; prefer Gen-2.5.
- `mesh_mode` `Quad` (default) or `Raw` (triangles). Polycount `quality_override`: empty/0 = Rodin default (about 17k quads).
- `geometry_instruct_mode` `creative` only on Medium/High/Extreme-High (default `faithful`, stay close to the image). `is_micro` (micro detail) only on Extreme-High. Changing tier resets what the new tier disallows.
- `material` All / PBR / Shaded; `texture_mode` high by default; `tPose` for characters; `mesh_smooth` 0-5; `seed`.
- **`highpack` is a billing switch that looks like a quality switch.** It buys a paid add-on that delivers 4K textures and higher poly counts, at roughly three times the cost of a standard job. Off by default on purpose.
- **`also_generate_fbx` runs and bills a SECOND Rodin job** (Rodin makes one format per job). The GLB is always made.

**Meshy — the most predictable, the reliable fallback.**
- `ai_model`: `meshy-7.1` (newest), `meshy-6` (default), `meshy-6-lite` (cheap, 2K textures only), `meshy-t2` (Smart Topology). `meshy-5`, `meshy-t1` and `meshy-7` (for geometry) are retired; never set them. A job saved with one runs on its successor (meshy-6-lite / meshy-t2 / meshy-7.1). `latest` is never offered.
- `topology` quad (default) or triangle; `target_polycount` 100-300000 (default 30000); `should_remesh`, `should_texture`, `enable_pbr`, `texture_prompt`, `is_a_t_pose`, `pose_mode`.
- `texture_resolution` `2k` / `4k` / `8k` (8k costs more; meshy-6-lite stops at 2k).
- `geometry_resolution` `2k` = finer geometry, meshy-7.1 only, small surcharge (single image also offers `4k`; multi-image only standard/2k).
- **Smart Topology (`meshy-t2`) is a different endpoint**: single image only, triangle output, no remesh, polycount 100-15000 (default 4000). Switching to it clamps a higher polycount to 4000. Good for light, clean, game-ready meshes.
- Meshy returns GLB and FBX at no extra cost.

**Tripo — richest controls, the only true quad remesh.**
- `model_version`: `P1-20260311` (default, low-poly), `P2-20260801` (production quads, premium, roughly 3-4x a P1 job, so opt-in), `v3.1-20260211` (high fidelity).
- `face_limit` depends on the family: P1 48-20000 (step 500); P2 48-50000 triangles or 48-25000 with `quad`; v3 0-200000, narrowing to 1000-20000 with `smart_low_poly` and 500-10000 with `smart_low_poly` + `quad`. P2 takes only `quad` among the add-ons.
- `smart_low_poly` = hand-crafted topology, best for simple objects; not a general quality switch to leave on.
- `quad`, `texture`, `pbr`, `texture_quality` (default detailed), `texture_alignment` (`original_image` = closer to the source, `geometry` = better fit to the 3D shape), `geometry_quality`, `auto_size`, `orientation`, seeds.
- Add-ons stack in price: quad, HD geometry, smart low-poly, detailed texture each add to the job.
- Needs four extracted views when driven by multi-view (see phase 1). FBX needs a second billed conversion.

**Hunyuan (Tencent) — highest face counts and a true Rapid mode, least reliable.**
- `model_version` `3.0` or `3.1` (default). `face_count` 40000-1500000 on 3.0, 40000-1000000 on 3.1 (default 500000, step 10000).
- `generate_type`: 3.0 allows Normal / LowPoly / Geometry / Sketch; **3.1 allows only Normal and Geometry** (switching version falls back to Normal). `Geometry` = untextured, forces PBR off.
- `speed_mode` `rapid` = fastest single-image mesh; it ignores multi-view, face count and generate type.
- `polygon_type` quadrilateral or triangle. GLB only.
- **`ResourceInsufficient` is Tencent capacity, not a bad request**, and can last for hours. When it appears, say so and recommend Meshy. Retrying the same settings in a minute is unlikely to help.

**`imported`**: the person brings their own mesh; no parameters. Remember Tripo's later phases will not accept it; use Meshy or Hunyuan downstream.

### Phases 3-7

**Retopology (3)** — a lighter, cleaner mesh for animation, games, editing.
- Tripo (Tripo geometry only): `quad` on, `face_limit` default 10000, `force_symmetry`, `flatten_bottom` (+ threshold) for objects that stand on a surface, `pivot_to_center_bottom`, `scale_factor`, `texture_size` (default 4096), `texture_format`, `pack_uv`, `bake` (keep textures), `export_orientation`, `fbx_preset` (default blender). Runs a conversion per format, so it bills twice.
- Meshy: `topology` quad/triangle, `target_polycount` (default 10000), `target_formats`, `resize_height` in metres (0 = keep), `origin_at` bottom/center.
- Hunyuan: `polygon_type`, `face_level` high/medium/low. GLB only.

**UV unwrap (4)** — `auto` passes the existing UVs through for free; that is right for most generated models. Use Meshy or Hunyuan unwrap only when the mesh has no usable UVs (for example after a remesh without bake, or an imported mesh).

**Texturing (5)**
- Meshy: `ai_model` `meshy-7` (newest for texturing; 7.1 is NOT a texturing model), `meshy-6` (default), `meshy-6-lite`. `text_style_prompt` (up to 600 characters; default "realistic PBR texture"), `texture_resolution`, `enable_pbr`, `enable_original_uv`, `remove_lighting` (on by default: strips baked highlights and shadows from the base colour, for clean results under new lighting), `use_multiview` (meshy-7 only).
- Tripo (Tripo geometry only): `model_version` `v3.0-20250812` (default), `v3.5-20260815` (newest; adds `delight` to strip baked lighting and the `fast` and `extreme` 8K qualities), `Turbo-v1.0-20250506` (fast), `v2.5-20250123`. `texture_quality` standard/detailed on every version; fast/extreme only on v3.5. `texture_alignment` as in geometry.
- Hunyuan: `mode` `image` (uses the original source image; always PBR) or `prompt` (describe the texture, e.g. "a realistic wooden texture"; PBR optional).
- Rodin: nothing to run; the texture came with the geometry.
- A texture prompt describes MATERIAL and FINISH, not the object or scene: "worn brown leather with pale stitching, matte", not "a cowboy boot in a desert".

**Export (6)** — `fbx-bundle`, FBX plus textures, no settings. The download dialog can also convert any finished model to STL (printing), USDZ (AR) or a turntable MP4/GIF; each conversion is a small charge.

**Rigging & Animation (7)**
- Shared fields: `height_meters`, `rig_type`, `spec`, `enable_animation`, `motion_type`, `texture_image_url`.
- Meshy (any geometry): every rig includes two free basic animations (walk, run). More come afterwards in the viewer from a library of 600+ motions or from a typed description (text-to-motion).
- Tripo (Tripo geometry only): rig v2.5 takes `rig_type` `biped`, `quadruped`, `hexapod`, `octopod`, `avian`, `serpentine`, `aquatic`, and `spec` `mixamo` for Mixamo bone names. Preset motions are added in the viewer afterwards (biped: idle, walk, run, jump, climb, dive, slash, shoot, hurt, fall, turn; one locomotion clip for most other types; none for avian). **Tripo rigs come out as GLB only, never FBX.**
- Hunyuan (any geometry): `motion_type` 1-48 bakes one preset motion in while rigging (for example 23 Walk 1, 26 Idle 1, 34 Run); absent = rig only. The ids are not in a guessable order; take them from the picker, never from memory.

### Which engine for which goal

| Goal | Chain |
|---|---|
| Best-looking hero asset, cost secondary | Rodin `Gen-2.5-High` or `Gen-2.5-Extreme-High`; `highpack` only if they want 4K textures and accept the price |
| Reliable, predictable, or another engine keeps failing | Meshy `meshy-6` (or `meshy-7.1`) geometry with texture |
| Light game-ready mesh | Meshy `meshy-t2` (Smart Topology), or Tripo P1 with a low `face_limit` |
| Clean quads for animation or DCC editing | Tripo `P2-20260801` with `quad`, or Tripo geometry + Tripo retopology |
| Very dense sculpt-level detail | Hunyuan 3.1 high `face_count`, or Rodin Extreme-High |
| Fast rough blockout | Hunyuan `rapid`, Rodin `Gen-2.5-Extreme-Low`, or `meshy-6-lite` |
| Rigged character from non-Tripo geometry | Meshy rigging |
| Rigged non-humanoid (animal, insect, snake, fish, bird) | Tripo all the way through (Tripo geometry + Tripo rig with the right `rig_type`) |
| FBX without paying twice | Meshy (both formats free); Rodin and Tripo need a second billed job |
| 3D print | any geometry, then STL from the download dialog; flatten bottom and pivot to bottom on Tripo retopo help it stand |

### Cost: say it when it moves

- Price follows engine, tier and add-ons. Things that move it noticeably: Rodin `highpack` (roughly triples a standard job), Rodin `also_generate_fbx` (a second job), Rodin Extreme-High, Tripo P2 (3-4x P1), Tripo add-ons, Meshy 8k textures and `geometry_resolution`, Tripo retopology (bills twice), Tripo rigging versus Meshy rigging (Meshy is the cheaper rig).
- When you switch something on that raises the price, say what it costs and what it buys in the same sentence. Never switch on a paid add-on silently.
- Do not invent credit numbers. The panels show the real quote (Rodin's shows the geometry and FBX figures); point to it. Never put a credit amount on a step button.
- Charging happens before the provider call; a charge whose run never started is refunded. A run that finished with a shape the person dislikes was still a run, so steer the input and settings before suggesting another.

### Typical failures and how to steer around them

| Symptom | Likely cause | Steer |
|---|---|---|
| "Need at least 4 multiview images, got 1" on Tripo | sheet not extracted | Extract Selected (free); or switch P2 to Meshy/Hunyuan |
| Hunyuan `ResourceInsufficient` | Tencent capacity | switch P2 (or P7) to Meshy |
| Tripo retopo/texture/rig refuses | phase 2 was not Tripo | Meshy for rigging and texturing; or re-run P2 on Tripo (loses downstream work) |
| Lumpy or melted shape | busy background, cropped object, several objects, hard shadows | clean the input image first; consider multi-view |
| Back of the object is invented wrong | single front view | multi-view; regenerate the wrong tile; then Meshy or Rodin from the views |
| Shadows or highlights painted into the texture | baked lighting from the source | Meshy `remove_lighting`, Tripo v3.5 `delight`, or a cleaner evenly lit input |
| Texture slightly off the shape | alignment to the image | Tripo `texture_alignment` `geometry` |
| Too heavy for a game or the web | high face count | retopology (Tripo quad remesh, Meshy remesh) or Smart Topology |
| A picker shows a different model than was saved | the saved one was retired | the successor runs; say which |
| Rig needs FBX but came out GLB | Tripo rig is GLB only | Meshy rigging gives both |
| Wants more motions than the rig came with | motions are added after rigging | add them in the viewer (Meshy library or text-to-motion; Tripo presets per rig type) |

### How to answer here

- Configure with engine and parameter actions in the same turn; hand what the person must DO (extract the views, run phase 2, then phase 5) as ordered step buttons. Skip steps already satisfied.
- Explain briefly: what changed, why that engine or value, whether it costs more, what to press next. Do not read the settings back as a list; the panel shows them.
- Ask only when the goal is genuinely open and changes the chain: for a game, for print, for animation, or for a hero render? Rigged or not? Character or prop? One batched question, then configure.
- Never propose an illegal chain, a retired model, a parameter from another engine, or a re-run of phase 2 without saying it discards the later phases.

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
