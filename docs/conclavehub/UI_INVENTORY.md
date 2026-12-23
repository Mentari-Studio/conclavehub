# ConclaveHub web UI inventory

Use this map before a visual audit. A route can open several distinct views. Record each view by its entry route **and** its control path, such as `/w/:workspace/c/:channel → Threads → Unreads` or `/index.html → Case manager → Remote → Advanced SSH`.

The inventory follows the Community Edition web interface, including Classic Terminal. Routes are relative to the server’s base URL. Named tabs, filters, views, disclosures, and dialogs are listed even when the browser address stays the same. Repeated data instances such as individual agents use a single entry with fixture requirements.

## Route map and shared navigation

| Entry route | Page or initial view | How it changes |
| --- | --- | --- |
| `/`, `/login`, `/setup/admin`, `/setup/profile` | Entry and sign-in | The setup and login gate chooses the destination. Fresh installs can show the admin-code form. A signed-in user with no profile can see profile setup. |
| `/setup` | Setup wizard | Steps and computer role change the content at the same URL. |
| `/home` | Workspaces | **Create a new workspace** opens the form on Home. |
| `/w/:workspace`, `/w/:workspace/c/:channel` | Workspace chat | Channel and DM navigation changes the path. Drawers, quick links, menus, and composer modes change the view inside that route. |
| `/w/:workspace/settings` | Workspace settings | Team, folder, and logo controls expand or change content in place. |
| `/w/:workspace/m/:meeting` | Meeting room | Gallery, focus, share, drawers, and replay all use the meeting route. The admin demo is at `/w/:workspace/m/demo`. |
| `/agents`, `/agents/:agent`, `/agents/:agent/look` | Agent directory and detail | Selecting an agent changes the path. Detail tabs use `?tab=…`. The look path opens appearance controls. |
| `/activity`, `/tasks`, `/skills`, `/learning`, `/usage`, `/computers` | Work and administration pages | Forms, filters, card details, and their nested states are listed below. |
| `/assistant`, `/support`, `/safety` | Personal Assistant, Support, Safety Net | Content depends on configuration and live status. |
| `/settings` | App settings | The desktop sidebar or phone section picker changes `?tab=…` in place. |
| `/sessions` | Sessions | Terminal selection, layouts, new-session form, and history share the route. |
| `/index.html`, `/session/:id` | Classic Terminal and solo terminal | Terminal tools, settings, and overlays usually keep the same path. Sessions embeds the solo view with `?embed=terminal`. |
| Unknown app path or invalid workspace subpath | Recovery view | Home and workspace recovery links are available according to the route. |

On the modern shell, inventory the **workspace rail** and workspace links, **More tools**, the phone **Menu**, and the header’s **Help**, account menu, **Safety Net** link, and announcement banner. Include the admin **Stop** control’s confirmation and active states. On workspace pages, also include workspace search and the channel sidebar. [Router](../../src/web/public/conclavehub/app.js) · [Shared shell](../../src/web/public/conclavehub/chat.js)

## Setup, Home, and Settings

| Entry | Control path | Views and conditions |
| --- | --- | --- |
| Setup | **This computer** | Host choice or member join. Member join shows host address, token, and discovery/connection status. |
| Setup | **AI Engines** | Engine list, installed and missing states, installation instructions, and check results. |
| Setup | **Models** | Saved endpoints and provider cards for ConclaveHub Credits, OpenRouter, Groq, Gemini, NVIDIA Build, OpenCode Zen, and Local model server. Check discovery pending, success, empty, and failure. |
| Setup | **Computers** | Member list → Add member → join-token result. Host role only. |
| Setup | **First agents** | Team preset, agent rows, role and model/tier choices. Host role only. |
| Setup | **Your profile** | Identity, avatar, and preferences form. The member wizard shows This computer, AI Engines, and Your profile. |
| Home | Workspace list → **Create a new workspace** | Populated/empty/error list, Quick start guide, new form → case or folder picker, logo picker, lead and team choices. Also check the paired member’s host link view. |

### App Settings sidebar

