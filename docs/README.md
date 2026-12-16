# Radius documentation

This directory is the authoritative Mintlify source for the Radius CLI and project
settings documentation. It is maintained directly in the Radius monorepo.

The Mintlify scaffold was imported from the former standalone documentation
repository at revision `1a96de734e92aabf5ddbcd3710ca64034cc86291`.
This monorepo is now the source of truth; the old documentation content and
sync workflow are intentionally not retained.

## Public audience assumptions

Write public pages for someone who has installed Radius but may have installed
nothing else:

- Do not require Node.js, pnpm, Homebrew, jq, or a source checkout.
- Prefer the terminal built into Radius for the first-run experience.
- Describe automatic first-launch terminal setup as the primary path and
  **Radius → Repair Terminal Command…** as its fallback.
- Document only behavior that has shipped in the product.

## Information architecture

- **Agents** contains user-facing setup guidance for bundled agent runtimes,
  including how to choose an authentication lane.
- **Radius CLI** contains installation, command, automation, and cookbook pages.
- **Project settings** contains environment, Git, worktree, lifecycle-script,
  and TOML reference pages.
- Keep transport, credential-storage implementation, protocol, IPC, and
  browser-engine internals out of the public Mintlify site.

## Preview locally

From the repository root:

```bash
pnpm docs:dev
```

The preview is available at `http://localhost:3000` by default.

## Validate

```bash
pnpm docs:validate
pnpm docs:links
```

## Deploy with Mintlify

Connect this monorepo in Mintlify and set the documentation directory to
`docs`. Mintlify will then build this `docs.json` and the MDX pages in this
directory.

The public documentation URL is `https://radiusbrowser.com/docs`. Mintlify is
configured to host at the `/docs` subpath. Keep the Mintlify custom domain and
site identifier in sync when changing the public documentation URL.
