# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users and Purpose

The domain plans describe an internal investment-team tool for analysts, associates, principals, and partners. Knowledge & Search helps them store documents and notes and eventually retrieve evidence with cited answers.

## Scope and Constraints

The user confirmed `apps/web` as the product surface for this implementation. The initial slice is the source library, uploads, and versioned notes, following `docs/prds/knowledge-search.md`. Retrieval and generated answers are later stages. The existing Next.js, PostgreSQL, and hexagonal module boundaries apply. Shared rollout requires authenticated firm membership.

## Evidence

Domain plans in `docs/prds/` describe the workflows. No research documents or customer evidence are supplied; the library starts empty. Preserve the investment tools' existing typography and teal accent. The public website and account surfaces use the preserved NextGen navy and blue design in `DESIGN.md`.

## Application ownership

`apps/web` also owns the public website, Clerk sign-in/sign-up and `/dashboard/`, migrated from the retired standalone replica. Source library UI stays in this app alongside the existing backend.
