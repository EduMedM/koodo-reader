/// <reference types="vite/client" />

// Google Drive folder sync OAuth clients (set in the git-ignored .env.local,
// see .env.example and docs/GDRIVE_SYNC_DESIGN.md §5.1)
interface ImportMetaEnv {
  readonly VITE_GDRIVE_DESKTOP_CLIENT_ID?: string;
  readonly VITE_GDRIVE_DESKTOP_CLIENT_SECRET?: string;
  readonly VITE_GDRIVE_WEB_CLIENT_ID?: string;
}
