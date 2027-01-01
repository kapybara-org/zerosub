# ZeroSub

Use several Claude, ChatGPT (Codex), Grok, Cursor and Muse subscriptions side by side in [Paseo](https://paseo.sh), without logging in and out of the CLI, and run Paseo's Pi agents on several Anthropic API keys, each with its own proxy.

![ZeroSub accounts dashboard showing Claude and ChatGPT (Codex) accounts, usage bars, and Automatic switching toggles](https://raw.githubusercontent.com/kapybara-org/zerosub/main/images/dashboard.png)

- **Add accounts in the app.** Click **Add account** under Claude or ChatGPT and sign in on any device, including your phone. You don't need a terminal, environment variables or config files.
- **Your existing CLI logins show up automatically.** Nothing changes until you add a second account.
- **Pick an account per agent.** An account button in the message box shows which account each Claude or Codex agent uses. Tap it to switch. On Paseo 0.16 and later there is also an **Account** control in the message box itself, there before the first message too, so you can pick the account a new agent starts on.
- **Automatic failover.** When an account hits its 5-hour or weekly limit, the agent moves to the account with the most room left and carries on. New agents skip exhausted accounts. A limit of one model's own window (Claude's **Weekly · Fable** or **Weekly · Opus**, say) only keeps agents on that model off the account: agents on other models keep using it.
- **Quota maximums.** Set a maximum on an account's usage bar. With a Paseo host that supports pre-send hooks, ZeroSub blocks new sends on that account once the latest reading reaches the maximum, even with automatic switching off. Active turns can keep using quota, and usage can rise between readings.
- **Live usage.** Each account shows its own 5-hour and weekly usage and when they reset, plus any ChatGPT credits or Claude extra usage. Accounts in use refresh about every minute and after each turn, and a limit shows up the moment it hits.
- **Banked resets.** If a provider has banked limit resets on an account, you can use one from the account card or the agent's account button.
- **Temporary Codex Fast mode.** Set an end date on the ChatGPT account whose agents should use Fast after a reset. See [Codex Fast mode](#codex-fast-mode).
- **Set an account aside.** Disable an account for a while and its agents move to your other accounts, then come back when you enable it again.
- **Several hosts.** Each Paseo host keeps its own accounts, and the Accounts screen says which host you're looking at.
- **Fork to the other provider (optional).** When every Claude account is out, a stopped chat can carry on in a new ChatGPT agent, and the other way round. A stopped Claude chat can instead continue on the host's OpenCode.
- **Continue when a limit resets (optional).** When every Claude or ChatGPT account is out, a stopped agent can carry on by itself once an account has room again. See [Continue agents when a limit resets](#continue-agents-when-a-limit-resets-optional).
- **Grok accounts.** Sign in several Grok (SuperGrok, X Premium+) accounts for Paseo's Grok agents and pick the one each new agent starts on. See [Grok accounts](#grok-accounts).
- **Cursor accounts.** Sign in several Cursor accounts for Paseo's Cursor agents (`cursor-agent`) and pick the one each new agent starts on (Linux only for now). See [Cursor accounts](#cursor-accounts).
- **OpenAI API-key accounts.** Add an OpenAI API key under ChatGPT (Codex) and pick it for an agent or make it the default. As with Azure, ZeroSub only moves work onto it by itself if you turn that on, and then only when every ChatGPT subscription is out. See [OpenAI API-key accounts](#openai-api-key-accounts).
- **Azure OpenAI accounts.** Add an Azure OpenAI key under ChatGPT (Codex) and pick it for an agent or make it the default. ZeroSub only moves work onto it by itself if you turn that on, and then only when every ChatGPT subscription is out (after a banked reset, if you let ZeroSub spend those). See [Azure OpenAI accounts](#azure-openai-accounts).
- **AWS Bedrock accounts.** Add Claude Code on Amazon Bedrock under Claude, with the host's own AWS credentials, a profile or an access key, and pick it for an agent or make it the default. ZeroSub only moves work onto it by itself if you turn that on, then only when every Claude subscription is out (after a banked reset, if you let ZeroSub spend those), and back once one has room. See [AWS Bedrock accounts](#aws-bedrock-accounts).
- **Pi accounts.** Add Anthropic API keys for Paseo's Pi agents, each with an optional base URL and its own proxy, and pick one per Pi agent. See [Pi accounts](#pi-accounts).
- **Everything else stays the same.** Every account shares your settings, skills, plugins, MCP servers, `CLAUDE.md`/`AGENTS.md` and conversation history.

## Install

Requirements:

- Paseo 0.9.1 or later, with plugins enabled (**Settings → Plugins → Enable plugins**).
- The `claude` and/or `codex` CLI installed where the daemon runs, the same ones Paseo already uses. For Grok accounts, the `grok` CLI and a Grok provider in Paseo (see [Grok accounts](#grok-accounts)); for Cursor accounts, Linux, `cursor-agent` and a Cursor provider (see [Cursor accounts](#cursor-accounts)).

In the app, open **Settings → Plugins**, paste `npm:@kapybara/zerosub` as the plugin source, and install. Or, on the daemon host:

```bash
paseo plugin install npm:@kapybara/zerosub
# or straight from GitHub:
paseo plugin install github:kapybara-org/zerosub
```

Then open **Accounts (ZeroSub)** in the sidebar.

## Use it

1. Open **Accounts (ZeroSub)** in the sidebar. Your current Claude Code and Codex logins are already listed.
2. Click **Add account** under Claude or ChatGPT (Codex), then **Copy link**, open the link in a private window, and sign in with the other account. A private window keeps your browser signed in to claude.ai or chatgpt.com as you, not as the added account. **Open in browser** opens it in your default browser instead.
   - In a browser on the host's own computer, the page finishes by itself.
   - Anywhere else, choose **Use a code instead**. For Claude, paste the code shown after sign-in. For ChatGPT, type the code shown in Paseo on the page. Phones, and hosts without a desktop (servers, containers, daemons started over SSH), start with the code.
   - Members of the same ChatGPT Team or Business workspace can each be added; ZeroSub tells them apart by email. If Codex doesn't return one, ZeroSub won't add a second account from that workspace or sign one of its members back in.
3. Open **…** on an account card to see its actions. Choose which account agents use:
   - **Make default**: new agents, and agents that follow the default, use it. Open Claude agents switch right away, busy ones after their turn.
     - To leave open agents where they are, turn off **Move open agents when the default changes** (in Accounts, or **Settings → Plugins → zerosub → ZeroSub preferences**). Each open agent that follows the default then stays pinned to the account it's using, even after it reopens, unless that account is signed out, disabled or at its limit. New agents, and agents that aren't open at the time, use the new default.
     - A kept agent still switches when its account hits a limit. To move it to the new default, choose **Follow default** from its account button, or type `/account default`.
   - **The account button in an agent's message box**: moves that one agent. Its tooltip, and on a phone the heading of its menu, start with the provider and the account, for example `Claude account: work`, so a Claude and a ChatGPT account with the same name can't be mistaken for each other. While a move is under way it names both accounts, for example `personal → work`: the agent still runs on the first until its session reopens, and the button's tooltip says when that happens (once it's idle, when its turn ends, once background work it left running stops, or when its session next starts). If the reload doesn't work, the button says why and the agent's timeline notes it.
   - With automatic switching on, an account at its limit can't be picked for an agent: the agent would only move straight off it again. Pick another one, or press **… → Mark as available** on the account's card if it has room. An account at the limit of one model's window (such as **Weekly · Fable**) is refused only for agents on that model, with a message saying so; agents on other models can pick it.
   - **`/account work`** in the message box, or `/account default` to follow the default again.
   - **⌘K → "Make … the default"**.
   - **Disable for now**: the account stays signed in but ZeroSub stops using it. Its agents move to your other accounts right away (busy ones after their turn) and come back when you choose **Enable account**. ChatGPT conversations already on it stay, since they can't change accounts. You can't disable the last usable account of a provider.
4. Leave **Automatic switching** on (in Accounts, or **Settings → Plugins → zerosub → ZeroSub preferences**) and limits take care of themselves:
   - Only the CLIs' own limit notices trigger a switch. That covers Claude Code's "You've hit your 5-hour limit · resets 3pm" ("session limit" before Claude Code 2.1.312) and Codex's "You’ve hit your usage limit…". Claude Code's per-model notices ("You've hit your Fable limit", "You've reached your Fable 5.2 limit") are read too, but they limit that model only: the agent moves to an account that can run its model, idle agents on other models stay where they are, and the account stays available for every other model until the model's window resets.
   - Paseo 0.13 and later no longer send the finished turn to plugins, so ZeroSub reads that turn from the agent's timeline instead.
   - A short note in the agent's timeline says what happened.
   - With **Keep going after a switch** on, ZeroSub then sends the agent its follow-up message, unless you've written to it or archived it since the limit stopped it: the follow-up would cut your new turn short.
   - When every account of the provider is out, the agent stops. Turn on **Continue agents when a limit resets** (off by default) and it carries on by itself once an account has room. See [Continue agents when a limit resets](#continue-agents-when-a-limit-resets-optional).
   - An agent that hits a limit while it's waiting to move to an account you picked moves there, rather than to whichever account has the most room.
   - As a safety stop, one agent changes accounts at most 4 times in 10 minutes. If it hits that, its timeline says so; pick an account from its account button to carry on.
   - An exhausted account is skipped until it resets. If you know it has room again sooner, for example after upgrading or buying credits, press **… → Mark as available** on its card. For ChatGPT credits, see [ChatGPT credits](#chatgpt-credits).

### Choose accounts for new agents

Turn on **Spread new agents across accounts** to select an account from its usage. For ChatGPT agents, ZeroSub prefers an account when its weekly limit resets within one day and both limits have at least 20% left. Usage for every available account must be complete and less than 30 minutes old. Otherwise, and always for Claude agents, ZeroSub paces the accounts. It projects each account's 5-hour use an hour ahead from how fast it has used its current window, and adds 10% for each agent it placed there in the last 10 minutes, since readings lag behind new agents. It also compares weekly use with how much of the week has passed. An account projected to reach 80% of its 5-hour window, or already there, ranks behind every account that isn't. So does an account that has used 90% or more of its week (its menu says **Week nearly used**), until that week resets. Among the rest, each account counts by the higher of its two figures, and the account with the lowest wins, so new agents use weekly room that would otherwise expire and avoid accounts running ahead of their week, and accounts don't all run out together. For a new Claude agent, the week at risk of resetting unused comes before those figures: of the accounts not held back, the one with the most weekly % left per hour until its weekly reset wins, if it has more than the account those figures pick. Each agent ZeroSub placed there in the last 10 minutes counts as 2% of the week, the hours count as at least 5, and an account with less than 20% of its week left can't win this way. Only the account's own weekly window counts, not a model's. Any reading whose weekly reset is still ahead will do, Claude Code's cached one included, since that is often all an idle account has. When an account has none, this step is skipped. An account whose window has reset since its last reading counts by what it has left. While this is on, automatic switching picks the account to move to the same way. While it's off, switching picks the account with the most room, and an account at 80% of its 5-hour window ranks behind any under it. When a near weekly reset was the reason, the agent's account says so: **Weekly reset was near** beside the account in the **Account** control's list, or **Started here: weekly reset was near** in the account button's menu where there is no control. When the week at risk changed the pick, it says **Week would reset unused** the same way. Otherwise, existing agents stay on their accounts.

With **Automatic switching** on too, ZeroSub also moves Claude agents that have been idle for an hour or more off an account projected to reach 80% of its 5-hour window. They go only to an account with room in both windows that stays under 80% of its 5-hour window with them and has used under 90% of its week. A pass moves at most 3 agents, and the next reading moves more. Agents used within the last hour stay put, and so do agents idle for more than a day. Their next turn would cost more on another account, which has none of the conversation cached yet. Agents you put on an account yourself stay too, and so do ChatGPT agents, since their threads can't change accounts.

### Put accounts in an order

When ZeroSub picks an account by itself (an agent hits a limit, or a new agent can't start on the default), it normally takes the one with the most room. Drag an account by its header or the six dots to move it within its provider. The cards show their new positions as you drag. Drop to save, or choose **Undo** on the moved card to restore the previous order. You can also focus the handle and use the arrow keys, or open **… → Set order** and choose a number. A checkmark shows the current choice. Choose **No priority** to clear it. Choosing an occupied position moves the other cards to make room. Clearing a position closes the gap.

Within each provider, numbered cards stay in order even when disabled, signed out or at a limit. Unnumbered cards follow in name order (Team 2 before Team 10). Choosing a position also numbers any unnumbered subscription cards ahead of it. The next edit resolves older ties in name order. Up to nine accounts can have a position.

- Of the accounts that can take the agent, the lowest number wins, whatever the others have left. Say Team is 1, Work is 2 and Personal is 3: Personal is only used once Team and Work are both at their limit.
- Accounts without a number come after the numbered ones and are ranked by room as before. With no numbers at all nothing changes.
- An account whose window is full still ranks last, number or not, and limits, quota maximums and disabled accounts work as before.
- The default still comes first for new agents, and an account you pick for an agent, or for the next new agent, still wins.
- The order also decides which account spends a banked reset when every account is out.
- Agents already on an account stay there. Moving a conversation to another account makes its next turn cost more, since that account has none of it cached.
- With **Spread new agents across accounts** on, the order wins too: spreading breaks ties between unnumbered accounts.

### The Account control in the message box

On Paseo 0.16 and later, the message box of an agent that doesn't exist yet has an **Account** control, named for the agent's provider (**Claude account**, **ChatGPT account** and so on): in a new agent's tab and on the New workspace screen. Both the app and the host need Paseo 0.16: the choice travels in the new agent's metadata, which an older host doesn't take, so with one the control isn't shown. Like the account button, it shows once the provider has more than one account, and the account button's preference turns it off too.

- The first choice names no account, and says where the agent starts then: on the default, on the account picked for the next new agent, or, as **Automatic**, on the account with the most room (with **Spread new agents across accounts** on, or when the default can't take a new agent).
- Any other choice starts this one agent on that account and keeps it there, as if you had picked it from the agent's account button. It outranks spreading and the next-new-agent pick, which waits for an agent that names no account.
- Only accounts that can take a new agent are listed: none that are signed out or disabled, and none at their limit while automatic switching is on. If the chosen account can't take the agent by the time you send the message, the agent starts where it would have without a choice.

Once the first message is sent, the control stays where it is and shows the agent's account the way the account button does. Off a phone, in a browser or the desktop app, it is the account button itself: the same pill, with the account icon, the usage like `5h 71 · 7d 66` and a chevron, and the same tooltip on hover, which opens the account button's own menu just above it: each account's name and state, its usage and how long until each window resets on a second line, and the same entries and confirmations. Paseo's own lists put an entry on one line, too narrow for that. In Paseo's phone and tablet apps, on a phone, and in the sheet the model's name opens when the window is too narrow for the control, it's a list that says the usage, like `5h 71 · 7d 66`, with each account's usage beside its name. Choosing another account there moves the agent, as the account button's menu does, and its last entries go back to the default and open the Accounts screen. Where the message box is too narrow for the control (on a phone, or in a narrow window), Paseo hides it under the model; the account button above the message box then shows instead, with the agent's usage, so the account shows once either way. Each control checks whether it's on screen whenever it's laid out (as its tab comes into view or leaves it) and every half second, so the button comes and goes as you switch tabs or resize the window. The phone and tablet apps can't tell, so there the button always shows: a phone's message box has no room for the control anyway, and on a tablet both show. The account button also shows, control or not, for what needs a confirmation, which the control can't ask for: when the agent's account is at its limit and there's a way out to offer, and, for a Claude agent on a host that has OpenCode, to keep **Continue on OpenCode** within reach.

To have the button step back whenever the control is in the message box, as before, turn off **Show the account pill where the Account control doesn't fit** (in Accounts, under **Composer**, or **Settings → Plugins → zerosub → ZeroSub preferences**): the control then shows the account's name, and the button steps back for it even where it's hidden.

- An agent from before this version gets the control once its session next opens (your next message to it, usually).
- To find its agent, the control reads the agent's ID from the agent's metadata (`zerosub.agent`), which ZeroSub writes as the agent's session opens: Paseo tells a control in the message box nothing else about the agent it belongs to. If that can't be written, the agent has only its account button.

The choice for a new agent travels in its metadata as `zerosub.account`, holding the account's ID as in `$PASEO_HOME/zerosub/state.json`. Anything that creates an agent can set it, for example `paseo.agents.create({ …, metadata: { "zerosub.account": "claude-main" } })`. ZeroSub reads it once, when the agent is created.

### Pick the account for the next new agent

A new workspace has no agent yet, so its message box has no account button, and before Paseo 0.16 no **Account** control either. To choose the account of the agent you're about to start there, or of one started from the CLI, another agent or a schedule, use **⌘K → "Next new … agent: use …"** or **… → Use for next agent** on an account card. The pick goes to the next new agent of that provider this daemon opens, wherever it's started: from any device, the CLI, another agent or a schedule. That agent opens on the picked account, even with **Spread new agents across accounts** on, and new agents after it follow the default again. If by then the account can't take new agents (signed out, disabled, or at its limit with automatic switching on), the pick is used up anyway and the agent starts where it would have without one. Removing, disabling or signing out the account cancels the pick, and a pick no agent takes expires silently after 10 minutes. It doesn't affect agents that already have an account, resumed conversations, background agents, or Paseo's own helpers that write branch names, commit messages and PR text. Choose it again to cancel.

### Claude vs. ChatGPT when switching mid-conversation

- **Claude:** a conversation moves to another account in place. The agent reopens on the new account with its full history and continues.
- **ChatGPT (Codex):** Codex encrypts its reasoning per ChatGPT account, so another account can't read an existing thread. The thread stays on its account. When it hits a limit, or you pick another account for it, ZeroSub carries the task on in its tab for the other account: a **continuation agent** in the same workspace, created on the first visit and reused after that. Switching A → B → A → B keeps two tabs, not four. Independent tasks keep separate tabs, even in the same workspace.
  - A tab you return to gets the instructions and progress since it was last used, and checks the current files and Git diff before going on. Very long instructions are shortened, keeping the first one since the tab was last used (the original request, for a new tab), the latest ones and a note of how many were left out.
  - You can type in any of a task's tabs and switch from any of them. The tab you used last is where the task continues: automatic switches and resets only move that tab, and another tab that hits a limit says in its timeline where the task went.
  - A tab is reused while it is in the same workspace with the same account and permission mode; otherwise ZeroSub starts a new one. While one of the task's tabs is working or asking for permission, a switch you pick is refused until it stops, and an automatic switch leaves the task where it is and says so in its timeline.
  - A sub-agent (one another agent started) keeps its parent: its new tab goes under the same agent, or under the tab where that agent's own task now continues. Like the first tab, it's archived with the parent and sends no notifications of its own. Paseo doesn't tell the parent when the new tab finishes, though: it only reports to an agent on agents it started or prompted itself.
  - ZeroSub never sends a hand-off twice. If a lost connection leaves one unconfirmed, the switch stops and names the tab to check. Continuation agents from earlier versions are picked up on the first switch. New Codex agents simply start on the chosen account.

### Keep a Codex chat in the same conversation (optional)

Off by default. Turn on **Keep a Codex chat in the same conversation** for two ChatGPT accounts that are members of one workspace (`chatgpt|<workspace>|<email>`). A usage limit then reloads the same agent on the other account. That tab is the only one writing the thread: ZeroSub does not resume it from a second tab. Before the reload, it checks that the other account's home links `sessions/` to the same session directory. A plain `sessions` folder does not count. On Windows a failed junction is only a warning, and that account keeps the new tab.

These still open a new tab:

- the option is off
- the accounts are in different workspaces
- an account is known only as `chatgpt-email|…`
- the limit says the workspace is out of credits
- the other home does not link `sessions/`
- the first turn after the switch fails because the thread cannot be decrypted or resumed (`invalid_encrypted_content`, `organization_id mismatch`)
- the task waited for an account to have room, with [Continue agents when a limit resets](#continue-agents-when-a-limit-resets-optional) on

That failed first turn puts the agent back on the previous account, in the same write as its continuation record, and opens today's continuation tab.

On 2026-11-15, my fork continued one conversation from member A to member B of the same workspace on macOS 27.0.1 with Codex 0.167.0. That hop was a workspace credit limit, which this option still opens in a new tab. The run did not cover a second workspace or an email-only identity.

### Share MCP sign-ins between Claude accounts (optional)

Off by default. Claude Code keeps MCP servers' OAuth sign-ins (Linear, Notion, …) per Claude account, so an agent moved to another account finds those servers asking for a sign-in again. Turn on **Share MCP sign-ins between Claude accounts** and a server you sign in to on one Claude account works on the others too. Leave it off when your accounts sign in to the same server as different people (a work Linear on one, a personal one on another): with it on, they'd all end up with whichever sign-in is newest.

- Claude Code keeps these sign-ins in `.credentials.json`, under `mcpOAuth`, beside the account's own sign-in. Every 30 seconds ZeroSub copies each server's entry between your CLI login and each added Claude account, whichever way it's newer: it holds a token and the other doesn't, or both have an expiry and it expires later. So a sign-in or a token refresh on any account reaches the others within a minute. A token saved without an expiry (the server didn't give one) only goes to accounts that have no token for that server.
- It writes under Claude Code's own lock on that file (`.storage-write.lock`), reading the file again under it, and changes only `mcpOAuth`. The account's own Claude sign-in is never copied or changed, and an account that isn't signed in gets no `.credentials.json`.
- A server it just brought in is dropped from that account's `mcp-needs-auth-cache.json`, so a new session uses it at once. A session already open may need `/mcp` to reconnect.
- Signing out of a server on one account signs every account out of it. Claude Code revokes the tokens with the server, and they're the same tokens on every account; sign in again on any account and the new sign-in reaches the others. Signing in to a server again on one account revokes the old tokens too, so the other accounts can't use the server until the new sign-in reaches them.
- Accounts holding the same token tend to refresh it together, near its expiry. With a server that replaces its refresh token on every refresh, one of them can be left with a spent token and need `/mcp` again; a server that treats a reused refresh token as stolen may sign every account out of it.
- An account's home in a provider's own config folder (see [Claude providers with their own config folder](#claude-providers-with-their-own-config-folder-optional-linux)) shares them with that folder instead of your CLI login, and never with another folder.
- Turned off, nothing more is copied, and sign-ins already copied stay where they are.
- Not on macOS, where Claude Code keeps these sign-ins in each account's Keychain entry, nor on Windows where it uses Credential Manager: only a `.credentials.json` file is read or written.

### Claude providers with their own config folder (optional, Linux)

Off by default. A Paseo provider for Claude that sets its own `CLAUDE_CONFIG_DIR` (a folder per client with its own MCP servers, `CLAUDE.md` and settings, say) is left as configured: its agents run on whatever that folder is signed in to, and never switch accounts. Turn on **Route Claude providers with their own config folder** and they use your Claude accounts like any other Claude agent: the same default, the same switching at a limit, each agent on its own account. That goes for a custom provider that extends `claude` and for the built-in `claude` entry itself when its `env` sets the folder.

```json
"claude-client-a": { "extends": "claude", "env": { "CLAUDE_CONFIG_DIR": "/home/me/clients/a/claude" } }
```

- It covers a provider whose `CLAUDE_CONFIG_DIR` is an absolute path to a folder that's there and that nothing else signs in: neither the provider's `env` nor the folder's own `settings.json` (its `env`, or an `apiKeyHelper`) sets `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN` or the Bedrock, Vertex and Foundry switches. A folder that is an account's home (wherever it's kept, or one with ZeroSub's `settings.account.json` in it), or anything in `$PASEO_HOME/zerosub`, never counts: a provider pointing there pins that account, and is left as configured. So is every provider that doesn't qualify. One whose folder is your CLI login's is routed as `claude` is.
- Each account (your CLI login too) gets a home in that folder's place under `$PASEO_HOME/zerosub/mains/<hash of the folder>/<account>`, made the way its home under `homes/` is from `~/.claude`: everything that isn't the account's own links into the provider's folder, so agents there keep its MCP servers, skills, `CLAUDE.md` and history. Its `settings.json` is made from the folder's, with the account's own settings (its proxy, key or AWS Bedrock settings) and then what that home saved itself on top, and its `.claude.json` is seeded and kept in step from the folder's.
- **Each of those homes signs in by itself, once.** A subscription account's card lists the folders with whether it's signed in there, and **Sign in for this folder** runs `claude auth login` in its home there; the sign-in has to be the same account, or it's signed out there again and refused. Until then that provider's agents don't use the account, as if it were signed out for them only; with no account signed in there they run on whatever the folder is signed in to. API key and AWS Bedrock accounts need no sign-in there.
- Why not share the account's sign-in: Claude Code keeps MCP servers' sign-ins (`mcpOAuth`) in the same `.credentials.json`, keyed by server name and URL, so folders with the same servers signed in through different OAuth clients would overwrite each other's. And Claude Code only coordinates a token refresh between processes sharing one credential store, so copies of one would race each other to refresh it. A home of its own keeps both straight: MCP sign-ins stay each folder's own, and with [Share MCP sign-ins between Claude accounts](#share-mcp-sign-ins-between-claude-accounts-optional) on they're shared between a folder and its own homes only, never with another folder or `~/.claude`.
- A sign-in that stops working in one folder (Claude Code blanks its tokens when a refresh is refused) only needs signing in again there; it says nothing of the account anywhere else. That folder's agents fail over to an account still signed in there, as they would off a signed-out account.
- Usage, limits and the account's card stay the account's: a limit an agent hits in any folder counts for the account everywhere.
- Removing an account deletes its homes in these folders, signing each out first (`claude auth logout`) so the sign-in is revoked, not just forgotten. A folder no provider uses any more goes the same way with its homes, once it's gone from disk or has been unused for 7 days: a provider renamed, or a `settings.json` read half written, doesn't cost its sign-ins. Turned off, or before the config is first read with it on, those providers are left as configured and every home stays.
- Linux only, and the switch only shows there: on macOS Claude Code keeps a sign-in in the Keychain, and Windows is untested.
- Another plugin or script can list these homes and start their sign-ins (see [Plugin contracts](#the-zerosubstate-rpc-read-only)).

### Banked resets

Some plans come with banked limit resets: ChatGPT's reset credits, and Claude Code's limit resets. When an account has any, its card shows how many are banked and when they expire, with a **Use reset** button. When an agent is stopped by a limit, its account button offers the reset too, and the agent carries on afterwards.

- A reset can't be undone, so ZeroSub always asks first and says what it refills. Asking again while one is still being used, or within five minutes of one, doesn't spend another.
- **ChatGPT** uses Codex's own reset-credit API, the same one as `/usage` → reset in the Codex CLI. It never spends a credit while nothing is used up.
- **Claude** uses Claude Code's limit-reset endpoint. Anthropic decides which accounts get resets; so far it reports the tested accounts as not eligible, so the button may not appear for Claude. It shows up by itself once an account has a reset.
- **Use banked resets when every account is out** (off by default) spends one automatically, but only when every account of that provider is at its limit and the provider confirms the limit at that moment.

### Codex Fast mode

On Paseo 0.16 or later, open the ChatGPT subscription account's actions in **Accounts (ZeroSub)** and choose **Fast mode**. Enter a date in `YYYY-MM-DD` form. It includes the whole date in UTC. Use **Clear** to end it early. Each login has its own date, so you can opt in just the account that received a banked reset or an offer.

ZeroSub enables Fast on models whose Paseo speed control offers it. It checks the account's latest usage first. Fast pauses at 90% weekly usage, when another account-wide window is full, when a quota ceiling is reached, or when current usage is unavailable. It can resume when a new reading shows room while the date is still active.

Paseo applies the speed to new agents when the possible routes agree. When those routes differ, ZeroSub uses the account the agent opens on. The first turn may start at Standard in that case. Open agents take the new speed on their next turn after the update. At expiry or when you clear the date, ZeroSub restores Standard on agents it switched to Fast. ZeroSub changes agents that are at Standard and whose models offer Fast.

Fast usually consumes more of the included allowance per turn. See [OpenAI's Fast mode support](https://learn.chatgpt.com/docs/agent-configuration/speed) and [usage multipliers](https://learn.chatgpt.com/docs/pricing#speed-multipliers).

### ChatGPT credits

A ChatGPT account can also have prepaid ChatGPT credits, which Codex spends once the account reaches its limit. They aren't the reset credits above. The card shows them under the usage bars, for example "57,714 ChatGPT credits left", and an agent's account button shows them next to the account's usage.

- By default, an account at its limit is skipped until it resets, credits or not, so new agents use the free room on your other accounts first. That room is lost at each reset; credits aren't. **… → Mark as available** only lasts until the next usage reading, which still shows the limit reached.
- **Use ChatGPT credits when a limit is reached** (off by default; in Accounts, or **Settings → Plugins → zerosub → ZeroSub preferences**) keeps an account with credits in use at its limit. New agents may then spend paid credits even while another account still has room.
- Even with it on, a limit an agent actually ran into stays until it resets: Codex stopped that agent, so the credits didn't cover it.

### Claude extra usage

When a Claude account has extra usage turned on (pay-as-you-go past the plan's limits), its card says so under the usage bars, with this month's spend and cap when Anthropic reports them, for example "Extra usage on · $12.34 of $50.00 this month". This is for information: ZeroSub still treats a full window as a limit and switches the same way.

### When every account of a provider is out

ZeroSub tries these in order, and a timeline note says which one happened.

1. **Use a banked reset**, if you turned on **Use banked resets when every account is out**.
2. **Move to a paid API account** with room, if you turned on **Use paid API accounts when every subscription is out**: an [OpenAI API-key account](#openai-api-key-accounts) or an [Azure OpenAI account](#azure-openai-accounts) for a ChatGPT agent; an [AWS Bedrock account](#aws-bedrock-accounts) or a Claude account on an API key or token to Anthropic's own API (not one for another endpoint, which is used only when you pick it) for a Claude agent, as it would to another account of its provider. A free reset always goes first: these are billed per use. A Claude agent moves back once a subscription account has room. Pi accounts never stand in, nor does your Codex CLI login while it's signed in with an OpenAI API key rather than a ChatGPT plan: it's billed per use too, so ZeroSub uses it only as the default or when you pick it, never to spread new agents or to take over from a ChatGPT account that's out, with this setting on or off. Add an OpenAI API-key account if you want a key to stand in.
3. **Fork the chat to the other provider**, if you turned on **When every account is out, fork the chat to the other provider** (off by default). A stopped Claude chat continues in a new ChatGPT agent, or the other way round:
   - The new agent opens in the same workspace (under the same parent, for a sub-agent) with the conversation so far and goes straight back to work. If that conversation began as a hand-off itself, only the start and end of the earlier one are quoted. It uses the other provider's default model and its account with the most room left.
   - **OpenCode instead:** in the settings under the fork switch, **Fork a stopped Claude chat to** can point at **OpenCode** rather than ChatGPT. A stopped Claude chat then continues on this host's OpenCode, using the model and thinking option picked there from OpenCode's catalog (or the host's default when the host marks one). OpenCode is a harness, not an account provider: the fork uses no ZeroSub account, and nothing is added to your accounts. If the saved model or thinking option is no longer in the host's catalog, the fork is refused with a note rather than falling back to another model.
   - On ChatGPT the fork gets a mode no looser than the original's. Bypass becomes Full Access, and Accept File Edits becomes Default Permissions. Codex has no read-only or ask-first mode, so a Claude agent in Plan Mode or Always Ask isn't forked to ChatGPT. On Claude, Full Access becomes Bypass and Default Permissions becomes Accept File Edits. An Auto-review agent forked by itself gets Auto mode, whose classifier answers permission prompts as Codex's auto-reviewer did, so the fork doesn't stop at its first command for an approval nobody is there to give; forked by hand, or onto an AWS Bedrock account (which can't run Auto mode), it gets Accept File Edits. On OpenCode the fork gets Plan (for a Claude agent in Plan or Default mode) or Build, under the host's own permission policy, where Build edits files and runs shell without asking. That can allow more than the original's Claude mode; hosts that want it tighter can restrict `permissions` in their `opencode.jsonc`. Choosing OpenCode as the destination is the opt-in.
   - The original agent stays as it was, and prompting it again while its provider is still out points to the same fork rather than starting another.
   - With the option off, a stopped agent's account button offers **Continue on ChatGPT (new agent)…** (or Claude) instead, with a confirmation.
   - By hand, a stopped Claude chat can also continue on OpenCode at any time: its account button offers **Continue on OpenCode (new agent)…**, with or without the automatic fork turned on, using the OpenCode model and thinking option picked in the settings.
4. **Stop and say so**, with the time the account frees up. With **Continue agents when a limit resets** on, the agent then carries on by itself once an account has room (see below).

### Continue agents when a limit resets (optional)

Off by default. It needs **Switch accounts when one hits its limit** and **Keep going after a switch** on too. Turn on **Continue agents when a limit resets** (in Accounts, or **Settings → Plugins → zerosub → ZeroSub preferences**), and an agent that stops because every account of its provider is at its limit waits for one to have room. ZeroSub then sends it the follow-up message by itself. Its timeline note says it will.

- **Which agents wait.** Claude and ChatGPT agents stopped by a subscription account's 5-hour, weekly or per-model limit (**Weekly · Fable**, say), when nothing else took the work: no other account, banked reset, paid API account or fork. Sub-agents and agents in background workspaces wait too. These don't wait:
  - agents stopped by a spend limit, which has no reset time to wait for;
  - signed-out agents;
  - agents pinned past their limit with `allowLimited` (see [Plugin contracts](#the-zerosubagentsaccount-rpc));
  - agents that stopped while the setting was off.
- **How they carry on.** Every 30 seconds ZeroSub checks whether an account can take a waiting agent, using the same rules as switching. It reads that account's usage first: a reset time Claude Code didn't print is only a guess, and a window that's still full keeps the agent waiting.
  - A Claude agent carries on in the same conversation. If another Claude account has room before its own, the 30-second check moves the agent there first, and it carries on there. As always, that move waits until any background work the agent left running has stopped.
  - A ChatGPT agent carries on in place once its own account has room. If another ChatGPT account has room first, its task carries on in its tab for that account, as when it switches. This is always a tab, even with **Keep a Codex chat in the same conversation** on.
- **Not all at once.** At most 3 agents carry on per check, the longest-waiting first, so a window that has just reset isn't used up at once. A parent that's waiting on a sub-agent goes after it. Once the sub-agent carries on in the same conversation, the parent stops waiting, since the sub-agent's result wakes it. An agent that hits a limit again waits again.
- **When it stops waiting.** An agent stops waiting, and gets nothing, once a turn starts on it (you write to it, say), or you archive it, pick an account for it, or continue it on the other provider. The same goes when a banked reset you spend carries it on, when another plugin moves it, or when its ChatGPT task carries on in another tab. A wait is also given up after 8 days. Turning the setting off, or either switch it needs, forgets every waiting agent. Turning it on again doesn't bring them back. If the follow-up can't be sent, the next two checks try again, and then the agent's timeline says why it didn't carry on.
- **Restarts.** Waits are saved in the registry, so they outlast a restart. An agent whose session closed meanwhile reopens when the follow-up is sent. After the daemon restarts, ZeroSub can only reach Paseo once something calls it, such as the Paseo app connecting to the host or any agent's turn. Until then, nothing carries on.
- **Things to know.** A weekly limit can mean an agent carries on days later, when its files may have changed since. Don't run this alongside another plugin that resumes agents after a limit (such as usage-auto-resume): both would send a follow-up. Other plugins can tell a waiting agent from its timeline row and from `zerosub.state` (see [Plugin contracts](#the-zerosub-switch-timeline-row)).

## OpenAI API-key accounts

A ChatGPT (Codex) account can also be an OpenAI API key: Codex agents then run on OpenAI's API, billed per use by OpenAI.

**Add one.** Under ChatGPT (Codex), click **Add account → OpenAI API key** and enter a name and the key. ZeroSub hands the key to Codex's own API-key login (`account/login/start` with `type: "apiKey"`, what `codex login --with-api-key` does), which writes it to the account's `auth.json`. There's no sign-in and no check: a refused key is learned from a turn, and the card then asks for a working one. The key always goes to OpenAI's API; for another endpoint, add an [Azure OpenAI account](#azure-openai-accounts). The key button on its card changes the key (empty keeps it). The registry keeps only a short hash of the key (`api|openai|<hash>`), and the app only its last four characters.

**When it's used.** As for an [Azure OpenAI account](#azure-openai-accounts): by default only when you pick it for an agent or make it the default. With **Use paid API accounts when every subscription is out** on, automatic choices use it only when every ChatGPT subscription account is at its limit, disabled or signed out (after a banked reset, if **Use banked resets when every account is out** is on and one can be spent), and the agent's timeline says it moved to an OpenAI API key, billed per use. New agents go back to a ChatGPT subscription account once one has room. It has no usage windows or banked resets, and no Fast mode.

## Azure OpenAI accounts

A ChatGPT (Codex) account can also be an Azure OpenAI resource with its API key: Codex agents then run on your Azure deployments, billed per token by Azure, and ZeroSub manages the account like any other.

**Add one.** Under ChatGPT (Codex), click **Add account → Azure OpenAI (API key)** and enter:

- **Name**, as for any account.
- **Endpoint**: your resource's v1 API, `https://<resource>.openai.azure.com/openai/v1`. It must be `https://`. A trailing slash is dropped, and a bare resource URL (or one ending in `/openai`) gets `/openai/v1` added.
- **API key**: Key 1 or Key 2 of the resource.

There's no sign-in. ZeroSub checks the key by listing the endpoint's models (`GET {endpoint}/models` with an `api-key` header) from the daemon, only when you add the account or change its endpoint or key. A refused key (HTTP 401/403) isn't saved. If the endpoint can't be reached, or answers otherwise, the account is saved anyway and a warning says so. **… → Azure settings** changes the endpoint, the key (empty keeps it; a new endpoint needs the key typed again) and the price table. Removing the account deletes its home, key included, and its token counts. Like any ChatGPT account, it can't be removed while ChatGPT conversations still run on it.

**Models.** Your Azure deployments must be named after the models (`gpt-5.1-codex`, say): the model Paseo picks for the agent is sent as the deployment name, unchanged.

**When it's used.** It's billed per use, so by default ZeroSub never moves work onto it by itself, like any API-key account:

- Pick it for an agent (the account button, `/account <name>`, the next-new-agent pick), or make it the default; then new agents start on it.
- Automatic choices (failover at a limit, **Spread new agents across accounts**, a default that's out, **Fork the chat to the other provider**) skip it.

Turn on **Use paid API accounts when every subscription is out** (off by default; in Accounts, or **Settings → Plugins → zerosub → ZeroSub preferences**) to let it take over as a last resort:

- Automatic choices then use it only when every ChatGPT subscription account is at its limit, disabled or signed out. A ChatGPT agent that hits its limit first spends a banked reset if **Use banked resets when every account is out** is on and one can be spent; otherwise it carries on in its continuation tab on Azure, as it would on another ChatGPT account, and its timeline says it moved to Azure OpenAI, a paid API, because every subscription account is out. A stopped Claude chat forked to ChatGPT (**Fork the chat to the other provider**) can likewise land on Azure when no ChatGPT subscription has room, and its note says so; a fork to OpenCode uses no ZeroSub account, so Azure plays no part there.
- With **Use banked resets when every account is out** on too, a new ChatGPT agent (a fork from Claude included) opens on a subscription account at its limit rather than on Azure when that account's latest reading shows a banked reset it can use now, so its first turn spends the reset. Only when no reset can be spent does a new agent start on Azure.
- Once a subscription account has room again, new agents go back to it. Agents already on Azure stay there, like any ChatGPT conversation.

Either way, Azure has no 5-hour or weekly limits, so the account counts as available unless Azure turns a turn down. A rate limit (HTTP 429) sets it aside for a minute, or for as long as Azure's "retry after" says (10 minutes at most); an exhausted quota (`insufficient_quota`) for 30 minutes. Only a failed turn is read for these: a turn that finished can carry another service's errors in its warnings (an MCP server's "HTTP 401 Unauthorized", say), and they never touch the account. When a failed turn looks like a refused key (401/403), ZeroSub asks Azure about the key first, and marks the account signed out until you fix the key only if Azure refuses it too; if Azure can't be reached to ask, the account is left as it is.

**Where the key is.** Only in the account's home, `$PASEO_HOME/zerosub/homes/codex-<id>/azure.json` (with the endpoint and prices), readable only by you. Unlike Claude and Pi accounts' folders, an Azure account's home stays in `homes/`, managed by ZeroSub: it's never moved out or given a terminal script, and removing the account deletes it, key and all, once no open agent uses it. (**A folder that's signed in already** is for Claude Code folders: to add an Azure account back, enter its key again.) `azure.json` is never linked into or out of any Codex home. The registry marks the account as Azure and keeps a short hash of the key, to spot the same key added twice; the app only ever gets its last four characters; ZeroSub never logs it.

**How it runs.** The home is a Codex home like any added account's: sessions, `AGENTS.md`, skills and the rest are links to `~/.codex`, and there's no `auth.json`. Its `config.toml` is its own: a copy of `~/.codex/config.toml` with `model_provider = "zerosub_azure"` put first (a top-level `model_provider` there is taken out) and this table added at the end:

```toml
[model_providers.zerosub_azure]
name = "Azure OpenAI"
base_url = "https://<resource>.openai.azure.com/openai/v1"
env_key = "ZEROSUB_AZURE_OPENAI_API_KEY"
wire_api = "responses"
```

It's remade whenever `~/.codex/config.toml` has changed, checked each time a session opens on the account. When Paseo opens a session there, ZeroSub sets `CODEX_HOME` to the home and `ZEROSUB_AZURE_OPENAI_API_KEY` to the key, read from `azure.json` right then; Codex sends it as `Authorization: Bearer`, which Azure's v1 API accepts.

**Usage.** In place of usage bars, the card shows the tokens used this calendar month (UTC): input (with how much of it was cached) and output, and an estimated cost. At the end of each turn on the account, ZeroSub reads the agent's Codex session file (`~/.codex/sessions/…/rollout-…-<thread>.jsonl`) and adds what the thread used since it was last counted. Totals are kept by model in `$PASEO_HOME/zerosub/api-usage.json` and start again each month. The cost comes from the price table in the account's settings (USD per million input, cached input and output tokens, per model; cached input without a price counts at the input price). With no prices it says "cost unknown". It's an estimate from Codex's own counts, not Azure's bill.

**Limitations.**

- A `profile` in `~/.codex/config.toml` that sets its own `model_provider` still wins over the Azure provider, as it would in Codex. An inline `model_providers = { … }` table isn't changed. What Codex itself writes to `config.toml` while running on the account (a project's trust level, say) goes to the generated copy and is lost when it's remade: set it in `~/.codex/config.toml`.
- The key reaches Codex through the session's environment, which Paseo starts the agent with; anything that can read that process's environment can read it.
- Token counts need the Codex session file. A turn whose file isn't found (a thread whose file is more than 120 days of folders back, or a Codex that keeps sessions elsewhere) is counted as "couldn't be counted", and the card says the totals are short. Turns run on the account from a terminal aren't seen.
- ChatGPT conversations can't change accounts, so a task that moved to Azure keeps its Azure tab; new agents go to a ChatGPT account once one has room, not that tab.

## AWS Bedrock accounts

A Claude account can also be Claude Code on Amazon Bedrock in your AWS account: Claude agents then run on Bedrock, billed per token by AWS, and ZeroSub manages the account like any other.

**Add one.** Under Claude, click **Add account → AWS Bedrock** (the same chooser offers a Claude subscription, an API key or token, and a folder that's signed in already) and enter:

- **Name**, as for any account.
- **AWS region**, as a code (`us-east-1`, `eu-central-1`). The form fills it in when the host names one: the daemon's `AWS_REGION` or `AWS_DEFAULT_REGION`, the region of its profile in `~/.aws/config` (or `AWS_CONFIG_FILE`), or, on an EC2 instance, the instance's own (IMDSv2). That's looked up only when the form opens, for at most a second and a half, never at startup.
- **Credentials**, from one of:
  - **Host's AWS credentials**: the AWS default chain where the daemon runs (its environment, `~/.aws`, an EC2 instance or ECS task role). Nothing is stored.
  - **AWS profile**: a profile in the host's `~/.aws/config`. Only its name is stored.
  - **Access key**: an access key ID and secret, with a session token for temporary credentials. Stored in the account's home (see below).
- **Models** (optional): model or inference-profile IDs for `ANTHROPIC_MODEL` and `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_HAIKU_MODEL`, as enabled in your AWS account. Empty ones keep Claude Code's own Bedrock defaults. Claude Code maps Paseo's own model IDs (`claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5`) to Bedrock by itself, but its built-in defaults for the `opus`, `sonnet` and `haiku` aliases can be older than what your region offers (in `eu-central-1`, `sonnet` pointed at a Sonnet 4.5 profile the region didn't have). If an alias fails there, fill in the Opus, Sonnet and Haiku models with inference profiles your AWS account has, such as `global.anthropic.claude-sonnet-5-5`.

There's no sign-in. If the host has the `aws` command, ZeroSub checks the credentials with it, only when you add the account or change its credentials or region: `aws sts get-caller-identity`, then `aws bedrock list-inference-profiles` in the region. Missing, wrong or expired credentials (or a profile that doesn't exist) aren't saved. Without the `aws` command, offline, or when listing inference profiles is refused, the account is saved anyway and a warning says so; its first turn tells for sure. **… → Bedrock settings** changes the region, credentials (an empty secret keeps the stored one for the same key ID), models and the price table. Removing the account deletes its home, with its AWS settings (and access key), once no open agent uses it, and its token counts; its agents move to the default account, as from any Claude account.

**When it's used.** It's billed per use, so by default ZeroSub never moves work onto it by itself, like any API-key account:

- Pick it for an agent (the account button, `/account <name>`, the next-new-agent pick), or make it the default; then new agents start on it.
- Automatic choices (failover at a limit, **Spread new agents across accounts**, a default that's out, **Fork the chat to the other provider**) skip it.

With **Use paid API accounts when every subscription is out** on (off by default; the same switch as for [Azure OpenAI accounts](#azure-openai-accounts), in Accounts or **Settings → Plugins → zerosub → ZeroSub preferences**), it takes over as a last resort:

- Automatic choices then use it only when every Claude subscription account is at its limit, disabled or signed out. A Claude agent that hits its limit moves to another Claude subscription account with room first, then spends a banked reset if **Use banked resets when every account is out** is on and one can be spent; only then does it move onto Bedrock in the same conversation, as it would to another Claude account, and its timeline says it runs on AWS Bedrock, a paid API, because every subscription account is out.
- With **Use banked resets when every account is out** on too, a Claude subscription account at its limit whose latest reading shows a banked reset it can use now goes before Bedrock: a new agent opens on it, and an agent already on it stays there when it resumes or the 30-second check runs, so its next turn spends the reset. Only when no reset can be spent does an agent start on, or move to, Bedrock.
- It isn't pinned there. Once its own account, or another Claude subscription account, has room again (or, with **Use banked resets when every account is out** on, one has a banked reset to spend), the 30-second check moves it back, and its timeline says so. New agents go back to a subscription account then too. A ChatGPT chat continued on Claude (**Fork the chat to the other provider**, or **Continue on Claude (new agent)…** from the account button) that lands on Bedrock is held there the same way: it moves to a Claude subscription account once one can take it. Only an agent you put on Bedrock yourself (picked for it, or Bedrock as the default) stays; when you change the default away from Bedrock with **Move open agents when the default changes** off, its open agents stay on Bedrock as your pick.

**Claude's Auto mode.** Paseo won't start a turn in Claude's Auto mode, its default Claude mode, on Bedrock ("Claude Auto mode requires the Anthropic API"). So ZeroSub never moves an agent in Auto mode onto Bedrock by itself (failover, a new or resumed agent, the 30-second check, a fork from ChatGPT), nor one whose mode Paseo doesn't say, and the agent's timeline says why when that leaves it at its limit: switch it to another mode (Accept File Edits, say) to let it move. Paseo can't say a new agent's mode before the agent exists, so on Paseo 0.16 and later ZeroSub notes the mode it's created in (in the agent's metadata, `zerosub.created-mode`, only while paid fallback is on and there's a Bedrock account), and a new agent in another mode starts on Bedrock right away. On an older Paseo a new agent never starts on Bedrock by itself: it opens on the subscription account, its first turn hits the limit, and failover then moves it to Bedrock. An Auto-mode agent put on Bedrock by hand or as the default gets Paseo's refusal; ZeroSub notes in its timeline to pick another mode, and leaves the account as it is.

Either way, Bedrock has no 5-hour or weekly limits, so the account counts as available unless AWS turns a turn down. What's read for that is a failed turn's failure and error rows, and Claude Code's own error replies ("API Error: …") among the turn's last two replies, whether the turn failed or completed (Paseo before 0.16 reports such a turn as completed), never an agent's reply that only mentions one. A completed turn's warnings, error rows and tool output (an MCP server's "HTTP 401 Unauthorized", an `AccessDenied` from a command the agent ran) are another service's, and never touch the account.

- Throttling (`ThrottlingException`, HTTP 429, "Too many tokens") sets it aside for a minute; an exceeded service quota (`ServiceQuotaExceededException`) for five. While every Claude subscription account is out too, its agents stay on it rather than go back to one at its limit (at failover, for idle agents, and at the 30-second check), and the agent that was turned down says every account is at its limit.
- Refused credentials or access (`AccessDeniedException`, HTTP 401/403, an invalid or expired security token, no credentials found): ZeroSub checks the credentials again first, as when they're saved (`aws sts get-caller-identity`, then `aws bedrock list-inference-profiles`). Only if AWS refuses them too is the account marked signed out, with AWS's answer on its card, until you change its settings. If they pass, or can't be checked (no `aws` command, AWS can't be reached), the account stays usable and the daemon's log says so.
- A model Bedrock names as unusable ("You don't have access to the model with the specified model ID", "The provided model identifier is invalid", a model that needs an inference profile) marks it signed out the same way without that check: only Bedrock words it so, and the credentials are fine. Change the model overrides in its settings.
- A model Claude Code finds missing in the account's region ("The model … is not available on your bedrock deployment") leaves the account as it is: other models still run there. The agent's timeline names the model and says to set the model overrides (see **Models** below) or pick another model for the agent.

**Where the credentials are.** The region, credential source, profile name, model overrides and prices are in the account's home, `$PASEO_HOME/zerosub/homes/claude-<id>/bedrock.json`, readable only by you; for an access key, so are the key ID, the secret and the session token. Unlike other Claude accounts' folders, a Bedrock account's home stays in `homes/`, managed by ZeroSub: it's never moved to `~/.claude-config` (or the folder picked under the Claude accounts) and gets no terminal script, since its access key reaches Claude Code only in the session's environment; removing the account deletes it, `bedrock.json` and all. **A folder that's signed in already** turns down a folder with a `bedrock.json`: to add a Bedrock account back, add it again with **AWS Bedrock**. `bedrock.json` is never linked into or out of any Claude home. The registry marks the account as Bedrock (`provider: "bedrock"`; a Claude API-key account has no such mark and keeps its own form) and keeps its region and source, an access key by a short hash of its ID. The app only ever gets the key ID's last four characters; ZeroSub never logs a secret, and leaves it out of what the `aws` command says when it's shown.

**How it runs.** The home is a Claude home like any added account's: shared entries are links to `~/.claude`, and there's no sign-in in it. When Paseo opens a session there, ZeroSub sets `CLAUDE_CONFIG_DIR` to the home, `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION` and `AWS_DEFAULT_REGION`, and blanks what would send it elsewhere or sign it in another way (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_CUSTOM_HEADERS`, the Vertex and Foundry switches). By source:

- Host: the daemon's own AWS variables are left as they are.
- Profile: `AWS_PROFILE` is set, and `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK` are blanked, since they'd come before it.
- Access key: those three are set from `bedrock.json`, read right then, and `AWS_PROFILE` and `AWS_BEARER_TOKEN_BEDROCK` are blanked.

The model variables are set from the overrides, or blanked so a model named for your subscriptions doesn't reach Bedrock. Its generated `settings.json` is `~/.claude/settings.json` with the account's own `settings.account.json` on top, as for any added account, then made to agree with that environment: the same `env` (never a secret), no `apiKeyHelper`, and, unless it uses the host's credentials, no `awsAuthRefresh` or `awsCredentialExport`. A proxy set for the account with **… → Proxy settings** stays in it.

**Usage.** In place of usage bars, the card shows the tokens used this calendar month (UTC): input (with how much was read from and written to the cache) and output, and an estimated cost. At the end of each turn on the account, ZeroSub reads the agent's Claude Code session file (`~/.claude/projects/<project>/<session>.jsonl`, which every Claude account shares) and adds the assistant messages written since the turn started, each one once. Totals are kept by model in `$PASEO_HOME/zerosub/api-usage.json`, with Azure's, and start again each month. The cost comes from the price table in the account's settings (USD per million input, cache read, cache write and output tokens, per model as Claude Code names it; a cache read or write without a price counts at the input price). With no prices it says "cost unknown". It's an estimate from Claude Code's own counts, not AWS's bill.

**Limitations.**

- An access key reaches Claude Code through the session's environment, which Paseo starts the agent with; anything that can read that process's environment can read it. Use the host's credentials or a profile to keep it out of ZeroSub's files.
- Project settings (`.claude/settings.json` in a repository) that set another provider or AWS credentials still apply on top, as they would in Claude Code.
- Token counts need the Claude Code session file. A turn whose file isn't found is counted as "couldn't be counted", and the card says the totals are short. Turns run on the account from a terminal aren't seen.
- The check covers the credentials, not each model: a model your AWS account hasn't enabled in the region shows up as a refusal on its first turn.

## Pi accounts

Paseo's built-in **Pi** agents get a section of their own once [Pi](https://github.com/earendil-works/pi) is installed where the daemon runs. Its first card is Pi's own login, `~/.pi/agent` (or `PI_CODING_AGENT_DIR` in the daemon's environment), with whatever it's signed in to. ZeroSub changes its files only when you edit its key or proxy on that card (see below; otherwise it only makes the directory and its `sessions` folder if they're missing, for added accounts to share), While a proxy is set on that card, ZeroSub gives that login's Pi agents the proxy as environment variables (see below) and checks the address Anthropic sees; otherwise a Pi agent on it runs as Paseo would run it without ZeroSub. Nothing else changes for Pi until you add an account: no scripts and no folders outside ZeroSub's own. **Add account** under Pi adds an Anthropic API key as an account, each with:

- **Anthropic API key**, sent as `x-api-key`.
- **Base URL** (optional): a gateway that speaks Anthropic's API. Empty uses `https://api.anthropic.com`, even when Pi's own `models.json` sends Anthropic's requests somewhere else.
- **Proxy** (optional): every request its Pi agents make goes through it, Anthropic's and any other provider's alike. Change it later with **… → Proxy settings**. The card shows the address Anthropic sees the account's requests come from (`IP: 203.0.113.7 (US)`), from Anthropic's `cdn-cgi/trace` fetched through its proxy when it's set: when the account is added or its proxy changes, and every half hour after. Pi's own login is checked too, but only while a proxy is set on it, and not while its `models.json` sends Anthropic's requests elsewhere; an added account with another base URL isn't checked.

Pick an account for a Pi agent from the agent's account button or with `/account`, or make it the default. ZeroSub never moves agents onto a Pi account by itself, the CLI login included, since either may be billed per use: "Balance new agents" leaves new Pi agents on the default, and an agent whose key is refused stays where it is until you pick another account. A Pi agent moves between accounts in place: Pi reopens its session file on the other key. Pi doesn't report usage, so Pi accounts have no usage bars, banked resets or automatic switching, and they're never forked to another provider.

**… → API settings** on Pi's own login card changes the Anthropic API key and base URL that login uses, in Pi's own `auth.json` (`anthropic`; an Anthropic sign-in made with `/login` is replaced by the key) and `models.json` (`providers.anthropic.baseUrl`), so `pi` in a terminal uses them too. **… → Proxy settings** there sets its proxy as `httpProxy` in Pi's `settings.json`, which `pi` in a terminal reads itself. ZeroSub also gives that login's agents the proxy as `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY`, so it wins over a proxy in the daemon's environment. Their `no_proxy`/`NO_PROXY` is the list they'd otherwise have, minus `*` and anything that would send Anthropic's traffic around it, plus `localhost`, `127.0.0.1` and `::1`. It does this only while no key or sign-in of the login's would cross the proxy over plain `http://`; otherwise it gives none, and Pi applies `httpProxy` itself. Each file is written where it really is (through a link to it), keeping the rest of it, under Pi's own lock on it, after a copy of it as it was goes to `$PASEO_HOME/zerosub/backups/` (the last five of each, readable only by you); a file that ends up holding a key or a proxy password is readable only by you. Leaving a key empty keeps it, a kept key only goes to the base URL it went to before, and a proxy is refused where a key or sign-in of the login's, for Anthropic or another provider, would go through it over plain `http://`: one in `auth.json`, in `models.json` (read as Pi reads it, comments and all) or in the environment, sent to the provider's base URL or one of its models'.

How it works:

- Each account has an agent directory of its own, which its agents get as `PI_CODING_AGENT_DIR`. It's set up in `$PASEO_HOME/zerosub/homes/pi-<id>`, then kept in `~/.pi-config/pi-<account>` (`ZEROSUB_PI_DIR` in the daemon's environment moves the default), beside its terminal script. The folder button under the Pi accounts picks another folder, and the accounts move there one at a time.
- A folder only moves while no Pi process runs with it as `PI_CODING_AGENT_DIR` (on macOS ZeroSub reads `ps -E`, on Linux `/proc`), no agent was routed to it in the last 30 seconds, and ZeroSub itself isn't working on it. Nothing waits for a move: a session that opens on the account, or anything ZeroSub does on it, while the folder is being moved makes the move give way (the folder goes back, and it's tried again at a later check), and once a move is saved new sessions get the new folder. A session that opens while the folder is away from both places opens on Pi's own login instead, never on the account without its proxy. Each move is written down first, so one a restart cut short is finished, or undone, at the next check. If Pi makes the old folder again meanwhile (a terminal running the old script, say), so the folder can't go back, the move is finished at the next check to the folder that has the account's key, and the one Pi made is left for you to delete.
- Everything in Pi's own directory (settings, extensions, skills, prompts, sessions and the rest) is linked in, except Pi's sign-ins (`auth.json`), `models.json` and its model catalog cache (`models-store.json`).
- The account's key, base URL and proxy are in its folder's `zerosub.json` (readable only by you); the registry keeps only a short hash of the key. `auth.json` is made from it and Pi's own: the account's key for Anthropic, plus the API keys Pi's login keeps for other providers. Pi's subscription sign-ins (`/login`, OAuth) aren't copied, because each copy would refresh its token on its own and leave the other with a spent one: models that need one stay on Pi's login. Pi reads a stored key as config (a value starting with `!` is run as a command, and `$NAME` is filled in from the environment), so the account's key is written escaped (`$` as `$$`, a leading `!` as `$!`) and Pi reads it exactly as you typed it. Pi uses a stored key before one in the environment, and the account's agents get `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_OAUTH_TOKEN` blanked anyway, so nothing from the daemon's environment goes to the account's base URL in its place. So are `ANTHROPIC_CUSTOM_HEADERS`, whose headers the Anthropic SDK adds to every request (an `x-api-key` line there would replace the account's key), and the workload identity federation variables (`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID`), which Pi would use for a token when no key comes out. `models.json` is Pi's own with Anthropic's base URL set to the account's, and any other key, headers, or a model's own `baseUrl` or `headers` for Anthropic left out, so no model carries the account's key to wherever Pi's own login sends it. Both are remade every 30 seconds and before an agent opens on the account, so don't edit them, or run `/login` with that directory.
- Agents on an account keep their sessions in the folder Pi's own login uses for that project (`~/.pi/agent/sessions/--<project path>--`, given as `PI_CODING_AGENT_SESSION_DIR` unless the daemon, the Pi provider's `env` or Pi's settings set a sessions folder already), so `pi --resume` finds them, and Paseo still resumes them after the account is removed.
- An account's proxy goes to its agents as `https_proxy`, `HTTPS_PROXY`, `http_proxy` and `HTTP_PROXY`, which Pi puts before its `httpProxy` setting, with `no_proxy` and `NO_PROXY` set to the list they'd otherwise have minus anything that would send Anthropic's or the base URL's traffic around it, plus `localhost`, `127.0.0.1` and `::1`. An account without one gets the CLI login's proxy the same way, while the login has one and the account's key wouldn't cross it over plain `http://` (its base URL's host stays in the no-proxy list if it's there). Otherwise it gets no proxy variables, and uses the daemon's network or `httpProxy` in Pi's settings, as Pi would. An added account's proxy is also written as `httpProxy` in a `settings.json` of its folder's own, made from Pi's with `httpProxy` on top (a link to Pi's again once the proxy goes), so `pi` started with that folder elsewhere goes through it too, unless its environment names a proxy. A kept key is never sent somewhere new: changing the base URL takes the key again, and so does a new proxy for an account whose base URL is plain `http://` to another machine (the proxy could read the key); remove and add that account again with both. Typing the key yourself is what allows it: the guard keeps a saved key from being sent somewhere new by someone who only sees its last characters, so a key typed together with a plain `http://` base URL and a proxy is used as given (the form warns about plain `http://`). A proxy is also refused while Pi's own `models.json` sends another provider's API key (which every account gets, stored or from the environment) over plain `http://` to another machine. Clearing an account's own proxy is refused the same way when its key goes over plain `http://` and the CLI login's proxy would then carry it. While a following account's folder is being moved, a new proxy for the CLI login is refused until the move is done; try again in a moment.
- Pi extensions are shared with every account, and one can still change where Anthropic's requests go after `models.json` is read (`pi.registerProvider("anthropic", { baseUrl })`, say): the account's key then goes there too. Only install extensions you trust with your keys.
- Anthropic refusing an account's key (`authentication_error`) marks it signed out; **Fix key** on its card takes a working one.
- Each account gets a script, `~/.pi-config/pi-<account>.sh`: put `~/.pi-config` on your `PATH` (the line to add is under the Pi accounts) and run `pi-work.sh`. It sets the account's `PI_CODING_AGENT_DIR`, reads the proxy variables its agents get in Paseo, and the same blank `ANTHROPIC_*` key, custom header and federation variables, from `zerosub.env` in its folder (ZeroSub keeps it up to date), so they win over what your shell exports, and runs `pi`. Scripts follow renames; ZeroSub never overwrites one it didn't write, and several daemons can share the directory.
- Removing a Pi account kept outside `homes/` only takes it out of ZeroSub: its folder, key and script stay (the script's second line then says ZeroSub no longer manages it). Add it back with **Add account → A folder set up already** and its folder's path: it comes back with its key, base URL and proxy, named after the folder. One still in `homes/` goes on the cleanup list, and the cleanup pass deletes it, key and all, once no open agent uses it. Pi accounts can't be disabled, since no other Pi account would stand in for one: make another the default or remove it instead.

Tested on macOS with Pi 1.4.0 and Paseo 0.15.0.

## Grok accounts

Grok is optional, like Pi. Nothing about it shows until a Paseo provider runs Grok Build's agent, `grok agent stdio` (as Paseo's own Grok entry does), and `grok` runs where the daemon runs, or until you've added a Grok account. Without the `grok` CLI you see no Grok section and no warning. Its first card is Grok's own login, `~/.grok` (or `GROK_HOME` in the daemon's environment), and agents on it run as Paseo would run them.

- **Add account** under Grok runs `grok login` for a new account. In a browser on the host's own computer, the page finishes by itself. Anywhere else, choose **Use a code instead**: open the page on any device and confirm the code ZeroSub shows.
- **Each conversation stays on its account.** Pick an account for a new Grok agent from its account button, with `/account` or the next-new-agent pick, or make it the default. Once an agent has a conversation, it stays on the account it started on, as ChatGPT conversations do, but without a hand-off: to use another account, start a new agent. Changing the default doesn't move existing conversations.
- **Usage is deferred.** ZeroSub runs Grok's own `grok usage --json` with the account's home, but does not interpret successful JSON until the CLI's real supported-route format is verified. The card stays unavailable and directs you to `/usage` inside Grok; timeouts and known CLI errors still say why.
- **No automatic switching yet.** ZeroSub doesn't watch Grok's turns for limits or sign-outs, so it never moves a Grok agent by itself. There are no banked resets for Grok, and Grok chats are never forked to another provider.
- An account that still has Grok conversations on it can't be removed until you archive them; its remove dialog can archive them for you.

How it works:

- A provider counts as Grok when it extends `acp` and runs `grok` (by path, or `grok-<version>`) with `agent … stdio`. One that joins a shared leader (`--leader`), is disabled, or brings its own login or endpoint in its `env` (`GROK_HOME`, `GROK_AUTH`, `GROK_AUTH_PATH`, the Grok API-key variables, external-provider variables, OIDC variables, `GROK_DEPLOYMENT_KEY` or `GROK_CLI_CHAT_PROXY_BASE_URL`) is left exactly as configured.
- Each added account has its own home in `$PASEO_HOME/zerosub/homes/grok-<id>`, which its agents get as `GROK_HOME`, with `GROK_AUTH_PATH` set to its `auth.json`. Known daemon-level Grok login, API-key, external-provider, OIDC, deployment-key and chat-proxy overrides are blanked for managed homes, so an account's agents don't fall back to another login, key or endpoint.
- The home keeps the account's own files: its sign-in (`auth.json`, and `mcp_credentials.json` for MCP servers), what Grok fetched for it (`settings_cache.json`, `models_cache.json`, `experiments_remote_opt_out`, a team's `managed_config.toml` and `requirements.toml`), and the running processes' locks, sockets, leader and logs. Everything else is linked to `~/.grok`, including `config.toml`, `sessions/`, memory, skills and plugins.
- ZeroSub reads who is signed in (email, user and team) from the home's `auth.json`, never its login itself.

Built against Grok 1.0.77 and Paseo 0.15.4 on Linux. A separate daemon verified two real logins running concurrently, next-agent and default routing, historical-session pinning across a reload, and the removal guard. Successful plan-usage JSON, quota exhaustion and removal after archival remain unverified.

## Cursor accounts

Cursor is optional too, and Linux only for now. Nothing about it shows until a Paseo provider runs Cursor's agent, `cursor-agent acp` (as Paseo's own Cursor entry does), and `cursor-agent` runs where the daemon runs, or until you've added a Cursor account. Its first card is `cursor-agent`'s own login, and agents on it run as Paseo would run them.

- **Add account** under Cursor runs `cursor-agent login` for a new account. Open the link ZeroSub shows in a browser on any device, including your phone, and sign in; there's no code to type.
- **Linux only.** On macOS `cursor-agent` keeps its login in the Keychain (or `~/.cursor/auth.json`), and on Windows under `%APPDATA%`. Giving an added account a login of its own there means moving `HOME` or `APPDATA` for the agent, and every tool it runs would get that too, so ZeroSub reports Cursor as unavailable on both and Cursor agents run as Paseo runs them. A variable from Cursor that moves only the login would fix both.
- **Each conversation stays on its account**, as Grok conversations do: pick an account for a new Cursor agent from its account button, with `/account` or the next-new-agent pick, or make it the default. To use another account for a conversation, start a new agent. Changing the default doesn't move existing conversations.
- **No usage yet.** `cursor-agent` has no command that prints plan usage, and ZeroSub doesn't call Cursor's dashboard with an account's login, so the card says usage is unavailable. Check it in Cursor's dashboard.
- **No automatic switching yet.** ZeroSub doesn't watch Cursor's turns for limits or sign-outs, so it never moves a Cursor agent by itself, and Cursor chats are never forked to another provider.
- An account that still has Cursor conversations on it can't be removed until you archive them; its remove dialog can archive them for you.

How it works:

- A provider counts as Cursor when it extends `acp` and runs `cursor-agent` (by path too, but not the shorter `agent` alias) with `acp`. One that is disabled, passes `--api-key` or `--endpoint`, or brings its own login, endpoint or folders in its `env` (`CURSOR_API_KEY`, `CURSOR_AUTH_TOKEN`, `CURSOR_API_ENDPOINT`, `XDG_CONFIG_HOME` or `CURSOR_CONFIG_DIR`) is left exactly as configured.
- `cursor-agent` keeps its login in `cursor/auth.json` under `XDG_CONFIG_HOME` (`~/.config`). Each added account has a home in `$PASEO_HOME/zerosub/homes/cursor-<id>` that its agents get as that variable. The agent's tools (git, gh, …) and Paseo's terminals get it too, so the home mirrors your real `$XDG_CONFIG_HOME` (or `~/.config`): every entry is linked into it, and tools read and write their usual settings. Only `cursor/` is the account's.
- With `XDG_CONFIG_HOME` set, `cursor-agent` keeps its settings, chats and ACP sessions in that `cursor/` folder too, instead of `~/.cursor`. So the account's `cursor/` mirrors `~/.cursor` (or `CURSOR_CONFIG_DIR` from the daemon's environment), with everything linked back except the account's own login, `cli-config.json` (it caches who is signed in, the team requests go to and the team's privacy mode) and `statsig-cache.json` (feature flags fetched for the signed-in user, stored with that user's id). Chats, ACP sessions and projects stay shared. A new account's `cli-config.json` starts as a copy of yours without the account's entries, so your model, permissions and sandbox settings carry over.
- `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN` in the daemon's environment are blanked for added accounts: `cursor-agent` would use either over the account's login and save it in its place. Your CLI login keeps using them, and ZeroSub warns that it does. A `CURSOR_CONFIG_DIR` there is blanked for added accounts too, so they keep their own `cli-config.json`.
- ZeroSub reads who is signed in (email, user and team) from `cursor-agent status --format json`, run with the account's home; it never reads the login file.

Built against cursor-agent 2026.11.13 and Paseo 0.15.4 on Linux. Sign-in up to the printed link, signed-out status and the folder layout were checked against the real CLI, and a separate daemon verified signing in to completion (from a phone) and two accounts running at once. Resuming a conversation on a second account and reaching a plan limit haven't been verified yet.

## Muse accounts

Muse is optional too, and Linux only for now. Nothing about it shows until Paseo's built-in Muse Code provider (`muse`) is enabled and `muse` 1.3 or later runs where the daemon runs, or until you've added a Muse account. Its first card is `muse`'s own login (`~/.config/muse/auth.json`), and agents on it run as Paseo would run them.

- **Add account** under Muse runs `muse login` for a new account. Open the device page ZeroSub shows on any device, check that it shows the same code, and approve it. Use a private window: the page approves whichever Meta account the browser is signed in to.
- **Each conversation stays on its account**, as Cursor and Grok conversations do: pick an account for a new Muse agent from its account button, with `/account` or the next-new-agent pick, or make it the default. To use another account for a conversation, start a new agent. Changing the default doesn't move existing conversations.
- **Usage** comes from `muse usage --json`, run with the account's folder: Muse's 5-hour block and its week. New agents skip an account whose usage is full, and a turn that stops at Muse's usage limit marks the account limited, so new agents go elsewhere; the agent itself stays where it is.
- An account that still has Muse conversations on it can't be removed until you archive them.

How it works:

- `muse` keeps its login in `muse/auth.json` under `XDG_CONFIG_HOME` (`~/.config`). Each added account has a home in `$PASEO_HOME/zerosub/homes/muse-<id>` that its agents get as that variable. As for Cursor, the agent's tools get it too, so the home mirrors your real `$XDG_CONFIG_HOME` (or `~/.config`): every entry is linked into it. Only `muse/` is the account's, and in it only `auth.json` (and its lock): `settings.json` and `trust.json` link back to yours.
- Muse's sessions, memory and caches are in `$XDG_DATA_HOME/muse` (`~/.local/share/muse`), which no account moves, so every account's sessions are in the same place.
- A Paseo provider entry that brings its own `META_API_KEY` or `XDG_CONFIG_HOME` in its `env` is left exactly as configured. A `META_API_KEY` in the daemon's environment is blanked for added accounts, and ZeroSub warns that your CLI login uses it.
- ZeroSub reads who is signed in from the display fields of the home's `auth.json` (`user_email`), never its keys, and whether the login works from `muse usage`.

Built against Muse Code 1.5.1 and Paseo 0.22.2 on Linux. The account folder layout (login kept apart, settings read through the links) was checked against the real CLI, and a second real account was signed in from the Accounts screen next to the CLI login, each reading its own usage. Resuming a conversation on another account, and the exact wording of a usage-limit turn as Paseo reports it, haven't been verified, which is why conversations stay on their account.

## Several hosts

Paseo installs plugins per host (daemon), so install ZeroSub on each host whose agents should use it. When more than one host has it, Paseo shows a single **Accounts (ZeroSub)** item with a host picker at the top.

- **Each host has its own accounts, default and preferences**, because the sign-ins live on the machine where the agents run. The Accounts screen and the sign-in dialog name the host they belong to.
- **An agent's account button always belongs to the agent's host**, and its **Manage accounts…** opens that host.
- **Sign the same account in on each host.** ZeroSub never copies sign-ins between hosts. Both providers rotate sign-in tokens, so two machines sharing one token sign each other out. Separate sign-ins of the same account work fine. Limits are per account, so every host sees the combined usage and switches when it runs out.
- **Remote hosts:** phones, and hosts without a desktop, get the code sign-in automatically. For a remote computer that does have a desktop, choose **Use a code instead** unless you're sitting at it.
- **Banked resets refill the account everywhere.** Automatic use re-checks the limit with the provider first, so two hosts can't spend two resets on the same limit.

## How it works

Each added account gets its own credential home under `$PASEO_HOME/zerosub/homes/`:

- Claude uses it as `CLAUDE_CONFIG_DIR`; Codex uses it as `CODEX_HOME`; Grok uses it as `GROK_HOME`; Cursor uses it as `XDG_CONFIG_HOME` (see [Cursor accounts](#cursor-accounts)).
- The CLIs keep each home's login separate: Claude in its own keychain entry (`.credentials.json` on Linux), Codex, Grok and Cursor in their own `auth.json`.
- Everything that isn't account-specific is a symlink back to `~/.claude`, `~/.codex` or `~/.grok`. For Claude that includes `skills/`, `plugins/` and `projects/`. `sessions/`, where running sessions register, is each account's own unless you switch it to Claude Code's default, `~/.claude/sessions`, so its sessions and those of the CLI and every account using that folder see each other. You can do that when adding the account (**Use the default sessions folder**, on the proxy step of a sign-in and in the API key and AWS Bedrock forms) or later from the account's card (**… → Share sessions with CLI** or **Use its own sessions folder**, with confirmation). Switching copies what the account's folder had into `~/.claude/sessions`, without overwriting anything there, and keeps the folder beside the link as `sessions.bak-<time>`; switching back gives the account an empty folder again. A folder added because it's signed in already keeps what it has. For Codex and Grok, `config.toml`, `sessions/` and more. Codex also shares its thread database through `CODEX_SQLITE_HOME`.
- Claude's `settings.json` isn't a link: it's made from `~/.claude/settings.json` with the account's own `settings.account.json` on top, and what Claude Code saves in that account (`/model`, say) is kept there. That's also where the account's own proxy goes, which you can set when you add it or later with **… → Proxy settings**.
- Claude's `.claude.json` holds the account identity, so each account keeps its own copy. It's seeded from yours, and your MCP servers stay in sync.

A `before("agent.session_open")` hook sets those variables for every session Paseo opens: create, resume, refresh and import. To move a live agent, ZeroSub reopens its session through Paseo's own reload (Paseo 0.16 and later), or with `paseo agent reload` on older versions. The CLI can't find background agents (ones another plugin starts in a background workspace), so on older versions those move the next time their session starts. It never interrupts a running turn; a busy agent moves when its turn ends, even when that turn ends at a limit. On Paseo 0.16 and later, a reload also cancels background work an agent left running after its turn (shells or monitors), so the 30-second check below and moving idle agents off an account at its limit wait for that work to stop. Failover at a limit, which ZeroSub also starts by itself, doesn't, and neither do moves you ask for, since that work can run for hours (a dev server, say). It looks at the agent again just before reloading it, and the moves it starts by itself also wait until nobody has used the agent for a minute, so a message you've just sent isn't cancelled. Only one move of an agent runs at a time. When failover's reload doesn't land (Paseo couldn't close the old session in time, say, or didn't answer within a minute), it tries again up to three more times, 15, 30 and 60 seconds apart, since Paseo goes on closing the old session meanwhile. The agent's timeline note waits for how that ends, and the follow-up goes out once the agent is on the new account. A turn that ends while a reload is under way counts against the account the agent is leaving: its old session answers until Paseo closes it. Every 30 seconds it also checks each open agent, and moves one off an account it can't work on (at its limit, signed out, disabled or removed) to the account it's routed to. That catches what no button press moved it for, such as a limit read from usage, and carries out a move that was waiting for a turn that never came. An agent whose account still works isn't moved unasked, even when it's now routed elsewhere (automatic switching turned off, a limit cleared, a move lost when the plugin restarted): its account button shows the move still to come, and it moves when its session next starts or when you switch it. A move that doesn't land isn't tried again for 30 minutes; the agent's timeline says so once, and it moves when its session next starts.

A custom provider that starts its CLI through `sandbox-run` (the `<provider>-sandbox` profiles of the Workspace Sandbox plugin) isn't routed: an account's home is a host folder the sandbox doesn't have, so its sessions keep the sign-in the sandbox gives them, and show no account button.

ZeroSub reads whether each account is signed in every 30 minutes, and again when a turn fails on what looks like a sign-out ("Not logged in", a 401, or "OAuth session expired and could not be refreshed"). Every process using an account's home shares its token, and a reading taken while another process renews that token can say signed out for a moment. So when a signed-in account reads as signed out, ZeroSub reads it again 10 seconds later, and marks it signed out only if that reading agrees.

Another plugin or script can pin an agent with `zerosub.agents.account`, as the account button does, and with `allowLimited: true` keep it on an account past that account's limit (see [Plugin contracts](#the-zerosubagentsaccount-rpc)).

A plugin that stops a session at its own threshold below 100% (95% of the week, say) sees a limit coming before ZeroSub does. It can ask `zerosub.agents.move_before_limit` to move that one agent to an account it names, rather than keep the session stopped while another account has room (see [Plugin contracts](#the-zerosubagentsmove_before_limit-rpc)).

Sessions ZeroSub didn't route run on your CLI login, and it counts them that way: one whose routing failed or took longer than 15 seconds, one opened while ZeroSub was off, and one of a CLI ZeroSub found unavailable where the daemon runs (Cursor on macOS or Windows, with a registry from Linux). The account button then shows the move still to come, which happens when the session next starts, or from the 30-second check once the CLI login can't work. A ChatGPT thread that has history goes back to the account it's pinned to, which holds it; one with no history yet (a new thread, or a hand-off's first open) is pinned to your CLI login instead, where its history is then written. A move ZeroSub started whose reload opened this way counts as not landed. To tell these sessions apart, ZeroSub forgets where an agent ran when the agent closes (Paseo 0.11 and later), and on startup for agents that closed while it was off. An agent that closed and opened again while ZeroSub was off still shows its earlier account until its session next opens.

Paseo stops waiting for a plugin after 30 seconds. Buttons that move agents, use a reset or refresh usage answer within about 20 seconds and leave the rest running: each agent's timeline says when it has switched, and the account's card shows the refilled limits once a reset is done.

Sign-in runs the official CLIs:

- Claude: `claude auth login`.
- Codex: `codex app-server`'s account API.
- Grok: `grok login --oauth`, or `grok login --device-auth` for the code.
- Cursor: `cursor-agent login`.

ZeroSub never implements OAuth itself and never copies an account's own sign-in to another, nor between an account's homes in other config folders, which each sign in by themselves (see [Claude providers with their own config folder](#claude-providers-with-their-own-config-folder-optional-linux)). The one thing it can carry between accounts, if you turn it on, is MCP servers' OAuth sign-ins (see [Share MCP sign-ins between Claude accounts](#share-mcp-sign-ins-between-claude-accounts-optional)).

## Privacy and security

- Credentials stay in the CLIs' own stores. ZeroSub's registry (`$PASEO_HOME/zerosub/state.json`) holds account names, emails, plans, which agent uses which account, continuation links with timeline positions, and, with **Continue agents when a limit resets** on, which stopped agents wait for an account to have room (agent and account IDs and the time each stopped). Handoff text stays in the agents' conversation histories; it isn't copied into the registry.
- Every write of the registry also leaves a snapshot in `$PASEO_HOME/zerosub/backups/`, readable only by you: the last 5 writes, then the last one of each of 12 recent hours and 7 recent days, 24 files at most. If the registry is missing, empty, not JSON, or has entries that don't validate (a hand edit gone wrong, say), ZeroSub restores the newest snapshot, keeps the damaged file as `state.json.bad-<time>`, and says so in its log.
- To show Claude usage, ZeroSub reads each account's current access token and calls Anthropic's usage endpoint, the same way Paseo's built-in usage display and `/usage` do. That read includes extra-usage spend; if Anthropic fails to answer it, ZeroSub reads once more without spend, so the usage bars never go missing for it. It never logs or stores tokens and never refreshes them itself. When you refresh usage (the ↻ button beside the title) or use a reset and a token has expired, it runs `claude -p /usage` so Claude Code renews its own sign-in. In the background it does the same at most every 30 minutes per account, and only for a reading that has passed its reset time or an account at its 5-hour or weekly limit. Codex usage comes from `codex app-server`.
- Grok usage invokes only `grok usage --json`, run with the account's home. ZeroSub doesn't call xAI's endpoints, read Grok's tokens, or interpret successful JSON before its CLI contract is verified.
- Cursor usage isn't read at all: ZeroSub doesn't call Cursor's dashboard API or read Cursor's tokens.
- Using a banked reset calls the provider's own reset endpoint with that account's sign-in, and only after you confirm (or turn on automatic use).
- Removing an account moves its agents to the default account, then signs it out (`claude auth logout` / `codex` logout / `grok logout` / `cursor-agent logout`) and deletes its home. This happens once no agent is mid-turn on it. Abandoned sign-ins are cleaned up the same way; one a restart interrupted is deleted only if it isn't signed in.
- ZeroSub only signs out or deletes homes it recorded for cleanup when you removed the account or started the sign-in, never a home just because the registry doesn't list it: a damaged or hand-edited registry may simply be missing accounts. Folders in `homes/` that no account uses are left alone and named in the log at startup.
- A folder outside `homes/` (where added Claude accounts are kept, or one added because it was signed in already) is yours: removing its account only takes it out of ZeroSub, and its sign-in, keychain entry, files and terminal script stay. The remove dialog says so and offers **Also sign it out**, off by default (not for Pi or Claude API-key accounts, whose key is in the folder). On, ZeroSub signs the account out once no agent runs on it, keychain entry included, and still leaves the folder and script; a sign-out after which it still reads as signed in counts as failed, and after three failed attempts it gives up, leaving the folder as it is. Your CLI login's own folder, or a link to it, is never signed out this way.
- An Azure OpenAI account's key is in its home's `azure.json` only (see [Azure OpenAI accounts](#azure-openai-accounts)), and is sent nowhere but its endpoint.
- An AWS Bedrock account's access key, if it has one, is in its home's `bedrock.json` only (see [AWS Bedrock accounts](#aws-bedrock-accounts)), and is handed only to its own sessions and the `aws` command that checks it. The region the Bedrock form fills in is looked up when it opens, never at startup.
- An account that still has ChatGPT, Grok, Cursor or Antigravity conversations on it can't be removed until you archive them, because they can't move. The remove dialog then stays open and lists each of those conversations by its title (or as an untitled agent) with its full Paseo agent ID, and offers **Archive all … and remove**: it archives those conversations, and only those (their history stays in Paseo and their work in your files), then removes the account. It leaves alone one that's working, waiting for your permission or running background work, since archiving would stop that, and one whose sub-agents are still open, since Paseo would archive them with it; the dialog says why for each, and the account stays until they're archived too. To keep working on a ChatGPT conversation, pick another account from its account button first: it carries on in a new tab there, and its old tab still needs archiving. ZeroSub doesn't hand them all to other accounts in one go: each would start a new agent that goes straight back to work.
- Your CLI login can't be removed from ZeroSub. To use the same Claude, ChatGPT, Cursor, or Grok subscription in a separate folder, use **Add account** under that provider and sign in again. Claude can also import a separately signed-in folder. ZeroSub pauses the matching CLI entry. When that entry was the default, new agents use the added account. Existing ChatGPT, Cursor, and Grok conversations keep their original sign-in. Enabling either entry pauses the other. Removing the added account restores the CLI entry and its routing if ZeroSub paused it for that account and it is still signed in to the same subscription.

## Limitations

- **MCP servers that use OAuth** (Linear, Notion, …) store their tokens per Claude account, so sign in to them once on each account, unless you turn on [Share MCP sign-ins between Claude accounts](#share-mcp-sign-ins-between-claude-accounts-optional) (not on macOS).
- **A long Keychain sign-in keeps an added Claude account's folder where it is (macOS).** Added Claude accounts move out of ZeroSub's `homes/` into `~/.claude-config` (or the folder picked under the Claude accounts) with their Keychain entry, which ZeroSub copies through `security -i`'s standard input so the sign-in never shows in the process list. `security -i` takes about 4,000 characters a line, and the sign-in goes on it as hex, so an entry over about 1.9 KB can't be copied that way; Claude Code's records of MCP servers' sign-ins (`mcpOAuth`) can make it that long. Such an account keeps its folder and works as before, and its card says why. ZeroSub looks at the entry again every 30 minutes, and moves the folder once it fits.
- **Shared settings apply to every account.** If `~/.claude/settings.json` sets an `apiKeyHelper` or API-key `env`, every account uses that key instead of its subscription. Likewise, an `[auth]` command, customer SSO (`[grok_com_config.oidc]`) or a model's own `api_key` in `~/.grok/config.toml` signs every Grok account in the same way.
- **A Grok sign-in set in the daemon's environment** (`GROK_AUTH_PROVIDER_COMMAND`, or `GROK_OIDC_ISSUER` and `GROK_OIDC_CLIENT_ID`) is used by your CLI login only. ZeroSub clears it for added Grok accounts, so one that can only sign in that way may fail to sign in or stay signed in; ZeroSub shows a warning when it's set.
- **Grok conversations can't change accounts yet.** A Grok conversation's history carries encrypted reasoning (Grok has an `encrypted_content_mismatch` error), which may be tied to the account that wrote it. Switching may be allowed later, once resuming a conversation on a second account is verified. Live switches would also likely hit Paseo's 3-second reload timeout for now ([getpaseo/paseo#8267](https://github.com/getpaseo/paseo/issues/8267)).
- **Grok usage is not displayed yet.** Successful plan-level `grok usage --json` output hasn't been captured on a supported route, so ZeroSub deliberately leaves usage unavailable and directs you to `/usage` inside Grok. Grok limits don't move agents (see [Grok accounts](#grok-accounts)).
- **Cursor conversations can't change accounts yet.** Resuming a Cursor conversation on a second account hasn't been verified, so they stay on the account they started on.
- **Cursor accounts are Linux only.** On macOS `cursor-agent` keeps its login in the Keychain or under `HOME`, and on Windows under `APPDATA`. ZeroSub won't move either for every tool an agent runs, so Cursor shows as unavailable there. A variable from Cursor that moves only the login would fix both (see [Cursor accounts](#cursor-accounts)).
- **Cursor usage is not displayed.** `cursor-agent` has no command for plan usage, and ZeroSub doesn't call Cursor's dashboard API with an account's login.
- **A Cursor agent's tools see the account's `XDG_CONFIG_HOME`.** Your `~/.config` entries are linked there, so tools read and change your usual settings. A tool that creates a new folder in `~/.config` while running on an added account creates it in the account's home instead, and a tool that replaces a file at the top of `~/.config` (rather than writing into it) replaces the account's link; the account's copy then stays separate from yours. Likewise, a file `cursor-agent` creates at the top of its own folder while on an added account (rather than inside a shared folder like `chats/`) stays in the account's `cursor/`. Removing the account, or cleaning up a sign-in that didn't finish, deletes the account's home and anything tools created in it. Settings you change later in `cursor-agent`'s own `cli-config.json` (model, permissions) don't reach accounts added before; change them on each.
- **Usage for an idle Claude account** shows the last reading until the account is used again or you refresh usage. If a window in it has passed its reset time, or the account is at its limit, ZeroSub also renews the sign-in in the background to read it again, at most every 30 minutes, so an early reset or one used on another machine shows up too. Anthropic rate-limits its usage endpoint (Claude Code and Paseo read it too), so a reading can be a few minutes old; the card then says when it was taken. Readings are saved in `$PASEO_HOME/zerosub/usage.json`, so they survive restarts.
- **A leftover Claude process after a move.** Rarely, an agent ends up with a second, untracked Claude Code process on the same session, and after a move it can keep running on the account the agent left. This is a Paseo bug ([getpaseo/paseo#9408](https://github.com/getpaseo/paseo/issues/9408), tracked in [#4450](https://github.com/getpaseo/paseo/issues/4450)); ZeroSub doesn't touch processes it didn't start. To check, run `pgrep -af stream-json` and stop an extra process by hand.
- **Password-protected daemons:** `paseo agent reload` can't authenticate. Agents then switch the next time their session starts, not immediately, and their account button and timeline note say so.
- **Imported Codex threads** (`paseo agent import`) are assigned to your CLI login, since that's where standalone Codex sessions come from.
- **Agents in background workspaces** (`paseo workspace create --background`) are left out of the list of agents Paseo gives plugins, so they have no account button: switch one with `/account` in its message box. Each still opens on the account it's routed to, switches when a turn hits a limit and moves off an account you remove, but changing the default, disabling an account and the 30-second check don't move it. So with **Continue agents when a limit resets** on, an open Claude agent there that waits carries on once the account it runs on has room, not another.
- **ChatGPT device-code sign-in** has to be enabled in ChatGPT → Settings → Security. The browser option works from a browser on the host's own computer.
- Tested on macOS with Claude Code 2.1.280, Codex 0.156.1 and Paseo 0.9.1; Grok accounts are built against Grok 1.0.77 and Paseo 0.15.4 on Linux, Cursor accounts against cursor-agent 2026.11.13 and Paseo 0.15.4 on Linux. Linux should work. Windows is untested.

## Plugin contracts

### The `zerosub.state` RPC (read-only)

Call `zerosub.state` on the `zerosub` plugin to read its account and routing state. The response carries `version: 1` as defined by `StateViewSchema`. ZeroSub 1.30.0 and earlier omit `version`. Treat a missing `version` as `1`. Set `refreshUsage` to request a fresh usage reading and pass `accountId` to limit the refresh to one account. [StateViewSchema](shared/model.ts)

`agents` has a row per open agent, so on a busy host it's most of the answer. To poll cheaply, send the last answer's `agentsSince` back as `agentsSince`: when the new answer has `agentsGone`, its `agents` holds only the rows changed since, and `agentsGone` the IDs of the agents that left. An answer without `agentsGone` has every row, as it does for a caller that sends no `agentsSince`. Releases without the option ignore it and send neither field.

Each `accounts[]` entry exposes these stable fields.

| Field | Meaning |
| --- | --- |
| `id` | Stable account ID, such as `claude-main`. |
| `family` | Provider family, such as `claude` or `codex`. |
| `status` | The server reports `ready`, `signed_out`, `limited` or `disabled`. A signed-out account reports `signed_out` even when disabled. A provider limit or a quota ceiling can make an account `limited`. |
| `limitedUntil` | ISO 8601 timestamp when the limit lifts, or `null` when there is no known limit end. |
| `scopeHomes` | Claude accounts only, with **Route Claude providers with their own config folder** on: one `{ folder, signedIn }` per config folder of a provider's own that ZeroSub routes, `folder` being its `CLAUDE_CONFIG_DIR`. `signedIn: false` means that provider's agents don't use the account until it's signed in there. Missing otherwise and from older servers. |
| `usage` | Latest reading, or `null` when unavailable. Each `usage.windows[]` entry has an `id` (a stable key such as `five_hour`), a display `label`, `usedPercent` (100 means full), and `resetsAt` (an ISO 8601 timestamp or `null` when unknown). |

Each `agents[]` entry exposes these stable fields.

| Field | Meaning |
| --- | --- |
| `agentId` | Paseo agent ID. |
| `accountId` | ID of the account the agent is routed to. During a pending move this is already the destination. |
| `pinned` | True for an account choice recorded for this agent, including a user pick or an automatic switch. |
| `pendingAccountId` | ID of the account the live session still runs on while an in-place move is pending. It is `null` otherwise, including during Codex hand-offs to another agent. |
| `movable` | True if the provider supports moving a conversation in place or the agent has no history yet. |
| `continuesLater` | `true` while the agent waits for an account to have room, and ZeroSub will send it the follow-up then (**Continue agents when a limit resets**). Missing otherwise, once the wait ends, and from older servers. |

On Paseo 0.16 and later, pass `metadata: {"zerosub.account": id}` at agent creation to request a starting account. ZeroSub reads the choice at creation and applies it if the account can take the agent.

To sign an account in for one of those folders, call `zerosub.login.start` with the account and the folder, then follow the returned sign-in (its `url` or `codeUrl`, `zerosub.login.code` for a pasted code) until `zerosub.state` lists it under `logins` with `step: "done"` or `"failed"`. It fails when the sign-in is another account, and that sign-in is undone.

```json
{ "family": "claude", "accountId": "claude-work", "method": "code", "scope": "/home/me/clients/a/claude" }
```

Consumers accept unknown `family` values and missing optional fields. The version increases only when a stable field is renamed, removed, or changes meaning.

### The `zerosub.agents.account` RPC

Call `zerosub.agents.account` on the `zerosub` plugin to pin an agent to an account, as the account button does, or pass `accountId: null` to let it follow the default again.

```json
{ "agentId": "agent-1", "accountId": "claude-work", "allowLimited": true }
```

`allowLimited: true` keeps the agent on that account past a provider limit, for an account that keeps working past it on extra usage. Routing doesn't swap it for another account, a limit hit mid-turn doesn't move it or carry its work on elsewhere, and moving idle agents off the account skips it. A limit stop like that adds a `zerosub-switch` row with `reason: "limit"`, `outcome: "stayed"`, `continued: false`, `continuedIn: null` and `allowLimited: true`. Without the flag a pin follows the usual rules: it refuses an account at its limit, and failover moves the agent off one.

The flag doesn't lift everything:

- A signed-out or disabled account is still swapped.
- A quota maximum set in Accounts is the user's own ceiling and still applies. A pin to an account at its maximum is refused with or without the flag, and an agent pinned with the flag moves off once its account reaches the maximum.
- Pinning the agent again without the flag, or with `accountId: null`, ends it.

The call throws, and changes nothing, when:

- `allowLimited` is `true` with `accountId: null`.
- The agent is gone, or its provider uses no ZeroSub accounts.
- The account is missing, of another family, signed out or disabled.
- The account is at its quota maximum, or (without the flag, with automatic switching on) at its limit.
- `allowLimited` is set for an agent whose conversation can't move in place (Codex, Grok, Cursor, Antigravity). Only Claude and Pi agents take it.

The response is a `ReopenSummary`. `reopened` lists the agent once its session moved to the account. `deferred` means it's busy and moves when its turn ends. `pending` means it was still moving when ZeroSub answered (after about 20 seconds); its timeline says how that went. `failed` carries an `error` for a reload that didn't land, and the agent moves when its session next opens. `continuedIn` is only set when a conversation that can't move in place carried on in a new agent; it's always `null` for a pin with `allowLimited`. An empty summary means the agent had no live session to move. The pin is saved in every case except a throw.

To confirm the pin before sending the agent work, read `zerosub.state`: the agent's `agents[]` entry has `accountId` set to the account, `pendingAccountId: null` once the live session runs on it, and `allowLimited: true`. Releases without the option don't send `allowLimited` in `agents[]`, and drop the field from the call without an error, so check for it in `zerosub.state` before relying on it. `metadata["zerosub.account"]` at creation only requests a starting account under the usual rules; follow it with this call to keep the agent there past a limit.

A pin made with this call is a user pick (`pinned: true` in `zerosub.state`). To hand the agent back to the default account and automatic routing, call this RPC again with `accountId: null`.

### The `zerosub.agents.move_before_limit` RPC

Call `zerosub.agents.move_before_limit` on the `zerosub` plugin to move one agent, between turns, to an account you name before its own account reaches its limit. It's for a plugin that stops a session at its own threshold below 100%, where ZeroSub sees no limit yet. The move is ZeroSub's own, as after a limit: the agent isn't pinned to the account (its binding is automatic), and the same guards apply.

```json
{ "agentId": "agent-1", "accountId": "claude-seat", "stopBackgroundWork": false }
```

```json
{ "outcome": "moved", "reason": null, "retryable": false, "accountId": "claude-seat", "detail": null, "waitingFor": null, "backgroundWork": [], "stopped": [] }
```

```json
{ "outcome": "waiting", "reason": "background_work", "retryable": true, "accountId": "claude-main", "detail": "…", "waitingFor": "background", "backgroundWork": [{ "kind": "shell", "description": "Run the test suite", "command": "npm test" }], "stopped": [] }
```

| `outcome` | Meaning |
| --- | --- |
| `moved` | The agent's live session runs on the account now. |
| `already` | It ran there already. Nothing changed. |
| `waiting` | A turn (`waitingFor: "turn"`) or background work (`"background"`, listed in `backgroundWork`) is running. Nothing changed and nothing is queued. Ask again once it ends, or with `stopBackgroundWork: true` for background work. |
| `pending` | The reload outlasted the answer (about 20 seconds) and goes on. Read the result from `zerosub.state` or the timeline row. |
| `refused` | Not moved. `reason` says why. |

`reason` is set for `waiting` and `refused`, and is `null` otherwise. `retryable: true` means asking again as is can work later. Treat an unknown `reason` as a refusal that isn't worth retrying. Keep `detail` for display.

| `reason` | Retryable | Meaning |
| --- | --- | --- |
| `busy_turn` | yes | A turn is running. |
| `background_work` | yes | Background work is running. |
| `switch_guard` | yes | It changed accounts 4 times in 10 minutes. |
| `in_progress` | yes | Another move of this agent is under way. |
| `reload_failed` | yes | The reload failed. The agent stays where it was, and its binding is put back. |
| `auto_switch_off` | no | Automatic switching is off in ZeroSub. |
| `not_open` | no | The agent is closed, archived or gone. |
| `not_allowed` | no | The caller's Paseo account may not change the agent (Paseo 0.23 and later). |
| `unsupported_provider` | no | Its conversation can't move in place: Codex, Grok, Cursor and Antigravity agents, even one whose `zerosub.state` row says `movable` because it has no history yet. Only Claude and Pi agents move. |
| `ineligible_target` | no | The account is missing, of another provider, an API key or paid stand-in (with or without paid API fallback), signed out, disabled, at its limit or at a quota maximum. Also returned when the account reached its limit while the agent reloaded, so routing kept the agent where it was. |
| `user_pinned` | no | The agent is pinned by the user, by `zerosub.agents.account`, or by `metadata["zerosub.account"]` at creation (that request pins a portable agent too). Release it with `zerosub.agents.account` and `accountId: null` first. |
| `landed_elsewhere` | no | The reload worked, but routing opened the agent on another account, which `accountId` names. |

`accountId` is always the account the agent's live session runs on when ZeroSub answers (`null` if it has none). To check a move later, read the agent's `zerosub.state` row. `accountId` there is where it's routed, and `pendingAccountId` is the account the live session still runs on while a move is pending (`null` once it has landed).

With `stopBackgroundWork: true`, ZeroSub stops the jobs Paseo can stop, within the time left to answer, then looks at the agent again and reloads it, which ends the jobs Paseo can't stop. If a turn started meanwhile, or a job couldn't be stopped, the answer is `waiting` and the agent isn't reloaded. `stopped` lists the jobs this call ended. On `moved` and `pending` that's every job it stopped or the reload ended. On any other outcome it lists only the stops Paseo confirmed, which stay stopped. Work the daemon owns (heartbeats and its own jobs) outlives a reload: it never holds a move back and is never stopped.

A move that lands adds a `zerosub-switch` row with `reason: "near_limit"`, `outcome: "switched"` and `continued: false`, naming the account it landed on in `to`. A reload that timed out adds an `outcome: "pending"` row, and the session moves when it next opens. A `pending` answer's reload adds the row it ends with: the `switched` row once it lands, or none if it failed (the binding is then put back). A move that doesn't land (`waiting`, `refused`) adds no row. Only a move that lands counts against the switch guard. If the call times out, or the answer is `pending` and no row appears, read `zerosub.state` as above before asking again.

Releases without this RPC reject the call as an unknown method. Keep the agent stopped or on its account then, as before.

### The `zerosub-switch` timeline row

ZeroSub records switch outcomes in the agent's timeline. The envelope has `type: "plugin"` and `kind: "zerosub-switch"`. Its `version` comes from `SWITCH_ROW_VERSION` (currently 1) and is independent of the RPC version. [SwitchRowSchema](shared/timeline.ts)

These fields in the envelope's `data` have been stable since ZeroSub 1.0.0.

| Field | Meaning |
| --- | --- |
| `family` | Provider family of the source agent. |
| `from` | Display label of the source account, or `null` when unknown. |
| `to` | Display label for the destination. It can be an account ID if the label is unavailable, or the provider name for an OpenCode fork. On a `stayed` row it may name the current account or an attempted destination. |
| `toFamily` | Destination family for a continuation in another managed family, or `null` otherwise. |
| `at` | ISO 8601 timestamp of the timeline event. |
| `reason` | What prompted the switch or attempt, such as `limit`, `manual`, or `exhausted`. `near_limit` (added with `zerosub.agents.move_before_limit`) means another plugin asked to move the agent before its account reached its limit, and comes with `continued: false`. |
| `outcome` | `switched`, `pending`, `continued`, `stayed` or `reset`. |
| `resetsAt` | ISO 8601 timestamp when the relevant limit lifts, or `null` when unknown. |
| `continuedIn` | A continuation reference with `agentId` and `title`, or `null`. Follow the reference whenever present, including on `stayed` rows. |
| `continued` | `true` only means ZeroSub sent a follow-up. This can happen on an ordinary switch that keeps the same conversation. |

Treat `detail` as display text only. A row with `reason: "exhausted"` and `outcome: "stayed"` means no eligible replacement account was available in the source family. A row with `reason: "limit"`, `outcome: "stayed"` and `allowLimited: true` means the agent is pinned to that account past its limit, so ZeroSub left it there on purpose; `allowLimited` is absent on every other row.

With **Continue agents when a limit resets** on, a row with `reason: "exhausted"` and `outcome: "stayed"` can carry `continuesLater: true`. That means the agent waits, and ZeroSub sends it the follow-up by itself once an account has room, so don't take its work over. Rows aren't changed afterwards. A later turn of the agent or a later row supersedes it, and `continuesLater` in the agent's `zerosub.state` entry says whether the wait still stands. When the follow-up goes out, ZeroSub adds a row with `reason: "limit"`, `continued: true` and `resumed: true`. That row has `outcome: "stayed"` when the agent carried on where it runs, which `to` names. It has `outcome: "continued"` with `continuedIn` when a ChatGPT task carried on in its tab for another account. `continuesLater` and `resumed` are absent on every other row.

Consumers accept unknown `reason` and `family` values and missing optional fields. The row version increases only when a stable field is renamed, removed, or changes meaning.

## Development

```bash
git clone https://github.com/kapybara-org/zerosub.git
cd zerosub
npm install
paseo plugin install "$(pwd)"   # run the working copy

npm run typecheck      # client and server bundles, separately
npm test               # .context guard first, then routing, failover, limit detection, usage, resets, forks
npm run audit:mobile   # no DOM/HTML in client code
paseo plugin reload zerosub
paseo plugin logs zerosub
```

`npm run guard:context` (also runs first inside `npm test`) fails when any tracked or staged path sits under `.context/`, and `npm run guard:history` fails when any commit since `origin/main` contains one. Keep local scratch out of the repository; the guard works on any machine, no local hook needed.

Code layout:

- `client/`: React Native UI (Accounts surface, sign-in modal, composer pill, commands, timeline note).
- `server/`: routing, account homes, Claude, Codex, Grok, Cursor and Pi adapters, failover, Pi account folders and scripts.
- `shared/`: RPC contracts and the view model.

Report problems at [github.com/kapybara-org/ZeroSub/issues](https://github.com/kapybara-org/ZeroSub/issues).

## Uninstall

Remove added accounts from **Accounts** first, so they're signed out. Then run:

```bash
paseo plugin remove zerosub
rm -rf ~/.paseo/zerosub
```

## Antigravity accounts

On Linux and Windows, ZeroSub works with Paseo's built-in Antigravity provider and `agy` 1.5 or later, as well as custom ACP profiles (`extends: "acp"`) that run `agy` (by path, or `agy-<version>`) with `acp`. Entries that are disabled, pass their own directory or endpoint flags (`--gemini-dir`, `--gemini_dir`, `--app-data-dir`, `--app_data_dir`, `--cli_dir_name`, `--cloud_code_endpoint`, `--use_stubby_auth`), or set `HOME`, `USERPROFILE`, or Antigravity auth variables in `env` are left as configured. The CLI login uses the same environment as Paseo. To add an isolated sign-in, choose **Antigravity → Add account → Google sign-in**, open Google's sign-in page, then paste the code it returns.

Each added account runs `agy` with a private home directory and its own file-backed sign-in, sharing `~/.gemini/config` (MCP servers, settings, skills, plugins, hooks, and projects) and `~/.agents` (when present) from the main home while keeping `~/.gemini/antigravity-cli` isolated. Tools launched by that agent inherit the account's home. Select an account or make it the default for new agents. From an idle conversation’s Account menu, choose another Antigravity account. ZeroSub snapshots that conversation (using Node's built-in `node:sqlite`, or `sqlite3` as a fallback) and reopens the same tab under the selected login. If the conversation cannot be copied or reopened safely, ZeroSub can carry the conversation into a new tab. With **Automatic switching** enabled, a quota error can switch to another eligible account, and **Keep going after a switch** resumes the work. The CLI account appears when ZeroSub detects a sign-in or when an existing conversation uses it. If its personal Google sign-in matches an added account, ZeroSub pauses the duplicate for new agents. To choose which one to use, make that entry the default. On SSH and on Linux hosts without a D-Bus session bus, ZeroSub reads the sign-in's email from agy's token file. On a desktop it uses Linux Secret Service via `secret-tool` (provided by `libsecret-tools` on Debian and Ubuntu), and checking the keyring for a desktop sign-in uses `gdbus` (`libglib2.0-bin`). On Windows, isolated accounts set `USERPROFILE`, `HOME`, and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` so each sign-in stays in a token file instead of Windows Credential Manager, and checking whether the CLI login is stored in Credential Manager uses `cmdkey` (ZeroSub does not read Credential Manager secrets, so CLI duplicate-account pausing applies on Windows only when `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` is set). When `agy` asks for a sign-in while one is stored, ZeroSub counts the account as signed out only if Google's token service (`oauth2.googleapis.com`) completes a TLS handshake, through `agy`'s proxy if one is set: offline, the account keeps its last state. ZeroSub shows the quota buckets from `agy /usage` for reference.

To open a saved Google account in a terminal, run `agy` with `HOME` set to that account's private folder and `SSH_CONNECTION=paseo` on Linux, or `USERPROFILE` and `HOME` set to that folder with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` on Windows. Run it on the same host and as the same user as the Paseo daemon. This reuses the account's file-backed login and can open its saved conversations.

To use a Gemini-compatible model gateway, choose **Antigravity → Add account → Gateway API key**. Enter the gateway's base URL and API key, with an optional HTTP or HTTPS proxy. The gateway receives the key as a bearer token. A remote gateway needs HTTPS. Pick the gateway account for the next Antigravity agent or make it the default. An explicit gateway default takes priority over balancing new agents. The gateway manages usage and billing. This flow was tested with `agy` 1.5.18.

Paseo reads its provider catalog before ZeroSub can route a session. On Paseo 0.17.4, keep the CLI login signed in so this probe can succeed. If a gateway model is missing from the new-agent picker, add its exact gateway model ID to `agents.providers.antigravity.additionalModels` in [Paseo's provider configuration](https://paseo.sh/docs/custom-providers#adding-or-relabeling-models). A new Antigravity agent uses that ID when it opens on a gateway that serves it.
