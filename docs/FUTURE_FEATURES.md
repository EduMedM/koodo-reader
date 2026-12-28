# Future features

Things Koodo Pro offers that this fork doesn't have today, and how we could build our own version. Written 2026-12-24. Nothing here is decided or scheduled: it's a list to pick from, after the Google Drive sync works.

None of these can reuse Koodo's version, which runs on Koodo's paid servers. The screens for most of them are still in the code, hidden (they show only when `isAuthed`), so we would mainly replace the part that calls the server.

**Size:** S = small, M = medium, L = large. These are rough, made from reading the code. **Cost** is what using the feature would cost you.

## Suggested order

| # | Feature | What you'd get | Size | Cost |
| --- | --- | --- | --- | --- |
| 1 | [Find book details online](#1-find-book-details-online) | Fill in cover, author, description and publisher automatically | S–M | Free |
| 2 | [Whole-book translation](#2-whole-book-translation) | The translation under each paragraph, or instead of it | M | Your AI key, or a translation plugin |
| 3 | [Word definitions while reading](#3-word-definitions-while-reading) | Short meanings next to difficult words, by language level | M | Your AI key |
| 4 | [Clean up book titles with AI](#4-clean-up-book-titles-with-ai) | Turn messy file names into a proper title and author | S | Your AI key (very little) |
| 5 | [Import from Google Drive](#5-import-from-google-drive) | Pick EPUBs already in your Drive, without downloading them first | M | Free |
| 6 | [Reading aloud with several voices](#6-reading-aloud-with-several-voices) | Different voices for the narrator and characters | M | Your AI key |
| 7 | [Send to Kindle](#7-send-to-kindle) | Send a book from the app to a Kindle | M | Free |
| 8 | [Other cloud services](#8-other-cloud-services) | Sync through WebDAV, Dropbox, OneDrive… instead of Google Drive | L | Free |

Number 1 comes first because it's free and helps most with a large collection of EPUBs. Numbers 2, 3, 4 and 6 share one building block (see [Shared groundwork](#shared-groundwork)), so after the first one the others get easier.

## Already covered without Pro

These were on Koodo's Pro list too, but the app has another way to do them:

| Koodo Pro feature | In this fork |
| --- | --- |
| Sync between devices | Your own Google Drive (not yet tested with a real account) |
| Translate selected text | 24 translation plugins, or your own AI key |
| Dictionary | 21 dictionary plugins, offline dictionaries, or your own AI key |
| AI assistant (ask about the book, summaries) | Your own AI key: *Settings › AI service* |
| Natural voices | Your computer's voices, or 18 voice plugins (many need an account with that service) |
| Text recognition for scanned pages | System and Paddle OCR, or 16 OCR plugins |

These come from the original app and don't use Koodo's login. We haven't tried each one.

## The features

### 1. Find book details online

- **Today:** the "Get metadata" button in the book editor is hidden.
- **How:** search a public book database, such as Open Library or Google Books, by title, author or ISBN. Show the results in the existing window; you choose one.
- **Watch out:** the results vary by language, so we may want two sources. Check their usage limits first.
- **Code:** `getBookMetadata` in `src/utils/request/reader.ts`; `metadataDialog`; button in `editDialog`.

### 2. Whole-book translation

- **Today:** the translation button in the reading toolbar is hidden.
- **How:** the reading page already hands over the visible paragraphs, places the translated text, and saves results so nothing is translated twice (desktop only). We'd replace the server call with your AI key or a translation plugin.
- **Watch out:** a whole book is a lot of text, so it needs a clear cost warning and a limit. The phone version would also need its own saved results.
- **Code:** `handleBatchTranslation` in `src/containers/pageWidget/component.tsx`; `getBatchTrans`; `studyLangDialog`.

### 3. Word definitions while reading

- **Today:** hidden, in the same menu as whole-book translation. Koodo's version supports English, Chinese and Japanese, with levels such as N3 or HSK3.
- **How:** ask the AI which words on the page are above your level, with a short meaning for each. For Japanese and English, an offline dictionary plus a word-level list could do it for free.
- **Watch out:** the answer must match the format the reading page expects.
- **Code:** `handleWordDefinition` in `pageWidget/component.tsx`; `getWordDefinitions`; `studyLangDialog`.

### 4. Clean up book titles with AI

- **Today:** the "Recognize title with AI" button is hidden, and the option to do it on import was removed.
- **How:** one short question to your AI provider per book.
- **Watch out:** when importing many books, it should ask before running on all of them.
- **Code:** `analyzeBookTitle`; `editDialog`; `analyzeBookMetadata` in `importLocal`; the `isAIAnalyzeTitle` entry removed from `src/constants/settingList.tsx`.

### 5. Import from Google Drive

- **Today:** hidden. The workaround is Google Drive for desktop plus "Import folder".
- **How:** Google's own file picker. It gives the app access only to the files you choose, so the current limited permission still works.
- **Watch out:** the picker is a web page. On desktop it needs a small page of ours to open in the browser, because Koodo's version uses Koodo's website.
- **Code:** `src/utils/file/googlePicker.ts`; `importDialog`. Also milestone M5 in [GDRIVE_SYNC_DESIGN.md](GDRIVE_SYNC_DESIGN.md#10-milestones-each-ends-with-a-verifiable-check).

### 6. Reading aloud with several voices

- **Today:** hidden. The voice choices for narrator, man, woman and child already exist.
- **How:** ask the AI who is speaking in each sentence. The existing player then switches voices.
- **Watch out:** it adds a wait and a cost for each chapter, and AI will sometimes pick the wrong speaker.
- **Code:** `getSplitSentence`; the multi-role part of `src/components/textToSpeech/component.tsx`.

### 7. Send to Kindle

- **Today:** on Koodo's Pro list, but there is no code for it in this version. It would be new.
- **How:** the simple version opens Amazon's Send to Kindle page with the book's file ready. The full version sends an email to your Kindle address.
- **Watch out:** the email version needs your email account's sending details, stored safely.

### 8. Other cloud services

- **Today:** hidden, because even the ones that need no Koodo service at all (WebDAV, a local folder) save their password through Koodo's server.
- **How:** store those details on your device, as we do for Google Drive. WebDAV and "local folder" are the easy ones. Dropbox and OneDrive each need their own sign-in setup, like the one for Google.
- **Watch out:** only worth it if you want to leave Google Drive or have a second copy.
- **Code:** `encryptToken`/`decryptToken` in `src/utils/request/thirdparty.ts`. See [EXISTING_SYNC_ANALYSIS.md §12](EXISTING_SYNC_ANALYSIS.md#12-seams-our-fork-can-use-no-bundle-edits).

## Shared groundwork

Features 2, 3, 4 and 6 all need the same thing: a function that sends text to **your own AI provider** and gets a structured answer back. The app already stores your providers (`aiModelConfig`) and can stream chat replies (`chatStream` in `src/utils/request/common.ts`). What's missing is a version that returns a complete, checked answer, plus cost limits. A model running on your own computer could make these free; that needs testing.

AI keys aren't synced on purpose, so each device needs its own.

## Not planned

- **Official AI voices and quotas:** they exist only on Koodo's servers.
- **"Pro on all platforms" and "priority support":** Koodo account benefits, not features.

Other ideas that aren't from Pro, such as shelves from subfolders and the home-screen icon on the phone, are in [GDRIVE_SYNC_DESIGN.md](GDRIVE_SYNC_DESIGN.md) (§12 Q12 and §13).
