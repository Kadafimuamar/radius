# Brief format

Use a new output directory under the active workspace's `.radius/artifacts`, or a local temporary directory when the chat has no workspace. Put the JSON input outside the output directory. Invoke the renderer from the original skill directory so it can find the installed Radius brand assets or their equivalents in the source checkout.

```sh
node "$skill_dir/scripts/render-brief.mjs" "$content_json" "$output_directory"
```

Use plain text in every field. Give the title a specific subject and phrase `question` in the user's terms. The summary is the answer the user should see first. Supply the evidence for each finding in `citations` using one-based source indices. Write `openQuestions` as an empty array when the sources resolve the question. Leave a source's `url` empty if there is no safe link to include. The renderer prints an absolute file URL that can be opened through the Radius CLI.

```json
{
  "title": "A title specific to the decision",
  "question": "What the user wanted to find out",
  "summary": "The conclusion and its most important qualification.",
  "findings": [
    { "title": "A supporting finding", "body": "What the evidence says and why it matters.", "citations": [1] }
  ],
  "openQuestions": [],
  "sources": [
    { "title": "The original page title", "url": "https://example.com/source" }
  ]
}
```

Keep the generated `index.html`, stylesheet, and `brand/` directory together. If the renderer reports that assets are missing, locate the original bundled skill and rerun it there. Report a missing asset instead of substituting another logo.
