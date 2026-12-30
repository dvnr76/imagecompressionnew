# WebP Converter

Turns images into small WebP files that still look clear. It runs entirely on your computer, so no images are uploaded anywhere.

## Quick start

```
npm install
npm start
```

Open the address it prints (http://localhost:3000, or the next free port).

## What it does

- **Passport photo mode:** finds the face, crops a head-and-shoulders square and replaces the background. It keeps the face sharp and fits each file under a size limit (default 250×250, ≤ 5 KB).
- **Any image mode:** keeps the whole picture and converts it to WebP at a quality or file size you choose.
- **Batch friendly:** drag in hundreds of images. A live progress panel shows speed and time left, and you can stop and continue.
- **Compare:** click any image to see the original and the WebP side by side.
- **Bulk rename:** build rename steps (presets, cut before/after a character, find & replace, templates, case and more), preview them, then apply.
- **Download:** save single files or everything as a named `.zip`.

## Command line

```
node convert-face-webp.js <inputDir> <outputDir>
```

See [FACE-WEBP-README.md](FACE-WEBP-README.md) for how the face-aware pipeline works and its settings.
