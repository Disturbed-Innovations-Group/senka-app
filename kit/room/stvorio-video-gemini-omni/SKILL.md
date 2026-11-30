---
name: stvorio-video-gemini-omni
description: The Gemini Omni family (Google) in the Stvorio video generator - video that is edited and extended by plain instruction, always with sound, how the first render and a later change are written differently, subject images, typical failures and when to leave the family, with the version card for Gemini Omni Flash. Loaded when a Gemini Omni model is active.
---

# Gemini Omni family (video)

## Tier 1 — how it works

### Best at

- Iterating on the same clip by instruction: "make it dusk", "remove the car", "extend it".
- Taking any input: text, frames, or a few subject images.
- A cheap low-resolution pass, and 4K when needed.
- Sound on every clip.

### Weak at

- Silence: audio is always rendered and cannot be turned off.
- Aspect ratios: 16:9 and 9:16 only.
- Reasoning across several videos at once: results degrade.
- Many subject images: the budget is small, and attached Elements share it.

### How it reads a prompt

**First render.** Write it like a film shot in prose: describe the scene, the camera movement, the light and the mood. One subject, one action, one camera move.

Example: `A cyclist coasts down an empty coastal road at sunrise. The camera tracks alongside at wheel height, then rises slowly. Low golden light, long shadows, sea haze. Tyres humming, gulls in the distance.`

**Edits and extends.** Write a short instruction about the CHANGE only, and name what must stay: `same shot, but at dusk with the streetlights on; keep the framing and the cyclist unchanged`. Do not describe the whole scene again; it reads a rewrite as a new video.

- Edit keeps the source length; the source must be 10 s or shorter.
- Extend adds 3 to 10 s, up to 40 s in total.

### Sound

Since sound is always on, say what should be heard, or it is invented: ambience, effects, music, and any spoken line in quotation marks with who says it.

### Subject images

Up to 3 reference images, and attached Elements count against the same 3. Use them for who or what appears, and say which is which.

### Failures and fixes

| Symptom | Cause | Fix |
|---|---|---|
| The edit changed the whole clip | the scene was re-described | instruct the change only, name what stays |
| Unwanted music or voices | sound left undescribed | describe the sound; it cannot be switched off |
| Edit refused | source longer than 10 s | trim the source first |
| A fourth subject image is ignored | 3 images, Elements included | drop one, or switch model |
| Vertical 4:5 or square asked | only 16:9 and 9:16 | pick the nearer one and say so |

### When to leave the family

- A silent clip: Kling 2.5 Pro, Luma, Runway or HappyHorse 1.0.
- Many references or a reference clip for motion: SeeDance 2.5 or Kling 3.0 Omni.
- Square or 4:3 output: Kling, SeeDance or Veo.

### Where this comes from

- **vendor**: describing scene, camera movement, light and mood; conversational editing where the change is described and the rest is preserved; extension turn by turn; and the warning about prompting across several videos. Checked against the vendor's own documentation on 2026-11-13.
- **page**: lengths, ratios, qualities, the 3-image budget shared with Elements, the 10 s source limit and the 40 s total are this page's behaviour; the brief wins when it differs.
- **house**: the failure table and the price guidance come from the team's earlier practice and are not vendor-confirmed.

## Version cards

One card per exact model id. A card says only what differs from the family rules above.

### `gemini-omni-1.1-flash`
- Name: Gemini Omni Flash
- Status: active
- Differs: 3 to 10 s, every second; 16:9 and 9:16; 360p, 720p, 1080p and 4K (360p costs about a third of 720p, 1080p about one and a half times, 4K about three times); prompt up to 4000 characters. The vendor has released a successor and will serve this id with it from 2026-12-03; results may shift then, while the limits stay the ones this page offers.
- Pick it for: changing or extending a clip by instruction; a very cheap 360p pass.
- Check: asked to "make the same shot at night" on a finished 8 s clip, a correct answer writes one short change instruction that names what stays, does not re-describe the scene, and says the length stays 8 s.
- Checked: 2026-11-13 (vendor, page)

## Learned in use
_Nothing yet. Approved changes from the team's daily digest are added here._
