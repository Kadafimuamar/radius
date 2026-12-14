---
name: radius-workspace-setup
description: Set up Radius Spaces and project groups from the user's existing agent development environment (ADE) or code editor.
---

# Set up a Radius workspace

Use computer-use tools to discover how the user organizes projects in their existing ADE. Start with the app they named. Otherwise inspect running editors and ADEs, including Codex when available. Use visible projects and recent workspaces to identify the environment they use. Resolve setup details from the apps and Radius itself. If a placement remains ambiguous, finish the other projects and report which one is pending.

## Discover the existing workspace

In Codex, read the project headings in the sidebar and expand collapsed sections as needed. In other apps, inspect the workspace switcher, sidebar groups, or recent-project picker. Use these views to identify project names, which projects belong together, and the active workspace.

When a sidebar shows only a display name, use the app's folder details or Reveal in Finder action if available. Cross-check the path against another editor's recent folders or an existing Radius project group. When projects share a name, match by resolved path. Check Git roots to avoid listing several subfolders of one repository. Preserve distinct worktrees when the user uses them separately. The folders and repositories stay in place.

For Cursor and VS Code on macOS, **Open Recent** is the primary list. If computer use is unavailable or the recent list omits paths, read only the `history.recentlyOpenedPathsList` key from the chosen editor's `User/globalStorage/state.vscdb` in read-only mode. The editor roots under `~/Library/Application Support` are `Cursor` and `Code`. Use local folder URLs from that list. For another ADE, use its available recent-project picker or workspace list.

## Set up Radius Spaces

Read the bundled `radius-cli` skill for instance and window targeting. Run `radius space list --json` and `radius group list --window <window-id> --json` for the relevant windows. Match projects by folder path to existing groups first, then use source workspace membership or a matching Space in the same Profile. Keep existing placements when evidence is ambiguous. For an unplaced project with a clear source workspace and Profile, create its missing Space under **Settings → Spaces** using the source name.

Reuse an existing project group where possible. For a new project in an open target Space, use `RADIUS_GROUP_ID= radius tab open radius://chat/ --window <target-window-id> --project-path <absolute-folder> --background`. For an existing group in a different Space on the same Profile, use `radius group move <group-id> --window <source-window-id> --space <space-id> --json`. Refresh the Space and group lists to verify where the projects landed and report the resulting layout and any pending steps.

## Connect an agent

For an agent connection request, inspect the agent picker or **Settings → Agents** for the named provider or an already configured selection. Use the provider's sign-in surface when authentication is needed. Check the connection status before reporting it ready.