| Group | Sections and nested controls |
| --- | --- |
| **You** | **Your profile** → avatar and preferences. **Appearance** → text size, link previews, character quality, face defaults. **Notifications** → desktop controls, keywords, and per-channel overrides. |
| **AI & Agents** | **Coding CLIs** → installed/missing engine states. **Model Providers** → same provider forms as Setup. **MCP & IDEs**, **Automations**. **Voice** → dictation switch and speech-to-text server. |
| **Connections** | **Computers** → member list and Add member/token flow. **Remote access** → connection and login status. **Messaging apps** → Telegram, Discord, Slack and other bridges. |
| **Workspace** | **Announcement** → saved banner or edit form. **Custom emoji**. **Users**, **Groups** and **Email server** require a multi-user admin environment. |
| **Security & Privacy** | **Safety** → skill approval and emergency stop. **Privacy** → the "Help improve ConclaveHub" switch (stores the choice; nothing is sent yet). **Backups** → backup list, backup action, restore confirmation and results. **Audit log** requires a multi-user admin environment. |
| **System** | **License** → Community Edition information. **System health** → runtime and diagnostics. **Setup** → reopen the wizard at `/setup`. |

[Wizard and shared forms](../../src/web/public/conclavehub/wizard.js) · [Home and workspace forms](../../src/web/public/conclavehub/workspaces.js) · [Settings](../../src/web/public/conclavehub/pages.js)

## Workspace chat and settings

| Control path inside a workspace | Views and subviews to track |
| --- | --- |
| **Channels** on phones / channel sidebar on desktop | Workspace menu → Workspace settings, New channel, Browse channels, Start meeting, All workspaces. Sidebar groups for channels, direct messages, and meetings. Include collapsed groups, unread filter, favorites, and new DM picker. |
| **Channel views** | Messages → Files, Pins, or Meeting notes. Check each drawer open, populated/empty, and closed. A DM can show About the agent in place of channel tools. |
| **Channel name / channel information** | Channel info drawer → topic and members, files shortcut, channel actions such as leave or archive when available. |
| **Sidebar → Threads** | **All your threads** and **Unreads**; opening a row shows one thread and its reply composer. Include side panel and full-width modes, also-send-to-channel, and task-thread copy when applicable. |
| **Sidebar → All files / Drafts / Scheduled / Saved** | A separate drawer for each item. In Scheduled, check the populated list and cancel action. In Drafts and Saved, check both empty and populated lists. |
| **Header search / Recent mentions / Saved messages** | Search suggestions → result drawer; mentions and saved drawers. Also include the Jump to dialog and search filters. |
| **Message → reactions / More actions** | Emoji picker; reply; profile popover; follow/unfollow, mark unread, pin/unpin, save/unsave; **Remind me → time choices → Back**; Forward dialog; edit form and edit history; delete confirmation. |
| **Composer → formatting / emoji / priority / preview / scheduling** | Formatting row, emoji picker, priority and acknowledgement, preview, schedule menu → custom time, slash and mention suggestions, attachment/upload chips, visible errors and retry. Repeat for the thread composer. |
| **Attachment or image** | Image lightbox → zoom and navigation when several images exist. File preview → view controls and close. |
| **Workspace settings → name and logo** | Name edit, upload/reset logo, built-in icon and background color choices. |
| **Workspace settings → Team and org chart** | Default reporting chart → Edit team → lead selection and agent picker. Include multiple reporting levels and phone layout. |
| **Workspace settings → Folders** | Folder list → Add folder → Browse picker → permission choice. Include the editable/read-only states. |
| **Workspace settings → Cost / Sensitive data / Delete workspace** | Free mode and coding-agent source choices, sensitive-data setting, and the workspace deletion confirmation. |

[Chat controls and drawers](../../src/web/public/conclavehub/chat.js) · [Workspace settings](../../src/web/public/conclavehub/workspaces.js) · [Logo picker](../../src/web/public/conclavehub/workspace-logo.js)

## Meeting room

| Control path | Views and subviews to track |
| --- | --- |
| Workspace → **Start meeting** | Dialog with topic, meeting mode, participants, and immediate start or schedule. The room itself can be draft, running, paused, closing, or ended. |
| Stage → **Gallery / Focus speaker** | Gallery, focused tile, participant strip and pager. Include an odd number of tiles, phone versus desktop, and a drawer opened beside the stage. |
| **2D / 3D** | Avatar mode switch, loading indicator, rendered canvas, and fallback. |
| Tile controls | Participant pinning, activity or terminal inspection when available. |
| **Share / More → Share view** | Share selector → Tasks or an agent’s live terminal → active stage and Stop share. A live session is required for the terminal option. |
| **People / Chat / More → Transcript, Decisions, Tree** | Separate drawer for each action. Chat → Everyone or private recipient; People → participant actions; Transcript and Decisions → empty or populated items. |
| **More** | Focus toggle, avatar mode, mobile share and reactions, next speaker/mode/invite when available, Shortcuts dialog, and emergency-stop confirmation. |
| Ended → **Replay / Recap** | Replay controls and scrubber, transcript, and recap. Demo replay and a live room need separate fixtures. |

