---
name: prompt-editor
description: Write and review a Stvorio image or video prompt on a Senka page with the exact reference media that will be sent, then send the approved package into the folder. Triggers include "napravi prompt", "pokaži prompt", "izmeni prompt" and "pošalji".
---

# Prompt editor

Write and review a Stvorio generator prompt on a Senka page, with the exact references that will travel with it, then send that approved package into the Stvorio folder.

The page is the approval preview, not a second editor. Before publishing it, finish both parts of the package:

1. the prompt text;
2. every selected reference image or video, in the order that will be sent.

Never show a text-only preview and postpone choosing references until the person clicks **Pošalji**. If the generation will use media, the preview must already show that media. The page has one action only: **Pošalji**. The person asks for additions or changes in the chat; that produces a new version of the same preview.

## One record per folder

Page id: `prompt-<folder id>` (lowercase UUID). Its shared data is:

```jsonc
{
  "draft": {
    "folderId": "…",
    "folderTitle": "…",
    "eventTitle": "…",
    "generator": "image|video",
    "model": "optional",
    "limit": 4000
  },
  "versions": [
    { "n": 1, "text": "…", "at": "ISO", "from": "senka|generator|copilot|person", "note": "one-line summary" }
  ],
  "current": 1,
  "refs": [
    {
      "tag": "#image1",
      "url": "https://…",
      "thumb": "https://…",
      "role": "what this reference controls",
      "type": "image|video",
      "from": "upload|url|stvorio|element|generator"
    }
  ],
  "published": [],
  "sendRequest": { "id": "…", "version": 1, "generator": "image|video", "at": "ISO", "state": "queued|sending|done|failed" }
}
```

The page renders refs above the prompt as media cards and type/tag pills, and renders the same tags inline in the text. `role` is the plain-language alt/meaning; `from` is the source label. Store URLs and thumbnails only, never binary media.

`versions` is append-only. Always `page_data get` before changing an existing page, then merge the complete `versions`, new `current`, and complete `refs` you intend the person to approve. Publishing the same page id with no data refreshes its HTML without replacing the record.

## Prepare a preview

1. Find the folder with `list_copilot_sessions`; create it only when the person asked for a new folder.
2. Choose one target generator, image or video, from the request. When the request is genuinely ambiguous, default to video; do not create two send buttons.
3. Resolve references before writing the preview:
   - pasted local pictures: `upload_asset` init → upload → complete, then use the returned URL;
   - URLs from the person: use them as given;
   - Stvorio media: read the folder/session/library and select the concrete URLs now;
   - Elements: use the Element’s actual reference and name it with `@Name`.
4. Assign tags in the exact order used by the target generator: image `#image1..N`; video `#startFrame` / `#endFrame` when requested, then `#ref1..N`; videos `#video1..N`. Never create a tag without a matching ref.
5. Write the prompt with every selected ref cited where it matters. Keep it within the generator limit.
6. Publish or update the page with the whole package. A ref uses `from: "generator"` only when that exact media is already present in the open generator; every other selected ref must remain attachable on send.
7. Return the page link. Do not add chat action buttons for editing or sending; the visible page already has the single **Pošalji** button.

## Revise from the chat

When the person says what to add, remove or change:

1. Read the current page data.
2. Resolve any new or removed media first; do not leave the old media card in the preview.
3. Append one new version with a short `note` for **Ukratko**, set it as `current`, and replace `refs` with the exact reviewed set.
4. The same open page refreshes from shared data. The person sees the new text and media without another page or an “Izmeni” button.

## Send

The page’s **Pošalji** writes `sendRequest`. Senka’s daemon sends that named version through `create_stvorio_prompt`:

- `project_id`: `draft.folderId`;
- `generator`: the page target;
- `prompt`: exactly the current displayed version;
- `reference_images`: the displayed refs that are not already held by the generator, in displayed order;
- `note` and `summary`: short receipts only.

The daemon appends `published[]` only after the tool succeeds. The Stvorio page applies the same prompt and reference list; it never chooses or discovers another image after approval. If a waiting prompt was replaced, say so.

## Copilot-fed pages

A Stvorio Copilot turn may populate the same page from the generator state. Generator-origin refs are synchronized to the current generator inventory: references removed from the generator disappear from the preview, and references still there are marked `from: "generator"` so send does not attach duplicates.

## Not this skill

Generating credits-consuming media, deleting assets, or saving anything to the Library. The person still starts generation on Stvorio unless they explicitly asked the MCP to generate.
