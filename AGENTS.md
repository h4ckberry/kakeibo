# Kakeibo Project Rules

## Project Overview

This is **kakeibo**, a household expense tracking tool that:
1. Receives receipt images as input
2. Uses AI (Azure OpenAI via `@ai-sdk/openai`) to analyze and structure transactions
3. Writes structured data to Google Sheets, grouped by fiscal year (April-March)
4. Moves processed images from Google Drive inbox to a processed folder
5. Runs as a Cloud Run Job orchestrated by Google ADK (`@google/adk`)

## Technology Stack

- **Runtime**: Bun + TypeScript (ES Modules, top-level await enabled)
- **AI/LLM**: `@ai-sdk/openai` with Azure OpenAI endpoint
- **Agent Framework**: Google ADK (`@google/adk`)
- **Validation**: Zod
- **GCP Services**: Cloud Run Jobs, Google Sheets API, Google Drive API, Parameter Manager
- **Auth**: GCP Service Account (via `google.auth.GoogleAuth` default credentials)
- **Config**: YAML loaded from GCP Parameter Manager
- **Lint/Format**: Biome
- **Test**: Bun Test
- **Container**: Docker

## TypeScript / Bun Conventions

### Module Imports
- `verbatimModuleSyntax` is **enabled** with `module: "Preserve"`, `moduleResolution: "bundler"`, and `allowImportingTsExtensions: true`. Always use `import type { Foo }` for type-only imports, separate from value imports.
- When both type and value are needed from the same module, split them:
  ```typescript
  import type { sheets_v4 } from 'googleapis';
  import { google } from 'googleapis';
  ```

### Top-Level Await
- Bun supports top-level await. Entry points like `src/index.ts` use it directly: `await runCloudRunJob();`

### Bun APIs
- Use `Bun.file()` for file I/O instead of `fs/promises` where appropriate.

### Strict TypeScript
- `strict`, `noUncheckedIndexedAccess`, `noFallthroughCasesInSwitch`, `noImplicitOverride` are enabled.
- Always handle `undefined` from array index access or optional chaining.
- Prefer `reduce<AccumulatedType>()` with explicit generic to ensure type safety during iteration.

### Nullish Coalescing
- Prefer `??` and `??=` over `||` for default values. Example: `fiscalYearGroups[fiscalYear] ??= [];`

## Code Style

### Naming
- **Interfaces / Types**: PascalCase (e.g., `Transaction`, `KakeiboBatchConfig`)
- **Functions / Variables**: camelCase
- **Constants**: UPPER_SNAKE_CASE (e.g., `SHEET_HEADER`, `UNKNOWN_DATE`)
- **Custom Errors**: PascalCase ending with `Error` (e.g., `UnreadableReceiptError`)

### Error Handling
- Define custom Error classes extending `Error` for domain-specific errors.
- Always set `this.name` in custom error constructors.
- Use `errorToMessage(error)` from `src/logger.ts` to safely stringify errors for logging (never throw raw objects).
- Chain errors with `{ cause: error }` for traceability.

### Logging
- Use the `log()` function from `src/logger.ts` for all logging.
- Output structured JSON logs with severity (`INFO` | `WARN` | `ERROR`), timestamp, message, and optional payload.
- Never log sensitive values (API keys, tokens, spreadsheet IDs). The logger automatically redacts keys matching `/api[_-]?key|token|secret|password|credential|spreadsheet[_-]?id/i`.

### Functional Style
- Prefer pure functions and immutable patterns.
- Use `.map()`, `.filter()`, `.reduce()`, `Object.entries()` instead of imperative loops where possible.
- Avoid classes for business logic; use plain functions and interfaces.

## Zod Conventions

- Define Zod schemas alongside their inferred types: `export const FooSchema = z.object({...}); export type Foo = z.infer<typeof FooSchema>;`
- Use `.strict()` for objects that should reject unknown keys.
- Use `.min(1)` for required strings.
- Use `.regex()` for date/ID format validation.
- Reuse schemas: `TransactionsSchema = z.array(TransactionSchema).min(1)`.

## ADK Agent Conventions