[Meeting page and controls](../../src/web/public/conclavehub/meeting.js) · [Meeting creation dialog](../../src/web/public/conclavehub/chat.js)

## Agents, sessions, and other app pages

| Page | Controls and nested views |
| --- | --- |
| Agents | Directory → search or phone picker → selected agent. **New agent** → name, role and engine/tier. **Backup / Import** → expanded tools and result states. |
| Agent → **Overview** | Role and engine facts → Starter role, Personal assistant, Appearance → avatar style, face, meeting background, and meeting preview. Include the character editor when available. |
| Agent → **Personality / Memory / Skills** | Personality editor; memory list and editor; skill list and opened skill/files. |
| Agent → **Activity** | Goals, sessions, and usage. Include Give a goal and the Start session transition. |
| Sessions | Active session → **Single / Split / Grid**; choose another session via desktop roster or phone picker. **New session** → folder and engine; **History** → session history and Resume. Include stopped/restart and close-confirmation states, and the Classic view link. |
| Skills | **All / Waiting for OK / Active / Pinned / Archived**, search, and **Teach a skill**. Draft card → Read and edit → save/discard and approve/reject. Library → skill detail → files, pin/archive/revert/restore actions when available. |
| Learning | **Team overview** → agent graph → skill or memory detail. Include About you link, shared skills, and activity period switch. |
| Activity | Approvals → options, terminal-only approval and context disclosure. Reminders and Mentions and updates → empty and populated states. |
| Task board | Workspace filter, task columns, task detail link, and Reject → reason form for a task awaiting review. |
| Usage | Plan limits → refresh/status, tokens by agent, recent reroutes, gateway setup or balance, and quota floor/global and per-source fields. |
| Computers | **Add a computer** → one-time token and connection status. Member card → **Details and log** → wake address and job log. Include offline/online, Wake when configured, Remove confirmation, and **Convert to member** form with host discovery (Pro only: hidden in Community Edition). |
| Personal Assistant | No assistant → setup. Configured → assistant picker, workspace channel picker, desk chat and quick prompts; include the state with no assigned workspace. |
| Support | New form → agent/CLI and quick template. Active request → terminal, review/check status, diff and check log, apply/discard states; earlier requests. |
| Safety Net | Status and guard findings, custom block rule form → literal or regex, deep scan and repair feedback. |

[Global pages](../../src/web/public/conclavehub/pages.js) · [Personal Assistant](../../src/web/public/conclavehub/assistant.js) · [Support](../../src/web/public/conclavehub/support.js) · [Safety Net](../../src/web/public/conclavehub/safety.js)

## Classic Terminal

Most Classic Terminal controls stay on `/index.html`. Solo windows open at `/session/:id`; the embedded variant has a smaller set of shell controls.

| Control path | Views and subviews to track |
| --- | --- |
| Terminal / session strip | Home/welcome, active terminal, split, tile grid, detached window, session unavailable, offline overlay and cached view. Session Manager and session context menu are additional views. |
| **App Settings** | **Updates**, **Terminal & Input**, **Layout**, **Appearance**, **Animations**, **Models**, **CLIs**, **Notifications**, **Voice**, **Shortcuts**, **System**. Expand the controls within each section, including remote access in System and custom/local model setup in Models. |
| **Session Options** | **Respawn**, **Context**, **Ralph**, **Summary**, **Git**. Some tabs are CLI-specific. |
| **Case manager** | **Create New** → Container settings. **Clone Repo** → Clone options. **Link Existing**. **Remote** → Advanced SSH and Discover existing sessions. **Docker** → Advanced container settings. **Manage** → case actions. Include the mobile case picker and rename dialog. |
| Session panels | Search, Project Insights, File Browser → File Preview and Folder Grid, Git Status, Edit History, Monitor, Subagents, Ultracode agents, Orchestrator, and Ralph state. |
| Other menus and dialogs | Command Palette, Help/Shortcuts, Webview, custom model picker and swap/context warnings, Local Model, Agents, cron, worktrees, Away Digest, Token Statistics, Read My Mind, Wake configuration, Save Preset, Close confirmation, and Close all confirmation. |

[Classic Terminal markup and modal IDs](../../src/web/public/index.html) · [Classic client](../../src/web/public/app.js)

## Recording an audit pass

For each view, record the route, clicked control sequence, fixture or prerequisite, viewport, screenshot, and result. Cover an empty and a populated state when both affect the layout. For dialogs and popovers, record open and dismissed states and inspect all edges of the rendered panel. The inventory lists what to check. A separate audit record should show which states were navigated and which screenshots were visually reviewed.
