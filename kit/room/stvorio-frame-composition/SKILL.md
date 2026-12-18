---
name: stvorio-frame-composition
description: Prepare a precise video still in the Stvorio Image Editor from pictures, sketches, masks and Elements. Use for controlled placement, occlusion, scale, look or matching two keyframes.
---

# Stvorio Image Editor for video

## Tier 1 — how it works

On video requests use this workflow when the shot depends on where things go, what overlaps, or which details must survive. A ready frame that already matches, a timing change or a simple text-to-video request needs no extra image render. A request for advice or a prompt stays a proposal.

### Build the still before writing motion

1. Check the active video model's frame support, aspect and reference rules. Inspect the actual pictures and sketches using the brief's tags and `view_media`. Resolve missing inputs from this folder's `list_canvas` when available. Name any missing source. Keep the original files and the person's chosen crop.
2. Give a short layer list, back to front. For each, specify the source, role, bounds as percentages from the top left, what it covers and what is fixed. Match the horizon and ground contacts. Leave room for the planned motion. For a matched end frame, keep camera, scale and unchanged layers registered and move only what the shot calls for.
3. In the Image Generator, open the source in the Image Editor. Set each layer’s role.
   - **Layout** for placement, scale, perspective and pose. Draw each missing silhouette on a separate sketch or shape layer. Assign its reference to that sketch so the model can replace the drawing with the intended object. Keep construction arrows and notes out of the final picture.
   - **Identity** for a recognizable person, product or prop adapted to the scene. Bind a saved Element to its layer when it supplies identity. Use a separate mask for foreground overlaps.
   - **Exact** for artwork whose shape, lettering and colors should survive. Check the result against the original. If pixels must match, lay the original artwork back over the blended result on the finished image before export. A generated image can still change letters.
   - **Look** for materials, color or lighting only. The editor excludes this image from the scene snapshot and supplies it separately. Keep the actual subject on a visible layer.
4. When the geometry is right, use **Composite**. With an empty prompt the editor already blends edges, lighting, grain, shadows and reflections in place. For sketches, say exactly what should replace each mark and constrain everything else. Use a mask or adjust the offending layer if placement is wrong. Avoid redesigning the whole shot.

### What you can do from Video

Use only actions offered this turn. The layer controls above are in the editor UI. `open_tool` offers navigation only. For a layered document, offer `{"type":"open_tool","tool":"image_generator","note":"Open the Image Editor on the source picture"}` when offered, with the layer list and one ready-to-use composite prompt. The `image_editor` link leads to the product page. Never claim to have placed layers, drawn a mask or clicked Composite. Ask only for the resulting still if you cannot retrieve it.

When a render was requested and a layout image already exists, work directly from it for a single finished still. With an offered reference-capable `generate_image`, put the prepared layout first in `reference_images`, followed only by needed identity or look sources within that model's limit. Describe each by input order, request one still in the target aspect and preserve the layout. A reference render cannot edit the layered document. Never substitute loose references for required geometry or a requested editor document. If the supplied image is already the finished composite, reuse it without another render. With no person at the page, use the available inputs and tools or report the exact missing layout. Do not offer a button there.

Inspect the completed still with `view_media` against the layout, count, identity, labels, overlaps, crop and shadow direction. Reject leftover guides, duplicate subjects or shifted geometry before video. Use the actual finished image URL, never a document id, thumbnail, pending result or an earlier render. If only a still was requested, stop there.

On the video page use `add_reference` with the verified URL and `position: "start"` (or `"end"` when requested and supported) if offered. For a requested video render use the corresponding `start_frame` or `end_frame` field of `generate_video` as supported. Respect frame versus reference exclusions, especially SeeDance. Keep incompatible existing inputs intact and explain the conflict. Describe motion and camera relative to the finished frame.

### Example

For a vertical ad place a bottle behind a rail. Start with the terrace photo. Sketch the bottle on a Layout layer (x 38–62%, y 32–78%) and attach the packshot to it. Above it, mask out everything except the rail from a copy of the photo so it crosses the bottle base. A separate amber sunset photo supplies Look.

Use this composite prompt. “Replace the bottle outline with the supplied bottle at that exact scale. Preserve its label and the terrace. The rail hides the base. Match warm light from the left, soften cut edges and add the contact shadow. Remove drawing strokes. No extra bottles.” Check the label and overlap. Then describe the motion. “Camera eases forward. The rail moves faster than the terrace in parallax. The bottle stays planted.”

## Learned in use
