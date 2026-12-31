# Dispand

Status: Prototype

- **What it is:** an open-source, event-driven platform for running agents and automating work
  across any business domain. Users configure agents that act on business data, respond to
  events, run on schedules or handle manual requests, and stay involved by answering the
  agents' questions and approving their actions.
- **What it does today:** a web app where the owner assembles agents from harnesses (Claude
  Code and Codex CLI sessions run by the owner's own runners, or model APIs called by the
  server), skills and tools (MCP servers), gives them data tables and a memory (the
  workspace's, each table's, each agent's, and each person's private one with each agent, in their Jobs' prompts), wires them into
  workflows that run by hand or on a schedule, and works with them from dashboards. Plugins
  bring skills, agents and tools from Git repositories and skill sites, in the Claude plugin
  layout or the Agent Plugins standard's, whose Dispand extension also defines tables, agents
  and triggers a workspace can be set up from. **Stem**, a
  built-in agent at the top of the sidebar, is a chat with an agent that may work on the data
  and configure the workspace. The business it is told on day one goes in the workspace's
  memory, once its person approves it. Stem reads a workflow and proposes one, or its next version,
  as a change its person approves on a card that says what it does with nobody asked: when it runs,
  the agents it starts, what each Tool step calls and sends, and the rows it overwrites.
- **For whom:** a business that wants to hand recurring work to AI agents, whatever the
  business: a law firm, a software studio, a shop. An install has one organization with one
  owner, who invites the other people as managers, members or Read-only (an accountant, a client:
  they open tables and built pages, change and start nothing but may revoke access tokens they made before, and are never asked anything); a self-hosted install is
  limited to one workspace.
- **Direction:** agents own their triggers (data events, polled services, schedules, manual
  requests), each firing a bounded Job, and coordinate through business data, events and
  memory.
- **Product rules** (owner decisions, cheap to change):
  - Nobody connects an AI app (Claude, Claude Code) to a workspace before they can also disconnect it. A person
    sees the apps they connected in **Connected apps** and disconnects one at once; a manager sees and ends the
    workspace's other connections. A connection also ends once the app hasn't renewed its access for 30 days, and at its next call after its person lost access.
  - A schedule that falls due while Dispand is down fires **once** when it is back, for the
    latest missed time, never once per missed time.
  - A schedule follows its timezone's clock across **DST changes**: a time it names (02:30)
    fires once, on its first pass when that hour comes twice, at the end of the gap (03:00) when
    it never comes and the gap ends that day. An hourly or every-few-minutes schedule fires every
    real hour: twice in a repeated hour, never in a skipped one.
  - An agent's trigger is on, **off** or **on hold**. Off, what arrives meanwhile is lost. On hold, a schedule, poll, webhook or
    table-change trigger goes on listening and keeps what arrives (a webhook, up to 100 deliveries; a poll stops reading at 1,000 items), and starts nothing until
    someone releases it: what waited then starts within its hourly cap and its budgets, and a schedule fires once, for its
    latest missed time. Any member holds and releases, which never changes whose the trigger is, or drops what waits, after a
    second question. An agent with `configure` holds its own agent's triggers, and releases
    those it held itself, without asking; releasing one a person held, turning it off, deleting it or changing it so
    that what waits is lost needs their approval. It never drops. A person who turns a held trigger off is told how many go.
  - A schedule that falls due while a run of the same workflow is still going is **skipped**,
    and the skip shows in the workflow's recent fires.
  - A trigger that starts by itself (a schedule, a table change, a poll, a webhook) that an agent proposes is made
    **off**, unless its item says otherwise, and its approval card says so: a person turns it on. On the sheet a person
    chooses: **Create trigger** makes it on, **Create, off** makes it off.
  - A Table change trigger may hold up to five **conditions** on the row's values, a table view's filters, all of which
    must hold: read on the row when the change is matched, so "Status is Approved" with a change to Status starts a Job
    when Status becomes Approved. A change that doesn't meet them starts nothing and leaves no trace.
  - A trigger may say what each Job must leave behind (**Done when**): a row it added or changed in a named table, read
    from the Job's own Audit rows, and for a Table change, conditions on the row that started it, read when the Job
    ends, and a command that must pass on a public repository's branch, set only by a manager and run by the Job's runner on a
    fresh copy of the branch's latest commit, with no secret, within its time limit. The server checks it, never a model. A Job that ends well without it is failed with its own message; a check
    whose table or field was deleted is skipped and the sheet says so. A Job keeps the check it started with.
  - A person can **try** a saved schedule, poll or table change, on or off: one Job starts now for them, as the trigger
    would start it (a poll's on an item a read finds now, a table change's on a recorded change it watches and whose row
    meets its conditions now). It is a trial: steered from its start, so every change it wants waits for
    their approval, run on the workspace's credential and never on a personal subscription. The trigger is unchanged.
    A trial is tagged in every Job list and on its page, where its person turns the trigger on or tries it once more.
  - Any agent may have a trigger on **other agents' Jobs** (created, finished, or failed or
    stopped): its Job is told the other Job's id, agent and status, never its result or error,
    which it reads only through `jobs_get` if it may. It reacts to the workspace's Jobs and to shared conversations,
    never to a private conversation's, and says so wherever it is set up or shown. An agent's own Jobs never fire it.
  - **A conversation is private**: with any agent, only the person who started it reads it, with what its agent asked
    other agents. Managers see in the Audit who chatted with which agent, when, and what it changed, never what it says. What an agent writes
    from it (a row, a file) is the workspace's, and shows a link to the conversation only to its person.
  - **Its person may share a conversation with the workspace**, all of it and what comes next, and stop at any time. The dialog says what
    colleagues will read, which of their private conversations and memory it may quote, when it read some, and which machines keep a copy. A chat on a dashboard is shared from there too. Colleagues read it live on the same chat page, its cards included, and answer, approve and stop nothing; only its person writes in it, and
    nobody is told. While it is shared, its agents read what the workspace reads and save to its memories. When its person leaves, it stops and stays readable.
  - **Shared conversations are found in the sidebar and in search**, under "Shared by others", with their agent and their person's name, which a search
    finds too. Yours come first, under "Yours", and say when they are shared. None of yours leaves the sidebar because of
    how it was left (stopped, failed, paused, waiting): "Show More" reads on through them. A private one is in nobody else's list or search; only a manager learns
    that one waits, unnamed, when a budget or a limit per Job pauses it, and they can't open or stop it.
  - **What an agent learns in a private conversation goes to that person's private memory with it**, without asking: only
    their private conversations with that agent read it, and they alone see it, on the Memory page, from which they may
    move an entry to a memory the workspace reads. An agent that one asks saves nothing in any memory, but may write what it was told in a table.
  - **A run that isn't a conversation is the workspace's**: every member, and every agent that reads Jobs, can read what a schedule, a poll, an event,
    a button or a dashboard's form started, a workflow's runs and past ones included: its agents' instructions as they were then (while the agent exists), prompts, outputs, transcripts and questions. "Runs" lists everyone's
    and says who started each; "Your work" lists yours. Someone else's opens read-only: answering its questions and going on with it stay with
    whoever could before, unless a person moves what waits: whoever a Question or an Approval waits on may pass it to a colleague, and a person who
    manages the workspace may take over one that has waited 24 hours for the same person. Whoever gets it could already read that run (never someone
    with Read-only access), and manages the workspace when only a manager may approve it. Passing never answers, and no agent does it. What a
    conversation asks, a checkpoint and a personal subscription's items never move so. Stopping it stays with its person, or with a person who manages the workspace when no
    conversation is behind it and it isn't their workflow run, unless they left the workspace (`mayStop`). The exception: a run that used a **Managers only** table, read or written, is read
    by the workspace's managers alone from then on, and what it asks goes to them; a conversation that did stays its person's, and opens to managers alone once shared.
    An agent uses such a table only when a manager gave it by name and the person its Job works for manages the workspace; Stem and connected apps never do.
  - A chat says when **its agent moved** to another runner or model address: the next
    message takes the whole conversation there, or the first one after a pause while its session on the old runner is still open. It is a notice, and asks for no agreement.
  - An agent's schedule trigger set to **one at a time** skips a time that comes while its Job
    is still going, and the skip shows in the trigger's recent fires; set to parallel, every
    time starts a Job. (Firings from data events, when they exist, will wait instead of being
    skipped: an event must be handled.)
  - A Job runs the agent and the trigger **as they were when it was created**: editing either
    changes the next Job, never one already created.
  - Deleting an agent keeps its Jobs, with their transcripts, Questions and Approvals: a Job
    still going is stopped first, as from its page. Everywhere they show, those Jobs name the
    agent as "<name> (Deleted)" (the name it had when deleted), and they never run again. Its
    triggers, consult entries, rights and memory go with it. An agent or a tool a plugin brought stays the plugin's: it is listed as
    `<plugin>/<name>`, and it goes only with its plugin. Changing one of its fields (its name, its
    instructions, its tools, a tool's address) is yours to do: that field is then marked as yours,
    an update of the plugin replaces only what you haven't changed. When it would give an agent
    more (a tool, a table, a right), move a tool's address, reword what an agent is told, or
    meets something you changed yourself, Update first shows what it changes: your own values
    stay unless you take the plugin's, and nothing is applied until you confirm. What a new
    version adds (a table, an agent, a trigger, a tool) is named there too; the update makes none
    of it. Set up opens afterwards with them: it shows what each would be allowed to do, asks a
    harness for a new agent, and makes the ones you pick. What a new version no longer has
    goes with the update, unless it is in use: then the update's screen asks about it as removing
    the plugin would, "Keep as yours" or "Delete". When the plugin keeps a changelog, its notes for the new version
    are on that screen too. A plugin's table is never overwritten: each change its new version
    makes to it (a field added or removed, a type, choices, the order, its parent) is a box on
    that screen. What adds starts ticked; what would take values away doesn't, and says how many
    rows. A change you leave unticked isn't offered again. A tool an update gives an agent you
    already have asks before every action, until you say otherwise on the agent's page. "Reset to the plugin's"
    takes a field back. Its harness, its model, a tool's headers and sign-in are your settings and
    no update touches them. A plugin's skills work the same way, file by file (Settings, Skills,
    Files): a file you edit, add or remove is yours and stays so through updates, the others
    follow the plugin, and Reset takes one back. Removing a plugin removes what it brought. You are asked, on one
    screen and before anything is done, only about what is in use: something you changed, a table
    with rows or memory, an agent with a Job going, or anything of yours that uses it. For each
    you choose "Keep as yours" (it becomes your own, with everything that points at it) or
    "Delete" (what used it loses it); what a kept element needs is listed with it and kept too
    unless you say otherwise. An agent, a tool or a table a workflow uses can only be kept, and so can a table
    whose rows a field of one of your tables names, until that field is deleted. Deleting an
    agent stops its active Jobs and keeps their history.
    A plugin is kept whole for the agents you grant it on their page: with a CLI harness on a
    container runner, their sessions load it whole, its hooks, commands and servers included;
    otherwise they use only what was imported into the workspace.
    A standard plugin's stdio server is set up as a tool on the runner you pick; that runner runs
    it only once you allow it there, with the `dispand-runner allow-plugin` line its tool's page
    shows, and again after any update that changes the plugin's files or its command. A conversation started from a chat trigger completes after 30 minutes
    idle, or when it is stopped.
  - A run or a Job still going can be **stopped** from its page: its open steps fail with
    "Stopped", its questions expire and its sessions end at once, whatever they were doing. A
    stopped run is never resumed.
  - A Job of a schedule, a button, a poll, a webhook or a table change that **failed** can be **run again**, once, by
    its person or a person who manages the workspace: a new Job of its trigger starts from the input the failed one was
    given (the same time, item, delivery or change), with the trigger and the agent as they are now, and the failure is
    seen to. It stays the failed Job's person's, on their subscription only when they pressed. It counts toward the
    trigger's Jobs per hour. A stopped Job, a chat, a trial, one whose trigger is off, deleted or now reads another input,
    one whose input retention removed, one whose trigger a budget holds, or one whose poll item is tried again by itself or
    was handled by another Job since, is not run again.
  - An agent's Jobs touch the workspace's data only if the agent was given a bundle: **Work on
    data** (rows of all tables, or of chosen ones) and **Change tables and fields**. Within a
    bundle a Job asks nothing; outside it, it is refused. Taking a bundle or a table back
    applies to Jobs already running. Deleting a table or a field stays the owner's.
  - A session gets the skills and tools of its agent: skills on every session (a cloud session
    lists them and reads a skill's files when it needs them), the runner's own tools on a CLI
    session, tools reached by URL on a cloud session and on a Job's CLI session. A call of such a tool asks first, and on a CLI session an
    approval allows exactly the call that was shown, once. Managed tools keep these permissions
    even when the harness bypasses native command and file approvals.
  - Each tool's action has a workspace-wide enable checkbox on the tool's settings page.
    Disabled actions disappear from agents' permission lists and cannot run in Jobs, workflows,
    or polls. Enabling one restores each agent's saved Run/Ask/Off choice. Running CLI sessions
    need a new session to regain an action they lost. Newly discovered actions start enabled
    and Ask for existing agents.
  - Each action of a tool that an agent chose is **Run**, **Ask**, or **Off**. Its checkbox
    enables or disables it; when enabled, its Ask before use switch chooses Ask or Run. Enabling
    an Off action starts with Ask. Off actions are unavailable and cannot be called. An unrelated
    edit to the agent keeps these permissions. On a running CLI session, disabling applies at
    once; re-enabling applies in a new session
    (runner tools use these permissions in Job sessions too, and changing a tool's address makes all its enabled actions ask again). When
    a tool is added to an agent, the actions the tool calls read-only (and not open to the internet) start without asking
    and the others ask (for a tool from the catalog, the actions its entry lets run start without
    asking, and every other one asks, whatever the tool says); after that only the owner changes it, action by action, on the
    agent's page (under each tool) or through the memory choices on an approval of that action.
    A tool approval offers Just this call, Remember this for this run only, and, for a tool the agent
    chose or gets with one of its skills, in a Job, Remember this for this and all future runs. A run-only choice leaves the
    agent's settings unchanged; a future-run Allow sets Run and a future-run Deny sets Off.
    Workflow sessions offer run-only memory. The agent page also lists saved native CLI rules,
    showing the CLI, Allow/Deny decision and rule. Each can be removed there; removal takes
    effect when the agent starts its next session. An action
    that reaches outside can carry what the agent read, so it is worth keeping it asking on
    an agent that reads confidential data.
  - An agent that may configure the workspace can create or change agents, delete a table or
    a field, change which actions of an agent's tool ask before use, create, change or
    delete an agent's triggers, and add a tool from the catalog or by its address (without
    credentials: the owner enters those, or signs in, on the tool's page, which the agent
    links to; until then nothing calls the tool) or delete an unused one, only through a proposal: it lists the exact changes, the Inbox (and the chat it was asked in) shows each one whole with the names of
    what it points at, and approving lets that Job make exactly those changes, once each.
    Agent setup lists each tool's actions that run without asking; every other action asks.
    That list is saved with the approval, so changing a tool's defaults later does not change
    the grant. Plugin setup shows the same lists and asks for the updated review if they change
    before setup runs.
    A proposal may also list the tables, fields and rows to create, so a whole setup is shown and
    approved at once (up to 60 changes), a later change naming what an earlier one creates
    ("the new table “Matters” (item 1)"); once approved, the agent has Dispand make them in order, and
    a change refused on the way stops the rest, with what was made kept. A proposal may name
    the business it sets up: what it creates is then listed in the workspace's plugin
    "Generated: <business name>" (Settings, Plugins, Installed), which later proposals of that
    business add to. That plugin only lists: removing it keeps everything it lists.
    Once a change of a proposal is made, the chat shows a setup card: what the conversation's
    proposals made that can't run yet (an agent that needs a model or a runner, a drafted agent
    to set up, a tool to sign in to, a tool's key), each with its action in place. A sign-in
    comes back to the conversation, a key goes straight to the tool, and the agent says the
    setup is ready only once the card does. These steps tick themselves, and say how to do them and
    when the tool refused a key. Finished steps stay on the card, ticked and counted ("2 of 5 done");
    a list done whole is folded when the conversation is opened again.
    An agent a setup needs that can't run yet, such as one that must build and test code while
    no runner is connected (a cloud model has no shell), is proposed as a draft: it is kept in
    the setup's generated plugin, runs nothing and starts no Job. The card offers to connect a
    runner (or a model) now, and the plugin's row lists the draft with Set up once one exists.
    A setup drafted outside Dispand (Dispand's plugin in an AI app) is proposed whole by
    `setup_propose`: Dispand checks the draft, maps it to the items the agent would propose, against the
    workspace as it is (a name it already has comes back as a problem to fix), and makes the proposal
    under the draft's business name, with the agents no harness fits yet kept as drafts.
    Once a step is done on the card, the agent carries on by itself: the conversation shows
    "GitHub is signed in" as Dispand's line, never as the person's words.
    The same card lists what the agent asks the person to do outside Dispand (turn a setting on in
    another service), with or without a proposal: each step has a title and may have a
    short line and instructions that open. The person of the conversation ticks them; others who read it see them
    without the box. A tick is the person's word that it is done: it approves nothing, and the agent
    is told nobody checked it. The agent carries on once the last required step is done, whatever
    it was doing meanwhile; an optional step holds nothing back. The person may also say they can't do
    a step: the card then shows what the agent does instead, or the agent looks for another way. "Ask
    about this" starts a question in the message box, which the person finishes and sends. The agent
    is told never to ask for a key or a password in a step.
    A member's setup goes ahead without what only a manager may approve (a tool, a plugin, a
    marketplace, a budget or another spending setting): those items are left out of their proposal,
    the agents that need one are kept as drafts, and the card gets a manager's step ("A manager adds
    Gmail, a budget") holding the left-out items. Nobody ticks it: the member picks a manager on the
    card and sends it, or asks the agent to; it reaches that manager's Inbox as an Approval of those
    items, which shows them and nothing of the member's conversation. Approved, Dispand makes them,
    the step is done and the agent carries on, finishing the drafts. A member's proposal of only
    such items is just the step.
    While a required step is theirs to do, the person of the conversation also sees the next one in
    a line above the message box, once the card has scrolled away too: what it is, how many are
    done and its action. The line opens on the whole list, and goes once nothing required is left
    for them.
    Under the same rule, the conversation is in their Inbox ("Waiting for you") and counts as one in
    the bell: the setup, its agent, the next step and its action, and the whole list. It goes by
    itself once nothing required is left for them. "Not now" takes it out of the Inbox only, until
    the agent asks for a new step or the person approves more of the setup. No notification is sent.
    A plugin's table definitions are set up from its row (Settings, Plugins, Installed, Set up):
    the owner ticks them, reads the same changes a proposal would list, and makes them. A setup
    that stops keeps what it made, and the next one goes on from there: it reuses the tables and
    fields that plugin made before, even renamed, and never takes another table for one by its name.
    What it makes is the plugin's, listed as `<plugin>/<name>`: a table of yours with the same
    name stays apart, and neither goes without its plugin (a table kept when the plugin is
    removed becomes yours). Its agents are set up the same way, each on a harness the owner
    picks: a change you make to one is yours, kept through the plugin's updates. The triggers a
    plugin suggests are offered with their agent, ticked: a table-change trigger, a schedule, or
    a poll of a tool. One that can't be made yet (its tool hasn't signed in, its agent isn't set
    up) is listed with the reason and offered again later. A plugin's trigger is turned on or off
    like any other; what you change of it is yours. A server of the plugin, or a
    catalog entry, that an agent names and isn't a tool yet is added first, with no credentials:
    the owner enters them, or signs in, on the tool's page. A skill it names that isn't installed,
    or a server that runs on a machine or needs a setting, is listed, and the agent is made without it.
    A proposal's card leads with its outcome, in the person's words, and one sentence on the
    difference approving makes, both written by the agent. A single change shows its before and after; more
    wait in short groups the agent names after outcomes of the request, each change in one
    group, with what it configures. In them a table is drawn once, as its fields will be, with every change
    of it marked over the fields it has now; a large one folds away unchanged fields only (a new
    one, those past the first few). Triggers on a schedule have a section of their own, by their time. Last, just above the
    decision, "On approval" states what Dispand reads from the changes themselves: (with more than one change) an overview in a few plain sentences (for
    example "3 new agents can work on data in Ventures and Work"), then in view what costs change, what will be
    lost, who follows third-party instructions and what a workflow does with nobody asked, and folded who gains access
    (one line for each permission, table, memory or set of tool actions, naming every agent given it),
    who receives information and what else starts running (a kind that doesn't apply is left out). Groups only help reading: approving covers every change
    shown. Several proposals for one request stack under it, with how many await a decision.
    Nothing else an agent says approves anything. In a chat, each proposal shows its scope and has its own
    decision controls. You can approve it, decline it, or just reply: your message is the answer to every
    approval waiting above it, approves none of them, and the agent goes on from it and can propose
    again. When revisiting an answered proposal
    in chat or the Inbox, expand the change count to read its recorded scope. Refused
    changes are also counted beside the decision.
  - In a chat, the agent's words are shown formatted (headings, lists, code, emphasis). An
    image shows only when it is a file of the workspace, and a link says where it goes and
    opens only when clicked.
  - Nothing answers a Question or an Approval for a person: no timeout, no default. What was
    answered stays in the Inbox, with who answered and when.
  - An agent can ask for an approval in its own words before it acts; each request waits for
    its own answer, whatever the agent's permission mode.
  - A workspace has one Stem, and everyone talks to the same one: what each tells it, and what it remembers of that, stays
    theirs. Each person had their own before: the organization owner's stayed, each person kept their chats and, as private
    memory, what theirs knew, and the triggers of the others moved to it, turned off.
    It can't be deleted or renamed, by a person or through a proposal. Everything else on its
    page is anyone's to change, as any agent's, and stays as they leave it: its instructions (it starts
    with some), harness, model, skills (the platform skill too), rights, tables and chat (deleted or
    turned off, it is made again when someone opens Stem). It starts working on data and changing tables, on
    every table. Its budget is read on its page, and changed in Settings › Spending. Its "May consult"
    starts on **Auto**, and its "May escalate" on **Whitelist** with nobody picked: what its scheduled Jobs ask
    reaches whoever opened it first, then the organization's owner, and nobody else until someone picks them.
    An Approval such a Job waits on goes to the schedule's owner when it started (whoever created it or took it over), or, once they have left
    the workspace, to whoever opened Stem first, then the organization's owner.
  - An agent that can change the workspace (`configure`), Stem or another, may consult any agent, Stem
    included; one that can't may consult only agents that can't either. (From a CLI harness whose runner
    predates steered sessions, the first consults only agents that can change it too.) Nobody is
    asked first: what an agent does when asked from a conversation is as private as the conversation,
    and its own questions go to that person. Once an agent without `configure` has answered it, the conversation is steered:
    every change it makes waits for its person's approval, it consults no one more (unless its agent keeps its own settings: then the Job it consults works steered too), it is told to ask
    for all the changes left in one proposal (so is any agent that may configure the workspace), and
    on Claude Code or Codex it goes on in a new session that asks before every command and file edit.
  - The app opens on a new conversation with Stem. Until the workspace has a Stem,
    that page is a fresh install's first page. It looks like the chat about to
    start, short of the one thing it needs. While the workspace has no harness, a person who manages it
    pastes an API key in place (the key step of a new cloud harness). Connect checks the key and
    saves the harness with the values the form would start from: the provider's default model,
    a name such as "Anthropic (API)" and its icon. It asks for the model only when none is found
    for the key, and the rest stays editable in Settings › Harnesses. A refused key stays in its
    field with the provider's reason. A link offers Claude Code or Codex through a runner
    instead. A member who doesn't manage the workspace is told a manager adds the harness, and
    the page moves on once one exists. Once there is a harness, Stem is made with
    no choice to make: on the harness just connected, else on the workspace's oldest cloud
    harness, else its oldest CLI harness whose runner is connected, else its oldest harness.
    Its conversations are listed beside the chat, newest first, each named by its first
    message; "New conversation" starts another, and the page's address reopens one. The chat fills
    the page beside the sidebar. "Stem settings" changes its harness and model for new
    conversations and Jobs; existing conversations keep theirs. Leaving the model empty uses
    the harness default, and picking another harness clears the model override.
  - Stem's **weekly review** is a trigger like any other: a schedule it is made with, Mondays at
    09:00 in the workspace's budget time zone, turned off. The owner turns it on from Stem's triggers, where its time and time zone are
    set, and can edit or delete it; another agent with `configure` can be given one. It looks for
    agents with no trigger, tables no agent works on, tools waiting for a sign-in, Questions open more than
    three days and buttons pressed at the same hour often enough to be a schedule, and asks for
    one change per finding as an Approval in the Inbox; it carries out only what is approved,
    and doesn't raise a finding again for 30 days once its change was declined. The same review
    can be asked for in the chat.
  - The **platform skill** (`dispand-platform`, in Settings › Skills, built in and read-only)
    tells an agent how Dispand works and how to propose a setup. It comes with each version of
    Dispand. Stem starts with it; any other agent may be given it, which grants nothing. Its
    second skill, `dispand-guide`, is the user guide (`docs/user`) of that version: Stem answers
    how-to questions from it, reading a page only when asked, and names the page it used.
  - **Help** lists, searches and shows the same guide in the app, with no internet needed, and
    finds its pages from the workspace search. Pages for the hosted edition only are left out.
  - Before writing an agent from scratch, Stem looks for **community skills** in the skill
    directory (skills.sh by default; a self-hosted install sets another address or turns it off,
    `DISPAND_SKILLS_DIRECTORY`). Stem searches it directly, with no approval, and every word it
    sends is shown in the chat as the search's row. It is told to use only a few generic words for
    kinds of work; that is an instruction, not a check, so a word from the conversation or the
    workspace can reach the directory. A skill any scanner flags, or with fewer than 100 installs, is never offered. What
    the search, a marketplace's list or a plugin's preview returns is outside text: the
    conversation then asks before every change, and works only on a cloud harness for now.
    Stem proposes community skills; installing one is a proposal of its own. Its card shows where
    the skill is read from and the commit it installs at, its license, whether it holds scripts, the
    directory's installs and audits as last read, and every file, each opening to its plain text.
    A skill installed from a repository the directory gave is a community skill: every Job of an agent
    given it asks before each change it makes, and the card of that change says so. On Claude Code or
    Codex this needs a runner that takes steered sessions. An agent without `configure` given one
    asks for each row or memory write on its own: its person sees that exact write and approves or
    declines it, and it is made once, only once approved. Granting an agent a community plugin
    natively has the same effect, and its native version never runs: agents use the plugin's
    workspace copy, and it can't be installed natively on a CLI harness.
  - An agent writes skills: corrected on how it does a kind of work, or walked through a task, it
    proposes a new skill for itself or a change of one it holds (Stem and agents with `configure`:
    of any of the workspace's own), text files only. Nothing is saved until a person approves it;
    the card shows every file whole, a change before and after, the agents that follow it, and a
    warning when the conversation had read outside text. A skill changed since is never
    overwritten. Approved, it is the workspace's own, as one a person wrote. Built-in, plugin and
    community skills are never changed this way.
  - A button or schedule trigger must say what the agent does (its instructions); a chat starts
    with the owner's words.
  - A Tool step cut by a restart **fails and is never called again**: the owner checks the tool
    before running it again.
  - A for-each loop over a list longer than its cap **fails before its first iteration**.
  - A manager may put **every automation of the workspace on hold**, from Settings › Spending, for as long as they want:
    schedules, polls, webhooks and table changes keep what arrives and start nothing, while chats, the Jobs people
    start and those already running go on. Every page says so to everyone, with who held them, since when and how much
    waits; the other managers get one Inbox notice. Released, by a manager too, what waited starts in its usual order,
    within each trigger's hourly cap. No agent can hold or release them.
  - Every workspace has a **monthly budget** for its cloud model calls, **$50** until a person
    sets another or removes it, counted at list prices (or a manager's) in the budget time zone
    (UTC until set). Once the month's spend reaches it, work **pauses**: a call is never sent past
    it, and nothing is stopped, failed or dropped by the limit. It goes on at the month's reset, or
    at once when the budget is raised or removed. What the Inbox tells of spending (80% of the month
    used, a budget reached, Jobs at their limit per Job) is the workspace's: everyone who manages
    it sees it, with a notification where they allowed them once work is held, and the first answer
    settles it for all, with the name of who gave it; one about several Jobs stays open for the Jobs that answer left out. A workflow run at its limit per Job is also told to its starter, who alone can stop it until they leave the workspace. Steps on a person's own subscription cost
    nothing and never pause at a budget, and a person's schedule that runs on it goes on firing; past the share of a plan
    window that person set as their own limit, their next turns wait for its reset (they may continue a chat or a Job they
    started by hand); nor does a budget hold a model marked as not charging. A manager can keep part of a runner's own plan login
    for people the same way: past that share, work nobody waits for waits, and chats go on. Agents with `configure` read the limits and the spend, and may
    propose a change of them; it is made only once a person who manages the workspace approves
    it. A proposal's spending changes come first, each with its before and after.
- **What it did** (on every Job's page, for everyone who may read the Job): counted from the Job's own Audit rows, never
  written for it: rows created, changed and deleted per table, each tool action with how often and how it ended, its
  Questions and Approvals and their answers, memory written, consults and refused calls. A write to a person's private
  memory counts for that person alone. A Job that finished having changed nothing says so, neutrally, and Your work, an
  agent's Jobs tab and Runs mark it; not a conversation, nor a Job on Claude Code or Codex, whose own shell Dispand doesn't
  see (its page says "No row changed and no tool action through Dispand"). A Job card in a chat says the rows it changed.
  Agents with `configure` read it too (`jobs_did`), of their own tables.
- **Workspace teams** (no screen yet): named lists of a workspace's people, which its managers make and change, or an agent through a proposal one of them approves; every member reads them, and a team gives its people the permissions the workspace's Admins give it.
- **Audit** (sidebar, and a section of the page of a Job you started; only for the workspace's managers): what the agents' work did and met,
  newest first, 50 at a time. Today a Job's life: created (who or what made it), queued for its
  harness, started (on which harness and runner, or resumed), waiting for an answer, finished or
  failed (stopped by a person, at a declined checkpoint, by a consult taken back, or failed), and
  a trigger's firing that started no Job (skipped while its Job runs, refused, out of the
  agent's reach, or a Job's own change); its Questions and Approvals asked, answered (with the
  decision and whether a person or an agent answered) or expired; a checkpoint reached and
  answered (approved, don't ask again, or declined, with how many held events and Jobs it
  stopped); a consult asked and how it ended; and every Dispand tool a Job called, reads and
  refusals included (with the tool, the table, and why it was refused); every action of an
  agent's tools a Job called, and how it ended; and every poll, with how many new items it found; every trigger created (by hand, or the chat made when someone opens a chat with an agent that has none), changed, put on hold, released (or what waited on it dropped, with how many) or deleted, with its name and kind; a native plugin removed from a runner's CLI, or installed there again; and every change of a row of a primitive table, by a person or a Job, with the table, the operation and how many fields changed, when it was made (the Jobs it starts name the same event). Agents with `configure`
  read it too (`audit_list`), except rows about tables outside theirs and people's sign-ins, sign-outs, password changes and resets, and two-factor sign-in turned on or off. A row names what was touched (ids, names, counts and
  kinds), never what an agent read or wrote, and carries the trace it was recorded in: with
  `DISPAND_TRACE_URL` set, the trace id links to the tracing tool. Workflow runs have no rows but the one retention leaves when it removes their content.
  The page filters by who (you, an agent, the scheduler), agent, kind of action, what it was about, how it ended and a range of days; the filters are in the page's address, and a Job's page links to Audit filtered on that Job.
  Rows are kept 730 days by default; the organization's owner sets it from 1 to 3,650 days in
  Settings ("Data retention", for the whole organization), and older rows are deleted each hour. Agents can't read
  or change it, not even through a proposal: shortening it would erase the trail of what they
  did. Events and memory are not subject to it. In the same place, the owner sets how long a run's
  transcript is kept once it ended, and the values of a row change and what a poll found once
  recorded (90 days by default): past it, the content is removed and the record of what happened
  stays: a run is deleted with its record 730 days after it ended, or once the Audit's rows go if
  they are kept longer; a shorter Audit period prunes only the Audit ([Retention](architecture/retention.md)).
- **Memory:** a person's private entries, by agent, then the workspace's are on the Memory page; each table and agent has its own
  Memory tab. Entries can be added, edited, removed and restored, and a private one moved to a shared memory. An agent's entry can be
  reverted; one written without `configure` is marked "Not read by agents that configure"
  until accepted. Accepting lets those agents read it too.
- **Data** (the owner's memory, an Airtable-like grid):
  - **What it does:** tables of typed fields (text, long text, number, checkbox, date, URL,
    single select, files, and links to a row of another table) with inline editing; a table
    can be made primitive, so changes to its rows can start agents' Jobs, and given a parent
    table its rows belong to, field management (add, rename, reorder, retype,
    delete), sort and filter, a row detail and image upload, a CSV download of the rows
    the filter and sort show, and an import of a CSV file or an Excel sheet that matches columns to fields and says, before
    anything is added, how many rows come in and which cells can't be read, or makes a new table from the file's header. A retype shows how many cells
    would be cleared before anything changes. Data steps in a workflow create, update and find
    rows, and what they take from upstream is added to the agents' expected outputs. Grid and
    Table widgets show a table's rows on any page and update live, a Number widget one figure
    worked out from them (a count, a sum, an average, the smallest or largest), and a Chart widget
    that figure for each group of rows (by a single select, a checkbox, a link, a date or the
    creation time), as bars, as a line over time, or as a table of the same figures; pages are made, renamed, pinned
    to the sidebar and deleted in Settings › Pages.
  - **What it leaves out:** charts of several series, pivot tables, figures across tables, money and
    percent formats, import other than CSV and Excel (`.xlsx`), export other than CSV, formulas and rollups, relations between
    tables, saved views, and files from workflows (a Data step can't set a file field; files are
    uploaded by hand). Agents never read or write tables themselves: data reaches an agent only
    as values a workflow wires into its prompt.
  - **Limits** (owner decisions, cheap to change): 20 files of 10 MiB per cell, 200 fields per
    table, a page of at most 500 rows, 20 filters and 3 sorts per query, 50 widget pages per
    person and 50 built ones per workspace.

An agent’s runner-tool action permissions appear with its other tool permissions. Approved reads and drafts run without repeated questions; actions that require approval still ask. Taking a permission back also restricts sessions already running.

Stem uses a compact chat header, a conversation-history drawer and a centered welcome composer that moves below the messages once the conversation starts. Its composer opens the harness/model picker. Above phone width, Full page expands the chat over the application navigation, and the restore button or Escape returns to the normal layout.

Stem and dashboard chat widgets open a combined picker from the composer. It shows the agent, named harness, model and reasoning effort; a cloud or terminal icon identifies where the conversation runs. Clicking a column heading searches its options. Plugin agents are grouped under their plugin, and agent search matches qualified names.

On a phone, the same button opens a bottom sheet, "Conversation settings": a row each for the agent, harness, model and reasoning, showing the current value and opening its full-width list (agents and models have a search field), and under them whether the model settings are the agent's or this conversation's.

Choosing another agent opens that agent’s manual chat and its history. Any member may talk to any agent of the workspace, with nothing to set up first: an agent with no chat trigger that is on gets one, named "Chat", the first time someone opens its chat; a chat trigger of its own (with its own instructions, budget or limits) is still used first, and turning one off no longer stops a chat. A dashboard widget keeps its configured trigger or workflow. Model and effort selections apply to this conversation; a new conversation starts from its agent’s defaults. Agent settings and cloud and CLI harness settings show the saved default as a button that opens the same lists as the chat (a popover, or a bottom sheet on a phone), with custom model IDs and CLI aliases under "Custom model…", when a catalog cannot be loaded too.

A new cloud harness starts from its API key and provider (a key starting `sk-ant` picks Anthropic until the person picks a provider; OpenAI compatible asks for its base URL). A new Anthropic or OpenAI harness goes to the provider's own API: only a harness saved earlier with another base URL shows and keeps it. Next checks the key with the provider and opens the form preset with the provider's default model and a name such as "Anthropic (API)", numbered when the workspace already has it; when the check fails, the form says why and the fields are filled by hand.


In the chat of Stem, or of any agent that can change the workspace (`configure`), type `/` to find commands and skills from its harness, supplemented with
skills installed in Dispand. Search by name or description, use arrows and Enter/Tab to select,
or click an entry. Add arguments and send when ready; Escape closes the picker. Tab leaves
a loading or empty picker without submitting anything. Dispand-only
skills load for that conversation without changing the agent's permanent settings. Their
required tools retain normal approvals. Wait for a running turn to finish before adding a new
skill package. Harness discovery failures are shown explicitly; Codex currently exposes its
skills through this integration, but not its built-in command menu. Built-in Claude commands
retain Dispand's existing execution restrictions.

Chat uses assistant-ui's standard composer lifecycle: sending opens a fresh draft immediately;
if delivery fails, the submitted text, files and quote return ahead of anything typed since.
Select message text and choose “Quote in reply” to include it with the next message. The
quote can be removed before sending. Stem's starter prompts fill an editable draft and
never send automatically. While approvals wait (a proposal's, an agent's request in its own words or a tool's), a message
sent with its files and quote answers them without approving any, and joins the agent's turn, or waits in the
queue for its end when it calls a skill or a Question arrived just before. One
that appeared after you last saw the conversation is not answered, and one answered elsewhere keeps
that answer. While a Question, a checkpoint or values to confirm wait too, the message field waits for them.

An interactive chat completes after 30 minutes idle once its messages have been handled and
its questions and approvals have been answered. A workflow chat stays open if outputs or downstream
steps are still due. Sending another message to a completed chat continues the same conversation.

Chat attachments show upload and failure states and can be dropped onto the composer.
Server-validated raster images open in a preview dialog, including after reopening new
messages. Older attachments without raster metadata and other file types remain downloads
through the authorized file route. Consecutive routine tool calls share an expandable group;
questions, proposals and consult outcomes remain visible outside it.
