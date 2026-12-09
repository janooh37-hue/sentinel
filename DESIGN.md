# GSSG Manager design guide

## Overview

Design for an officer finding a record, checking its evidence, and taking the next permitted action. Use [PRODUCT.md](PRODUCT.md) for workflow and audience. Screen preferences change the application, not the language, orientation or measurements of an official form.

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
