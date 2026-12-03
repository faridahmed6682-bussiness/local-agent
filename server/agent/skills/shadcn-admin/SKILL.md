---
name: shadcn-admin-dashboard
description: Clean React 19 + TypeScript + Tailwind v4 + Firebase modular Admin Dashboard starter (Overview, Analytics, Tables, Settings, Auth). Zero mock data, zero Clerk.
---

# Shadcn-Admin Clean Dashboard Starter

Use `server/agent/templates/shadcn-admin/` as the clean starter structure for multi-view SaaS / admin / analytics dashboards running in Vite or in-browser Sandpack React mode.

## Structure
- `src/App.tsx` — responsive sidebar + header navigation (`overview`, `analytics`, `tables`, `settings`, `auth`)
- `src/lib/firebase.ts` — Firebase modular Auth + Firestore client using runtime/environment config with safe unconfigured status fallback
- `src/features/overview.tsx` — real Firestore-backed KPI & transaction overview + interactive add-record form
- `src/features/analytics.tsx` — interactive timeframe selector + computed metric breakdown bars from live records (or honest empty state)
- `src/features/tables.tsx` — searchable, sortable, filterable records table with CSV export
- `src/features/settings.tsx` — workspace & threshold configuration persisted via Firestore (when signed in) or browser storage
- `src/features/auth.tsx` — Firebase Email/Password sign-in, sign-up, and sign-out

## Hard Rules
- **Zero Mock Data**: Do not invent hardcoded fake rows, placeholder customers, or synthetic charts. Show honest loading, empty, and unconfigured states until the user adds real data or connects Firebase.
- **Zero Clerk**: Never import `@clerk/clerk-react`, `@clerk/nextjs`, or any Clerk provider. Authentication uses Firebase Auth or custom server-backed sessions.
- **360px Mobile-First & Accessible**: Collapsible mobile drawer navigation, semantic landmarks (`<aside>`, `<header>`, `<main>`), explicit `<label>` controls, and high-contrast surfaces.
