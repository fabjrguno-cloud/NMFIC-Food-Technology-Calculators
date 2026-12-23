# NMFIC Technical Researcher's Portal

This bundle can run as a standalone website without Google Apps Script. It serves the existing calculator portal with a small Node.js API for administrator login, sessions, researcher identification, and activity logging. Data is saved to `data/store.json`.

## Run locally

Install Node.js 18 or newer. From this folder, open PowerShell and set an administrator password of at least 12 characters:

```powershell
$env:NMFIC_ADMIN_USERNAME = "USTP_NMFIC"
$env:NMFIC_ADMIN_PASSWORD = "choose-a-strong-password"
npm start
```

Open `http://localhost:3000`. If no username is provided, `USTP_NMFIC` is used. Do not use the former Apps Script password.

The application creates `data/store.json` automatically. Back up this file regularly. Do not publish it or commit it to source control.

## Deploy as a website

Deploy this folder to a Node.js host that supports Node 18 or newer. Configure `NMFIC_ADMIN_USERNAME` and `NMFIC_ADMIN_PASSWORD` as server environment variables, and configure a persistent writable disk for `NMFIC_DATA_DIR` (defaults to `data`). The host must provide HTTPS for public access. The JSON file store is intended for a single running server instance; use a managed database if you need multiple instances or higher-volume use.

No Google Sheets connection or Apps Script deployment is required.
