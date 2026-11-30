# Cram AI

Turn any PDF into a study session — AI-generated quizzes, flashcards, revision notes and key-term glossaries, powered by the OpenAI-compatible endpoint you choose.

**Live:** https://jctansg.github.io/cram-ai/

## Features
- Upload multiple PDFs; text is extracted in-browser with pdf.js
- Four study modes: Quiz (multiple choice with explanations), Flashcards, Revision notes, Key terms
- Three depth levels (Quick / Standard / Deep) controlling output size
- Flip-and-sort flashcards with shuffle and review counts
- Copy generated notes; regenerate or fix malformed AI output
- BYOK settings panel: endpoint URL, API key, model picker, temperature, connection test
- Dark/light theme, installable PWA; twelve UI languages

## Languages
English, 中文, हिन्दी, Español, Français, Bahasa Indonesia, Português, Русский, العربية, 日本語, 한국어, Tiếng Việt — pick a language in the topbar.

## How it works
- Runs entirely in the browser; no backend of its own
- Bring your own key: point it at any OpenAI-compatible `/chat/completions` endpoint — the API key stays in localStorage (`cram-ai.v1`) and requests go straight from your browser to your endpoint
- PDF text extraction uses pdf.js (loaded lazily from cdnjs/jsDelivr); documents are only sent to the AI endpoint you configure

## Run locally
Any static server from the repo root or this folder:
```bash
python3 -m http.server 8000
# → http://localhost:8000/cram-ai/index.html
```

## Structure
```
cram-ai/
├── index.html … vn.html   # one page per language
├── style.css              # all styles
├── app.js                 # application logic (ES module)
├── i18n.js                # dictionaries + t()/applyStaticI18n()
├── sw.js                  # service worker (PWA offline cache)
├── manifest.webmanifest   # PWA manifest
└── icon.svg / og-image.png
```

## License
MIT
