# GSSG Manager design guide

## Overview

Design for an officer finding a record, checking its evidence, and taking the next permitted action. Use [PRODUCT.md](PRODUCT.md) for workflow and audience. Screen preferences change the application, not the language, orientation or measurements of an official form.

**Reading the chapters:** Unqualified source paths are relative to `frontend/src/`; Markdown links are relative to the file containing them. Quoted CSS values and class names describe the implementation, not rounded design approximations. Examples start in light theme and LTR; dark and RTL differences are called out where they affect the result.

## Colors

Use the [theme tokens](frontend/src/index.css), not a sampled hex value. Navy identifies primary actions; brand red is an accent, not a substitute for the destructive-action or warning tokens. Pair status colors with text or a recognizable shape. Check both themes.

## Typography

English UI uses Inter; Arabic UI uses Lenos with Noto Sans Arabic fallback. Use tabular figures for comparable numbers, and isolate references and time ranges in mixed-direction text. [§1 Foundations](docs/design/01-foundations.md) covers type, focus, RTL and the wordmark.

## Layout

Use the [§3 shell](docs/design/03-chrome.md) and [§6 phone navigation](docs/design/06-phone-navigation.md) rather than inventing page-local navigation. Retain the task and its permitted actions when a pane becomes a phone sheet. See [§4 Dashboard and reporting](docs/design/04-dashboard.md) for the widget grid, profile-controlled weather and fixed-format report paper.

## Components

- [§2 Buttons and actions](docs/design/02-button-system.md): choose a control by what it does; distinguish missing permission from an unavailable action.
- [§5 Motion](docs/design/05-animation.md): route entrances, sheet transitions and reduced motion.
- [§7 Ledger and Books](docs/design/07-ledger-books.md): personal routing queues, reading a book, and shared record menus.
- [§8 Store delivery scanning](docs/design/08-store-delivery-scan.md): capture, correct, confirm and recover from attachment failure.

## Numbered section lookup

Use the chapter number above for older `§N.M` references:

- **§1:** 1.1 color tokens · 1.2 typography · 1.3 spacing and layout · 1.4 radius · 1.5 motion tokens · 1.6 focus · 1.7 RTL · 1.8 wordmark.
- **§2:** 2.1 shared button variants and sizes · 2.2 cards · 2.3 rows · 2.4 inline links · 2.5 pills · 2.6 navigation links · 2.7 icon buttons · 2.8 disabled states.
- **§3:** 3.1 TopNav · 3.2 text size · 3.3 language · 3.4 theme · 3.5 notifications · 3.6 account menu · 3.7 privacy lock · 3.8 toasts.
- **§4:** 4.1 page shell · 4.2 hero · 4.3 records, approvals and mail widgets · 4.4 workforce and operational widgets · 4.5 widget frame · 4.6 service gallery and quick actions · 4.8 list rows · 4.9 customization · 4.10 monthly inmate report.
