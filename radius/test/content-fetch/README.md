# content-fetch tests

This directory holds the test surface for the tab-context pipeline: what a page
becomes once Radius fetches it, and how that content reaches the agent prompt.

Run the suite from the repository root:

```sh
pnpm --dir radius test:content-fetch
```

The script runs the files listed in `radius/package.json` with the same
`tsx --tsconfig tsconfig.test.json --test` runner the other `test:*` scripts use.
Two files are excluded because they fail today:

- `phase-2/multi-tab-mention.test.ts`: "All open tabs" is not emitted for 2+ tabs.
- `prompt-builder/tab-context.test.ts`: `preparePiPrompt anchors side mode to attached internal Radius pages` expects a `[Side Mode]` section that `preparePiPrompt` does not emit.

## Layout

- `fixtures/<name>/` — captured site fixtures (`raw.html`, `golden.md`,
  `metadata.json`, optional `screenshot.png`). Use `tools/replay-fixture.ts`
  to compare the current extractor output with the saved result.
- `chat-fixtures/<name>/` — captured chat-input fixtures (`mentions.json`,
  `open-tabs.json`, `user-message.txt`, and a `prompt.txt` once
  `tools/snapshot-prompt.ts` has run).
- `tools/` — three TypeScript helpers, each documenting its own arguments at the
  top of the file: `bench.ts`, `replay-fixture.ts` and `snapshot-prompt.ts`.
- `extractors/`, `fetchers/`, `pdf/`, `cache/`, `integrations/`, `phase-1/`,
  `phase-2/`, `prompt-builder/`, `reader/`, `sources/`, `tool-allowlist/` — the
  slices the suite is organised by.

## Tools

Every helper runs through `tsx` with the test tsconfig, from the `radius/`
directory, because the pipeline modules import through the `@shared/*` and
`@main/*` path aliases a bare `node --experimental-strip-types` cannot resolve:

```sh
pnpm exec tsx --tsconfig tsconfig.test.json test/content-fetch/tools/replay-fixture.ts <name> [--write-golden] [--extractor=<name>]
pnpm exec tsx --tsconfig tsconfig.test.json test/content-fetch/tools/snapshot-prompt.ts <name>
pnpm exec tsx --tsconfig tsconfig.test.json test/content-fetch/tools/bench.ts <fixture|url>
```

`replay-fixture.ts` feeds a fixture's `raw.html` through the routed extractor, or
the one named with `--extractor`, and diffs the result against `golden.md`;
`--write-golden` rewrites the golden file instead. `snapshot-prompt.ts` runs
`preparePiPrompt` over an authored chat fixture and writes `prompt.txt`.
`bench.ts` times a fixture or a URL through the same path.

## Adding a new fixture

From `radius/`, save the page HTML in `test/content-fetch/fixtures/<name>/raw.html`.
Create `metadata.json` in the same directory. Set `url` to the captured page's
URL so the replay tool can select the extractor. For example, a fixture named
`example-article` could use the following metadata.

```json
{
  "fixtureName": "example-article",
  "url": "https://example.com/article",
  "status": "captured",
  "matchedExtractor": null,
  "capturedAt": null
}
```

Run the first command once to save the current output to `golden.md`. Review
that file and edit it to match the expected output. Use the second command
to compare the extractor output with the saved file.

```sh
pnpm exec tsx --tsconfig tsconfig.test.json test/content-fetch/tools/replay-fixture.ts <name> --write-golden
pnpm exec tsx --tsconfig tsconfig.test.json test/content-fetch/tools/replay-fixture.ts <name>
```

`test:content-fetch` does not automatically replay fixtures or check `golden.md`.
For CI coverage, add a regression case to an existing extractor test, or add a
new test file and list it in the `test:content-fetch` script in `radius/package.json`.

## Adding a new chat fixture

Hand-author `chat-fixtures/<name>/mentions.json`, `open-tabs.json` and
`user-message.txt`, then write the prompt:

```sh
pnpm exec tsx --tsconfig tsconfig.test.json test/content-fetch/tools/snapshot-prompt.ts <name>
```

Compare two snapshots by diffing their `prompt.txt` files.
