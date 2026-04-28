# Document AI Fiori OCR App

A minimal SAP Fiori (UI5) application that uploads documents to SAP Document Information Extraction and displays the extracted structured data.

## Architecture

```
Browser (UI5 Fiori)
       │  fetch /api/…
       ▼
server.js (Express proxy)          ← handles OAuth + CORS
       │  HTTPS + Bearer token
       ▼
SAP DOX API (eu12)
```

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Start the proxy server (serves UI + proxies API calls)
npm start
```

Open **http://localhost:3000** in your browser.

## Usage

1. Select a **Document Type** (Invoice, Payment Advice, Purchase Order, Business Card)
2. Click **Browse** and choose a PDF, PNG, JPG, or TIFF file (max 10 MB)
3. Click **Extract**
4. Wait for the job to complete — the app polls every 3 seconds
5. View extracted **Header Fields** and **Line Items** with confidence scores
6. Click **Show Raw JSON** to inspect the full API response

## File Structure

```
├── server.js            # Express proxy: OAuth + DOX API calls
├── package.json
├── ui5.yaml             # UI5 tooling config (optional, for ui5 serve)
└── webapp/
    ├── index.html
    ├── Component.js
    ├── manifest.json
    ├── controller/
    │   └── Main.controller.js   # Upload, polling, result processing
    ├── view/
    │   └── Main.view.xml        # Upload form + results tables
    └── i18n/
        └── i18n.properties
```

## Supported Document Types

| Type | Extracts |
|------|---------|
| Invoice | Document number, date, amounts, tax, sender/receiver, line items |
| Payment Advice | Payment date, amount, reference |
| Purchase Order | PO number, delivery date, buyer/seller info, line items |
| Business Card | Name, email, phone, company, job title, address |