- ADK root agent is re-exported from `src/agent.ts` as `rootAgent`.
- The actual agent definition lives under `src/agents/adk/` (e.g., `workflow.ts`).
- The batch orchestration logic lives in `src/services/batch.ts`, invoked by the runtime entry point.

## Security

- All environment variables must be validated in `src/env.ts` using Zod before use.
- Do NOT hardcode credentials, API keys, or service account JSON in source code.
- User-specific configs (spreadsheet IDs, folder IDs) are loaded from GCP Parameter Manager at runtime.
- Service account credentials rely on the GCP metadata server or mounted key file in Cloud Run.

## File Organization

```
src/
  index.ts              — Entry point (top-level await)
  agent.ts              — ADK root agent re-export
  env.ts                — Environment variable validation
  types.ts              — Shared Zod schemas and TypeScript types
  logger.ts             — Structured JSON logging + sensitive data redaction
  runtime/
    run-cloud-run-job.ts — Cloud Run Job execution orchestrator
  services/
    batch.ts            — Main batch workflow (list → analyze → append → move)
    receipt.ts          — Receipt image AI analysis via generateObject
    sheets.ts           — Google Sheets read/write, fiscal year sheet creation
    drive.ts            — Google Drive file listing, download, move
    config.ts           — GCP Parameter Manager YAML loading
    context.ts          — Build kakeibo context (categories + few-shot examples)
    prompts.ts          — Load prompt templates from prompts/*.md
    analyze-page.ts     — Analyze one page and re-read it once if checks fail
    review.ts           — Receipt checks (total, dates, legibility) → 要確認
    pdf.ts              — Extract page images from scanned PDFs
    notify.ts           — LINE push report after each run
    run-history.ts      — Run history JSON in GCS (runs/user=/date=/)
  web/                  — LINE MINI App (Cloud Run Service kakeibo-web)
    server.ts           — Bun.serve routes: /, /api/me, /api/dashboard
    auth.ts             — LIFF ID token verification + lineUserIds authorization
    dashboard.ts        — Read Sheets / Drive / GCS for the dashboard
    aggregate.ts        — Pure aggregation helpers
    env.ts              — Service env validation (separate from src/env.ts)
    public/             — index.html, app.js, style.css (no framework)
  scripts/
    rich-menu.ts        — Rich menu definition
    setup-rich-menu.ts  — Register the rich menu (run inside the Job)
  tests/
    *.test.ts           — Bun Test files
prompts/
  *.md                  — LLM prompt templates (with {{VARIABLE}} substitution)
assets/
  rich-menu.svg/.png    — Rich menu image (edit the SVG, render to PNG)
docs/lld/line-integration.md — LINE / run history / mini app spec
```

- The repository is **public**. Never commit real channel IDs, URLs, bucket names or LINE user IDs in docs; keep them in `docs/**/*.local.md` (git-ignored).

## Prompt Templates

- Prompts are stored as Markdown files in `prompts/`.
- Variables are substituted with `{{KEY}}` syntax via `loadPrompt(name, variables)`.
- Prompt names are defined as a const tuple (`PROMPT_NAMES`) and validated at runtime.

## Testing

- Use Bun's built-in test runner: `bun test`.
- Test files are co-located under `src/tests/` (not alongside source files).
- Import test utilities from `bun:test`: `import { describe, expect, test } from 'bun:test';`.

## Lint / Format

- Run `bun run check` for TypeScript type checking (`tsc --noEmit`).
- Run `bun run lint` for Biome linting.
- Run `bun run format` for Biome auto-fix.
- Never commit with unresolved lint/type errors.

### Biome Configuration
- `quoteStyle`: `"single"` — Use single quotes for strings.
- `indentStyle`: `"space"`, `indentWidth`: `2` — Use 2 spaces for indentation.
- `organizeImports`: `"on"` — Imports are automatically organized and sorted.

## GCP / Deployment

- Application runs as a Cloud Run Job triggered on a schedule.
- Docker image is built from `Dockerfile` in repo root.
- CI/CD is managed via GitHub Actions (`.github/workflows/`).
- Deployment uses OIDC authentication (Workload Identity Federation) — no long-lived service account keys in CI.
