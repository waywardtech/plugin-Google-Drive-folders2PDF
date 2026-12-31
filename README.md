# Drive PDF Consolidator

**Turns Google Drive folders into PDFs, in your browser.** Tick the files and folders you want. It makes a PDF of each file with a cover page, and can combine everything into one PDF, split into numbered volumes.

![The tool with a sample project open: two folders and a document ticked, and the output settings beside them](docs/screenshot.png)
<sub>Shown with sample data.</sub>

**[Open the tool](https://waywardtech.github.io/plugin-Google-Drive-folders2PDF/)**. Before it can read your Drive, it needs a Google client ID of your own: a free, one-time setup, [explained below](#setup-one-time). There is no server, and your files go only between your browser and Google.

Each cover page shows the file's name, folder, type, page count and the time it was made.

- `gdrive_pdf_generator.html` + `gdrive_pdf_generator.js` — the app entry point, running 100% client-side either as a Chrome extension (`manifest.json`) or hosted over HTTPS (not `file://`).

Keep `gdrive_pdf_generator.js` and the bundled `vendor/` directory beside `gdrive_pdf_generator.html` when hosting. Local PDF links remain available until Reset or page close. Drive cleanup runs only when every input succeeds.

## Install as a Chrome Extension (unpacked)

1. Download `plugin-Google-Drive-folders2PDF.zip` from [GitHub Releases](https://github.com/waywardtech/plugin-Google-Drive-folders2PDF/releases/latest) and unzip it (so `manifest.json` is directly inside the extracted folder).
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json`.
3. Click the **Drive PDF Consolidator** toolbar icon to open the app in a tab.
4. Open **Setup notes** in the app and copy the shown `https://<extension-id>.chromiumapp.org/` URL into your Google OAuth Web client's **Authorised redirect URIs**. (Note: moving the unpacked folder or publishing to the Chrome Web Store changes the extension ID, so update the redirect URI if the ID changes.)

## Features

- Google sign-in and Drive browsing with drill-down folders and search
- Select individual files and/or whole folders (folders are expanded recursively)
- Inputs: PDF, Google Docs/Sheets/Slides/Drawings (exported to PDF), JPEG, PNG (other types are skipped and listed)
- Pages per volume: 200–999 (`Name_001.pdf` … `Name_999.pdf`; single-volume outputs have no suffix)
- Consolidated PDF (also split into volumes) with a chosen output name
- Save directly to a Drive folder or download locally
- Optional clean-up of generated per-file PDFs after consolidating

## Setup (one time)

1. In Google Cloud Console, create a project and enable the **Google Drive API**.
2. OAuth consent screen: External, add your Google account as a test user. Scopes: Drive, `openid`, `email`, `profile`.
3. Credentials → Create credentials → **OAuth client ID** → Web application.
4. Authorised JavaScript origins (for web hosting): the origin the page is served from, e.g. `https://waywardtech.github.io` (no path; `file://` is not accepted by Google). If running as a Chrome extension, add the `https://<extension-id>.chromiumapp.org/` URL shown in the app's Setup notes under **Authorised redirect URIs** instead.
5. Open the page and paste the client ID (stored in your browser only, or set `CONFIG.clientId` in `gdrive_pdf_generator.js`).

## Limits

- Everything runs in the browser; very large selections use significant memory.
- Google's PDF export is capped at 10 MB per file.
- The `drive` scope is classed as restricted by Google; personal use in testing mode works, while public multi-user deployment requires Google OAuth verification.

## License

[MIT License](LICENSE) © 2026 Daniel Teixeira-Gomes.
