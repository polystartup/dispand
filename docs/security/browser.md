# The browser and the network, to the app

- **Every API procedure checks authorization**: it admits its caller through a gate (`signedIn`,
  `reader`, `member`, `manager`, `orgOwner`), but the seven meant to be public (`auth.setup`, `auth.resetPassword`, `auth.status`,
  `workspace.registerInvitation`, `workspace.registrationPreview`, `workspace.invitationProvider`, `workspace.invitationReturn`).
- **The read API (`/api/v1`) takes an access token and nothing else.** Its router (`packages/domain/src/api/`) is apart from
  the app's, holds only `GET` calls that read, and admits a caller through one gate of its own (`api/gate.ts`), which reads the
  `Authorization` header: no session, no cookie, no CSRF header (a browser sends no bearer by itself) and no header naming a
  workspace, as the token names it. The app's gates never look at a token, so none reaches `/api/rpc`. At each call the gate
  reads the token and its person's role, counts the call (600 an hour for each token), then checks the call's group, that the
  person still manages the workspace for `audit` and `usage`, and that the install doesn't refuse the organization. Every missing or
  dead token gets one 401 and every other refusal one 403, neither saying why; a token of another shape makes no query. Each call runs the read
  the app runs for that person; a Job's adds that the run is in no conversation, and gives the agent's outputs, never what its
  trigger was told, which may be a row's values. Answers are `no-store`, and each holds only what its output schema names. The key in a
  delivery's path is its sender's, so that request makes no HTTP span (`telemetry-requests.mjs`). The OpenAPI document alone needs no token: it holds the calls' schemas, nothing of the install.
  Requests without a live token have no limit of their own: each costs at most one indexed lookup.
- **A page loads from, and connects to, the app's own origin only.** Every HTML page is
  served with a Content-Security-Policy that keeps scripts and stylesheets (plus inline ones),
  images (plus inline `data:` and `blob:`), media and fonts to the app's origin, connections
  to it too, and allows no frame, object, foreign `base` or form target, nor being framed
  (`server/page-security.ts`). Text an agent wrote is shown in many places; whatever a
  renderer makes of it, the browser can't be made to fetch from, or send to, another host. A
  served file keeps its own stricter policy (`default-src 'none'; sandbox`). The one
  exception is a generated artifact the owner chose to run (below).
- **An agent's text is shown formatted, and loads nothing.** In the chat and in a Job's
  transcript on its run page, an agent's words go through one component (`components/chat/AgentText.tsx`): an image shows only when its
  address is one of the app's own files (`/files/<id>`, nothing else: no scheme, no host, no
  `..`), and is otherwise replaced by its description; a link is never an anchor but a
  button that shows its destination and opens it in a new window on a click, and only for
  `http(s)` and `mailto` (a path of the app's own, with no host and no `..`, navigates in the app instead); raw HTML in the text is not rendered. The owner's own words stay
  plain text. The page policy above stands behind it.
- **Voice never reaches Dispand.** Dictation (`components/chat/Dictation.tsx`) uses the browser's own speech
  recognition: the browser records the microphone, and the page receives only text, which lands in the draft the person
  still sends; no word said sends, answers or approves. It recognizes on the device where the browser says it can
  (`SpeechRecognition.available` with `processLocally`: desktop Chrome, Firefox). Elsewhere the browser sends the audio
  to its maker's service (Google, Microsoft, Apple, or the phone's own on Android), which the person is told before it
  is used and turns on per device (`lib/voice-choice.ts`, forgotten at sign-out). The microphone is asked for only by
  the browser, on a press. No audio, and no dictated text until it is sent, is stored, logged, put in telemetry or in
  Audit. Dispand sends no `Permissions-Policy` header, so the microphone and on-device recognition keep their default,
  the app's own origin. Read-aloud (`components/chat/ReadAloud.tsx`, `lib/read-aloud.ts`) reads one agent message on a
  press with the browser's speech synthesis, with a voice of the device (`localService`); a voice that sends the text
  to its maker (Chrome's "Google …", Edge's "Online") reads only after the person said yes on that device, forgotten at
  sign-out like dictation's. **Accepted:** what the person agreed to send to their browser maker's service is under that
  maker's terms.
- **In Chromium, a page connects to web addresses only: an artifact's frame can't use WebRTC.** Every page
  carries `Connection-Allowlist: (response-origin "https://*:*/*" "http://*:*/*"); redirects=allow`, which a
  `srcdoc` frame, and any frame in it, inherits. It names every web address, so links and sign-ins elsewhere
  still open: the page policy above decides what is loaded. A STUN or TURN server isn't one, over UDP or TCP.
  **Firefox and Safari ignore this header**: there, an artifact that runs can still send out what it holds. Checked on
  2026-12-16 in Chromium 159, Firefox 159 and WebKit 27.2; the end-to-end test "a running artifact's WebRTC
  reaches no server in Chromium" does it in each, and fails the day another browser applies the header.
  A frame's `<link rel="preconnect">` also opens a connection to any host, whose name can carry what the frame holds: seen in WebKit, and
  expected in desktop Chrome, as no policy covers it there (headless Chromium opens none at all, so our tests can't show it).
- **A generated artifact's code requires access to its Job, and only `artifact_show` makes one.**
  The code lives in `artifacts` and leaves the server only through `artifacts.get`, which admits
  the reader in the Job's workspace and returns the code only when they may read that Job (`readableRun`).
  Messages, snapshots, events, Audit rows and telemetry carry a reference (ids, title
  for the card, format, size) or less. A tool message gets an artifact reference only from
  `artifact_show` run by `callPlatformTool`: an MCP or native tool's result shaped like one is
  never stored as one. No route serves artifact code as a page.
- **A Job shown in a chat shows each reader only what they may read, and only `jobs_show` makes
  one.** Its tool message holds the Job's id and nothing read from it, so no status, name or
  transcript outlives a reader's access in the message, its events or its snapshot. `jobs_show`
  takes only a Job its own Job may read (`readableRun`), so a chat never names a colleague's
  Job or conversation, its person's conversation with another agent, or another workspace's Job. Each reader reads the Job through
  `runs.get` and `runs.stream` with their own access; a run gone, never there or not theirs
  answers one `NOT_FOUND`, so the chat can't tell them apart. A tool message gets a Job
  reference only from `jobs_show` run by `callPlatformTool`: an MCP or native tool's result
  shaped like one is never stored as one.
- **An artifact runs only for a reader who clicked Run on it, alone in an opaque frame.** Before that
  click, the chat shows a card (title, format, size) and, on "Show code", the code as plain text:
  nothing of it is rendered as HTML, so no frame, script or request exists
  (`components/chat/ArtifactPart.tsx`). Run first says, in the app's own words, that the code
  may then send anything it holds outside Dispand, and that it will run by itself from then on. The click is
  the consent, and the server keeps it (`artifact_consents`, `artifacts.setConsent`) for that person and that
  exact artifact: at their next visits, on any of their devices, it runs without a click, once scrolled into
  view. It covers nothing else. A revision is another artifact with its own id, so new code asks once; a
  colleague who reads a shared conversation is asked for themselves, and nobody's choice runs anything for
  someone else; a Job can't give it (`notJob`). Stop removes the frame at once and takes the consent back, on every device
  from its next visit. A Stop that can't be saved says so, and the button stays Stop to try again: until one is saved, the
  artifact may run at the next visit. Giving it, like reading the code, takes access to the artifact's Job at that moment.
  **Accepted:** code a person let run once runs again later with no new warning, and may then send outside what it holds, which
  is only its own code and what that person types in it: the frame gets no data of the app's. The code runs in a `sandbox="allow-scripts"` `srcdoc` frame (Generative Frame, `opaqueOrigin`, pinned
  to an exact version): an opaque origin, with no cookies, storage or access to the page. It
  enforces Generative Frame's policy (no CDN, no connection, no nested frame, no `eval`) and
  inherits the page policy above, which still blocks other hosts' scripts, stylesheets,
  images, connections and navigation if the frame's own policy fails. WebRTC is the channel
  no browser's CSP covers: a running artifact could use it to reach a STUN or TURN server.
  That is why it runs only after its reader's click. Its bridge to the chat gives it no tool; a prompt it
  sends only goes into the draft, which the owner still sends; a link opens only if it is
  `https:`, after the owner confirms its address, with `noopener`. Messages count only from
  the frame's own window. Expand exists only on a running artifact and mounts the same frame
  with the same options in a dialog under the app's own line saying the agent generated it and not to enter secrets
  in it; the frame is given the app's theme (colors and font), no data.
- **A page an agent built runs as soon as it is opened, and only the scripts a person approved run in it.**
  Its code is a copy kept by its approval (`page_versions`), read through `pages.get` by whoever may open
  the page (`accessible`: the members of its workspace, or its owner alone once it is Private; the person whose Job built it
  owns it, and a purged owner's Private pages go with them), and runs in the same frame as an artifact with a stricter policy (`apps/web/src/lib/approved-code.ts`):
  each of its scripts carries a nonce made for that frame (one loaded from an address gets none), the frame library's own is allowed by its hash
  (a test recomputes it at each upgrade), and nothing else runs: no `onclick="…"` attribute, no `javascript:`
  link, no script made of text the page shows, no `eval`. The approval is the safeguard, for every reader: the open
  page has no line around it saying who built it or what not to type in it. Before the approval, its card shows its code as text and runs it on a click only, as an artifact.
  Its frame holds no session: what its code asks goes to `pages.use`, which lets through only the calls its latest version
  declares (`page_versions.powers`; a change of the code or of the powers is a new version, approved again), on the tables it declares, each with the rights of the person who has it open, so a page gives nobody
  a right. What a call writes beyond the tables its input names (the cells a delete of rows clears in the tables that refer to
  them) is checked against those it declares in the transaction that writes, and a refusal names no table it doesn't declare. Its declared powers are lines of the card, and a test fails when a power has none. The approval is the consent: a page may
  change and delete rows and tables, and start agents and workflows, as declared, for every member, and nothing asks again; the card opens on what can lose data.
  Going back to an earlier version is an approval too: the person is told what that one may do, in the same lines, before it is the page again.
  A workspace moved by an encrypted file keeps its pages' approvals, as a move must feel like nothing happened: each comes for exactly the
  version it was given for, the same code and the same declared powers, written from the parsed record, and never widens what the page may do
  on the new side. A file whose page declares a power the new side doesn't know (not a key of `PAGE_POWERS`), or a value its rules for that
  power refuse (`Powers`), is refused whole at its check, before anything is loaded: nobody there approved that version
  (`imports/import.test.ts`: "a page's approval never widens on the way: a power this install doesn't know, or one its rules refuse, refuses the file before anything is loaded").
  **Accepted:** the agents its changes start are those of the moment the page was proposed or that dialog read; a trigger made, changed or enabled later starts its agent without a new approval, as it does for any other change of these rows.
  An agent started by a page works for the person who has it open but not as them: page code may run as the page opens, so the Job has no
  manager's right and never spends their own subscription.
  A change answers an id (with the cells a new type converts and clears, and a table it made whole), as the rest may be data the page doesn't read, and each one it makes or
  is refused leaves a `page.used` Audit row with who made it. A change's row is written in the transaction that makes it (`auditCall`, which each procedure a page may call to change something calls, the engine's for a start): if that write fails, the change isn't made. A refused or failed call changed nothing, and its row is written after it (a failure to write that one is logged and counted, not retried). A read leaves none; a dry run of `fields_retype` (it changes nothing) still does. The card's preview and an artifact in the
  chat never reach `pages.use`: they get the examples in their own code.
  A page's reads of Dispand itself (`pages/reads.ts`: See Jobs, See spending) answer their output schema alone, as the read API does: never a run of a
  conversation, the opener's own included (a chat, what it consulted, a private agent's or trigger's Job), never a run marked for managers, even
  to a manager, nor one holding a restricted item not every member may open, its own person included (`limitsOpenToAll`), and none of what a Job was told, said or failed with: ids, names, statuses, kinds, times, counts and amounts. Spending is by agent, never by person, as a member reads it, even for a manager: the reader's own private agents' work is one unnamed line, and another person's, or one deleted while private, is only in the total (a manager reads a private agent's cost on its settings, in the app). A reader is refused them.
  A page's work lists (`pages/work-list-read.ts`, See work lists) are those of the tables its power names (`seeWorkLists`, which is
  one of the page's tables, so a page naming one its opener may not open is not found by them), from the function that gives the
  table's own Work list (`takeList`), so the same order and reasons, read in one snapshot with the checks: a table the power doesn't
  name, one the opener may not open, and one only managers open under "all" (`reachOf`) are not found. Never a private trigger's list or a private agent's, whoever opens it; a row's state only of a Job the rule above lets
  through (no conversation's, none marked for managers or holding such an item, even to a manager); rows, Jobs and the pick by id, position, kind, count and
  time, and the pick's reason as the Work list's own sentence: never a value of a row nor a Job's id.
  What a page's triggers did (`pages/trigger-events-read.ts`, See what triggers did) is read in one snapshot: each fire of a
  table change, a schedule and a poll or webhook item, of workspace triggers of workspace agents only, by id, kind, status and time.
  Never a fire's message, an event's values, an item's content or its id (which is the sender's text), nor a poll's first items or
  a Job's own. A Job is named only when the rule above lets it through; the power names no table, so, as "all", a table change
  shows only for a table open to all, whoever opens the page (a member may have approved it): one only managers open, or one deleted
  since, is left out in the statement that counts the lines, so not even a gap tells of it; a Take next list on such a table tells none of its changes. A Job's start or end that a trigger received
  is there only for a Job the rule above lets through. A trigger made workspace from private shows its earlier table changes and due
  times, as its own settings do.
  A row's timeline (`pages/timeline-read.ts`, Follow a row) is of a table its power names (`seeTimeline`, one of the page's
  tables), read in one snapshot with the checks as the work lists are: the row's changes (the operation, the person by name or
  the Job), the fires of workspace triggers of workspace agents and its takes, the Jobs those started, and the Questions and
  Approvals those Jobs asked but one asked apart: whether and when answered, and by whom by name (an agent's only if it is a
  workspace agent, a person's only while they may open the workspace). Never a value, a question's words or answer; a Job only when the rule above lets it through, and the
  questions and a take's state only of such a Job (one with no Job left goes, as a Job deleted since and a drop before one ran look alike; one waiting says only that);
  a Take next list on a table the opener may not open, or that the page wasn't given (under "all", one only managers open, even to a
  manager), tells none of its fires, takes or Jobs, left out before each part is cut at
  its first 100. A row taken again keeps its earlier Jobs, found by their cause's event id, never what
  they were told. Their waits say what each waited for (a time, other Jobs, a change or a row), how it ended and when, never
  what it watched or what met it.
  A page's acts in Dispand itself (`pages/acts.ts`: Stop your Jobs, and turning triggers on and off) run as the person who has it open with a member's reach, even for a manager: it stops only
  a Job they started themselves (by hand, through Stem or from a page they had open), never one that only runs for them or that another person ran again for them, a conversation's, one marked for managers or one holding such an item, checked again under the Job's lock. Its transaction first holds the page's row and checks that the version that allowed it is still the page's, so a new version or a deletion waits for the stop or refuses it. Each leaves a `page.used` Audit row, written in the transaction that stops it. The app lets one through
  only on the person's click or key press in the page (`clickedOnly` in `apps/web/src/lib/page-calls.ts`). A click in the frame activates the app's window too,
  whatever the frame's origin, and a script can't make one. The app's own clicks and keys activate it as well, so a call within five seconds of one is refused, with "wait a few seconds, then click again"; they are kept from the app's first render (`own-inputs.ts`), so the click that opens a page counts, as does a way back or forward through history. The app sends its word that the call was clicked (`clicked`), and the server refuses an act without it, so a tab of an older build, which doesn't check, makes none. One click
  lets 10 through in five seconds. The end-to-end test "a generated artifact becomes a page that stops Jobs only on a click in it" checks a call on load, in a timer,
  from a script's `click()` and right after the app's own click, in each browser.
  Turning triggers on and off (`switchTriggers`, `triggers_switch`) goes through the app's own `triggers.update` with `{ id, enabled }`
  and `expected: 0`, so its checks hold (what a trigger turned on runs on, its subscription) and nothing waiting on it is dropped: one with
  waiting work is refused. Before the procedure reads the trigger, and again in its transaction with the trigger locked (`pageAct`), the act
  checks it is one the power names, a workspace trigger of a workspace agent, never a private one, and that neither it nor its agent names a
  table only managers open, whatever the opener's role, its tables held through the save; one out of reach gets the same refusal whatever it is. One on hold is refused (turning
  it off would lose its missed run), and so is one whose owner left, which a save would give to the opener with its Jobs on their
  subscription: the owner read before the save must be the one after it. A switch to how it already is saves nothing. Then it holds the page and
  writes the `page.used` row. The power's ids are checked when the page is proposed, and its list (`triggers_status`) gives name, agent,
  kind and on or off only.
  Asking for approval (`askApproval`, `pages/requests.ts`) asks one of the people the power names (`to`, members who answer
  Approvals when the page is proposed and when it asks, never a read-only person), or one of the teams it names, to approve a call of a change of rows the power
  names (`changes`): its tables, checked then for both the person who asks and the one asked, so a request never names a table
  its addressee may not open. Asking and withdrawing go through only on a click, as the acts above, each with its `page.used`
  row. The request is an Approval with no run (`questions.page_request_id`, its `page_requests` row): listed only to its
  addressee (`questions.pageRequests`), the page's note shown quoted, never as Dispand's words. On yes, the change is made through
  the app's own procedure as the approver (`pageApprover`, set by the server on their own answer's context), with their rights
  read in the transaction that records the answer, while the page is still at the version that asked: one they may not make
  refuses the answer, and the request still waits. On no, the change the page gave for a no, if any, the same way. A Job never
  answers one. The page gains no right, and its person neither. A new version withdraws the requests that wait
  (`page.requestWithdrawn`); a person has at most 10 waiting on a page, and a page 50, a team's counting once. Only a person asked
  may stop a page's requests (`questions.stopPageRequests`, `page.requestsStopped`): what waits on them is withdrawn (reason `stopped`),
  and the page can't ask them again, read under the page's lock that asking takes too, until they take its requests again
  (`questions.resumePageRequests`, `page.requestsResumed`). The stops (`page_request_stops`) are their workspace's rows, held with it.
  A team's request is a question for
  each of its people who can be asked then (the checks above, and not stopped), the team and its people held until the
  questions are in; with none, it is refused. Its answer takes the request's lock, is refused to someone no longer in the team,
  and settles every question of it that waits as that person's answer. Leaving the team closes theirs (`left_team`).
  A power that names a permission (`pages/powers.ts`: Stop anyone's Jobs, `jobs_stop_any`, Read the Audit, `audit_list`, and the agents' powers below) uses the opener's rights
  of that permission: a version holding such powers is approved only by someone who holds every permission they name, read in the
  transaction that writes it (`buildPageTool`), its Approval goes only to such a person (`managerOnly`) and the proposal is refused up
  front otherwise; bringing it back (`pages.restore`) takes them all too. Its calls go through only for an opener who holds the
  power's permission when they call (`pages.use`). A permission never opens a managers-only table. Every other
  power keeps a member's reach. `jobs_stop_any` never stops a conversation's Job, a private agent's or trigger's included. `audit_list` reads the Audit as the
  manager does in Dispand, with its output schema alone, and leaves out people's account rows (`ACCOUNT_ACTIONS`, `noAccounts`), as a Job's does. A test
  holds every power with a call of a manager's tool marked `manager`. What a page was shown is what it applies: each act on
  something it read gives back what it read, as a token keyed by the server (`shown.ts`) or the value as read, checked in the
  write's transaction, and a test lists every act with how it holds (`PageAct.applies`). The card says in one sentence what the
  page's code reads with no click (`unclicked`). Change agents and Delete agents (`pages/agent-acts.ts`) reach
  only the workspace's own agents, open to everyone, neither Stem nor a plugin's, checked before the call and again in the save's
  transaction with the agent locked; each goes through the app's own procedure (`agents.create`, `agents.update`, `agents.delete`)
  and its checks, its `page.used` row written in that transaction (`pageAct`). A new agent gets no table, tool, skill or bundle; a
  change sends only a name, a model or instructions, with the rest as it is, and only for the agent as the page read it, all
  of it (its tools, tables and skill packages included, given the page as a token), held again by the save with the agent locked
  (`expectState`): a save meanwhile is refused, never written over nor undone. Instructions are read by every member: a page that also reads the Audit could write
  what it read there into an agent's instructions on a manager's click, as a page that writes a table could into a row; the
  manager approved both powers, and the card says so in red when a version holds both (`agentsInstructionsAudit`).
  Set budgets and limits per Job (`pages/budget-acts.ts`) makes Settings › Spending's own writes (`changeBudget`,
  `changeJobLimit`, `changeTimeZone`) as the opener, for the workspace and the agents Change agents reaches, never a trigger;
  in the write's transaction, its locks held, it checks the opener still manages the workspace, the agent is still in reach,
  and the setting is what the page read (`before`), then writes its `page.used` row. It reads settings, never spending. Set model prices does the same with `changePrice`; its list of models leaves out every
  model only a private agent picks, the opener's own included, unless a manager priced it (as Settings › Spending shows every
  member). It gives a harness's provider and address only as the digest a proposed price is checked against (`endpointOf`), keyed by the server's
  secret key and bound to the harness (`SecretBox.mac`), so page code can't confirm a guessed address nor match two harnesses',
  checked again with the harness share-locked in the write, so a price never lands on an endpoint pointed elsewhere since.
  Change teams and Remove people (`pages/people-acts.ts`) go through `workspace.createTeam`, `updateTeam`, `deleteTeam` and
  `removePerson` and their checks, the `page.used` row written in their transaction (`pageAct`). A page never changes a team
  that holds a permission, nor what a team holds or who is in Admins: those procedures refuse any call that isn't a person's
  own (`notByHand`, `workspace/teams.ts`), and no page act or tool names the ones that change permissions or Admins. Their reads give people's
  names and roles, never an email, and roles stay the organization owner's.
  Invite people (`pages/invite-acts.ts`) invites only the addresses the approved version names, each with the role it gives,
  which the card lists one by one, through `workspace.invite` and its checks, the `page.used` row (no
  address) written in its transaction with the opener's manager role read there. Only a new invitation goes out: while one
  waits, `invite` leaves it as it is (its token and its e-mail sent once, `setWhere`) and the page is refused. The page never gets an
  invitation's link (not sent, the manager invites again from People, which gives a new one), and the e-mail is the app's own, with no text from the page. Its addresses are managers' to read: a page's history (`pages.versions`) and `pages_get` give them empty to anyone else, roles kept (`withoutAddresses`). The page's own code and the Job that wrote it may still show them to the workspace, which the card says. A page's invitation is never the organization owner's handoff (`from_page`), so it enrolls no new account until reissued from People. **Accepted:** on an install that sends e-mail, a page that also reads something private could tell an address it names one bit by whether it invites it; a manager approved both the page and the address. The app lets an invitation or a removal through only as its click's one change (`clickedOnly`), so a click tells one address one bit. Where several addresses it names reach one mailbox, all approved by a manager in a version whose card names them, that mailbox may tell which of them it invited, or none: more than one bit, all of it from which approved address the click chose. That bit is all: the page revokes no invitation, since whether a link it sent still works would be another (People revokes). It may tell it again on a later click, by inviting the same address once its invitation was accepted or expired, or by removing someone it invited who already belonged to the workspace, which ends that link: each needs a page a manager approved and a person's click, so it stays one bit per click. It reads only the addresses it names, as invited,
  in the workspace or neither. Its calls carry addresses only since a page's exits are proven closed in Chromium, Firefox and WebKit.
  Change tool permissions (`pages/tool-acts.ts`) sets one action of a tool to Run, Ask or Off through
  `agents.setToolPermission` and its checks, only for the agents Change agents reaches, checked again in its transaction with the opener's manager role and the action as the page read it (all it lists of the action, the tool's
  revision and, with strict permissions, what a Run is given for: the plugin's commit, the skills' files, the agent's revision), given the page only as a digest keyed by the server and the tool; it never sets limits by arguments (`setToolLimits`, a person's own act) nor touches a tool's set-up. It is red on the card:
  Run lets an agent use an action without anyone asked.
  Manage plugins (`pages/plugin-acts.ts`) updates a plugin through `plugins.updatePreview` and `plugins.update` only to the
  commit the page read as offered and only when update by itself would move it (`quietGate`: nothing added, removed or
  widened, no instructions, conflict, worse scan or, without plugin scans, code changed; without them the approved native revision stays, `movesNativePin`), and uninstalls one through
  `plugins.uninstall` with a stated keep or delete for every element, as `plugin_removal` read them (`reviewed`). The update
  applies exactly as its preview showed it, as an update by itself does (`asPreviewed`): the preview's token covers what it writes
  of the plugin, its stdio servers' files whole, so content read again differently, at the same commit too, is refused. Both
  check the opener's manager role and write the `page.used` row in the procedure's transaction (`pageAct`), and the
  update's element writes after it carry no `pageAct`. It never approves native code or settles a
  conflict. It is red on the card: an uninstall deletes what isn't kept.
  Install plugins (same file) installs through `plugins.install` only the skills the approved version names of the entries
  it names, from the workspace's own marketplaces, each with the `reviewed` token `plugins_preview` gave: the commit and the
  files the card showed, read again and refused once its marketplace lists anything else. Checked when proposed too, and the
  card names each entry's marketplace and commit (`PageShown.plugins`). Never its MCP servers (their addresses and settings),
  agent files, setup or a native install, which stay the owner's as for a Job's install, and it pins no native revision, which
  waits for its own review. An entry from a repository the skill directory found is refused when proposed, on the click and in the install's own read:
  its files and scripts are reviewed where they are shown (Plugins, or a Job's install item), never on a page's card. With plugin scans, only a finished
  scan with nothing found (`clean`) passes, given as the one shown; else the person installs it in Plugins. Its
  `page.used` row is written in the install's transaction (`pageAct`), with the opener's manager role read there.
  **Accepted:** an install or update click makes the server read the marketplace before any refusal, so a page that also reads
  something private could tell that marketplace's host one bit per click by whether it clicks; a manager approved both the page and that marketplace. An install or update is its click's one change (`clickedOnly`), so a click makes one such read.
  **Accepted:** a table given to the trigger's agent while a switch is being saved isn't seen by it: holding the agent would take it after
  the trigger, against the order every path locks them in (agent first, `engine/step-rows.ts`). The tables it names are held.
  **Accepted:** this proves the person was acting in the page a moment ago, not which button they meant; the server can't check it, as the page's code runs in their browser.
  A browser set to keep its activation longer than five seconds (Firefox's `dom.user_activation.transient.timeout`) lets the app's own click count past that time: the person's own setting.
  An agent with `configure` reads a page's code and powers (`pages_get`) whatever its tables, as every member can: the code holds a row's value only
  if its builder wrote it in, and the guide for agents keeps the workspace's data out of the examples a page holds.
  A page that declares one of these reads (`dispand` in `PAGE_POWERS`) runs with its exits closed (`apps/web/src/lib/closed-exits.ts`):
  its nested frames, objects and `<link>`s are taken out of its code before it runs, and a nonced script of Dispand runs before
  any of the page's own. It removes WebRTC and speech, and refuses a nested frame or `<link>` however the page adds one: created, parsed
  from markup, moved in from a template or another document, or in a shadow root. What parses markup into nodes (`DOMParser`, `createContextualFragment`, XSLT) gives them stripped, template contents included, and markup it assigns is parsed apart and stripped before it is inserted, as a hint acts the moment it is inserted, and the frame's policy adds `webrtc 'block'`. The page's code shares the script's realm: each method the script uses is taken before the page runs and called as taken then, so redefining one (`matches`, an iterator, `Function.prototype.call`) changes nothing it does. `document.write` is refused too. It also refuses links out
  and prompts to the chat. The end-to-end test "a generated artifact becomes a page with Dispand powers, its exits closed" tries each of
  these ways in each browser. It also checks that a STUN server and a TCP listener of the test never hear from the page.
  **Accepted:** closed means the browser's own exits: a page that may also write rows can put what it read in a table, where that table's triggers and readers take it, as any of its writes.
  **Accepted:** the script refuses what it knows of: a way to open a connection that a browser adds later goes through until it is listed.
  **Accepted:** for a page without such a read, WebRTC stays open in Firefox and Safari, so there a page's approved code could itself send out what
  the page holds. A `preconnect` (above) can do the same, in Chrome too. Whoever approves a page approves its code.
- **The frame's isolation holds in Chromium, Firefox and WebKit.** The end-to-end checks of the two
  items above (`apps/web/e2e/assistant.spec.ts`: the probe artifact, the page policy alone, the foreign
  messages, Expand) run in each browser (`E2E_BROWSER=firefox` or `webkit`, one of Playwright's own
  builds: `pnpm exec playwright install firefox webkit`, then
  `E2E_BROWSER=firefox E2E_PROJECT=assistant pnpm run test:e2e --project=assistant --grep "the lawyer|generated artifact|running artifact"`
  from `apps/web`; the first of those specs sets the app up for the others). Checked on 2026-11-28 (Playwright 1.65.1:
  Firefox 159, WebKit 27.2); every check passed in all three:
  - an external script, stylesheet or image, and navigation of the frame, are not requested (the probe
    host, which answers when asked, is never reached; a control frame shows that such a request would
    be seen), nor is the frame's `fetch` to `/api/rpc`;
  - a script of the frame can't reach the parent's document or `localStorage`; the inline scripts of the
    artifact and of the bootstrap still run, under the page policy;
  - Run, Expand, links, prompts and foreign `postMessage`s behave as in Chromium.

  One difference, which holds nothing: reading `document.cookie` from the frame throws a `SecurityError`
  in Chromium and Firefox, and answers with an empty string in WebKit (the test sets a cookie the page reads and checks the frame gets
  nothing). CI runs these checks in all three browsers. Not covered in
  Firefox and WebKit: WebRTC (above), which is why an artifact runs only once its reader has clicked Run on it.

- **First-run setup creates the initial owner.** Sign-up is disabled; `auth.setup` (public) creates the
  owner only while no user exists, and only with the setup code from the server's settings
  (`DISPAND_SETUP_CODE`, random: `docs/user/self-hosting/install.md`), so the first-run window can't be claimed from the network.
  Wrong codes are counted per client address (`X-Real-IP`, read as the sign-in throttle reads it)
  and in all: after 5 from one address, that address is refused, and after 20 in all, everyone is, for 15
  minutes from the first wrong code, the right one too, so changing address buys at most 20 guesses a window. The counts are each
  process's own, in memory, and a restart clears them, like the sign-in throttle's default store.
  **Accepted:** anyone who reaches the app can delay first-run setup by sending wrong codes; they
  can't guess a random code that way, and the owner can restart the app or close it to the network.
- **`npx dispand self-host` makes the server's secrets on the machine and never shows them.** The four
  secrets come from Node's `crypto.randomBytes`, written to `.env` created readable by the person only
  (mode 0600; on Windows, `icacls` narrows it to the account before any secret is written, or nothing is), whole or not at all, never over an existing
  one. No secret is printed, logged, put in a command's arguments or a URL: Compose reads them from the
  file. The setup code is handed over by naming the file and the variable, which the person opens
  themselves, so it stays out of the terminal and its scrollback. The app is published on the loopback
  only, and opened at that same address (`http://127.0.0.1:<port>`, never `localhost`, which may reach another listener on `::1`). The Compose commands it runs leave out the caller's `COMPOSE_*` variables and every variable `compose.yaml` and its override read, so `.env` alone decides the project, files, port and secrets. It refuses a Docker endpoint other than a local socket (`unix://`, `npipe://`), whose app would not be the one the browser opens, and stops when Docker can't list the project's volumes and containers. An existing install is never rewritten: a
  `.env` missing a secret, or a Compose project's containers or volumes without our `.env`, stops it
  rather than give data new secrets, and it never deletes a volume. The Compose project it writes is
  `deploy/compose.yaml` bundled into that release of the package, never fetched at run time.
- **With two-factor on, a password alone makes no session.** Each person may turn it on (Better Auth's `twoFactor`
  plugin): an authenticator app's codes, each good for its 30 seconds, and ten backup codes, each used once; nothing requires it. The password step then
  answers that a code is needed, deletes the session it made and sets only a signed cookie of 10 minutes that names
  the pending sign-in; a session comes with a right code. After 5 wrong codes that sign-in is void, and after 10 in a row on
  the account its codes are refused for 15 minutes. **No device is trusted**: a request that asks for it (`trustDevice`)
  is answered as if it hadn't. No other path makes a session from a password: an invitation's registration only makes
  a new account, which then signs in. A connected AI app's token renewals ask for no code; signing in on its consent
  page does.
  Turning it on, turning it off and making new backup codes ask for the password, and it is on only once a code is confirmed.
  Sessions already open on other devices stay as they are.
  The secret and the backup codes are stored encrypted ([cryptography.md](cryptography.md)); the backup codes are
  answered only when made. The page draws the QR code itself, so the secret goes to no other service, and keeps the
  secret and the codes only while their step is open; downloading the codes goes through a blob made on the click, so
  no address in the browser's history holds them. Turning it on or off writes a `profile.twoFactorEnabled` or
  `profile.twoFactorDisabled` Audit row in each workspace the person can open, saying only `by`: `self` or `owner`.
  The ways back in are a backup code, the organization's owner (`organization.disableTwoFactor`: never a manager, a Job or an
  agent's tool, never for themself, and refused (`FORBIDDEN`) for a person who belongs to another organization too: the account is
  shared, and one owner must not lower another organization's protection; `organization.directory` tells the owner, and
  nobody else, that such a person belongs elsewhere, without naming where) and the setup code's reset, below.
  **Accepted:** a member whose two-factor the owner turned off signs in with the password alone until they turn it on again.
- **Signing in, signing out and changing a password leave Audit rows, with no address and no device.** Each workspace the person
  can open gets `profile.signedIn` once a sign-in made its session (after the code, with two-factor sign-in on), `profile.signedOut` or
  `profile.passwordChanged`: ids only, never an IP address, a user agent or an e-mail address. A refused sign-in leaves none, and a
  row that can't be written stops nothing. Managers of those workspaces read them; they may filter the Audit by person and
  download it (`audit.download`, which leaves its own row when it gave any), and an agent may do neither. An agent that reads the Audit
  (`audit_list`) never gets these rows, nor those of a password reset or of two-factor sign-in turned on or off
  (`ACCOUNT_ACTIONS`), whatever it filters by, the person's id as `resourceId` included.
- **A provider identity signs in only as the person who linked it.** An install may name identity providers
  (`createAuth`'s `providers`; a self-hosted one names a single OpenID Connect provider, with `OIDC_*`), through Better Auth: PKCE, a
  `state` tied to the browser's cookie. These two are what protects the callback, on a code exchanged at the provider's own token
  endpoint, and the subject must match the link. The OpenID Connect provider's ID token has its signature, issuer, audience and nonce
  checked; when it sends none, who signed in is read from its userinfo endpoint. Google's and Microsoft's ID tokens are only decoded, not checked,
  and no nonce is sent to them. An ID token
  sent by the browser itself (`idToken` to `/sign-in/social`) is refused. A sign-in finds
  its person by an `account` row alone (the provider's id and the subject, with the issuer for an OpenID Connect provider, so another
  provider set in its place signs in nobody it didn't link, and with the tenant for Microsoft (`<tid> <oid>`), whose object ids
  are unique only within one: a Microsoft identity without either links nothing), never by address, and a provider's sign-in makes no
  account: an unknown identity, or one whose address is an account's that hasn't linked it, gets no session and no row.
  Linking by address (implicit linking) is off because whoever can set an address at the provider, an administrator there
  or someone given a reused mailbox, would open the account that has it. For the same reason no provider is trusted (`trustedProviders`).
  - **Linking asks the password.** `profile.linkProvider` (a signed-in person's, never a Job's) checks it, three tries per
    10 seconds, then starts Better Auth's link for that session. The link ends only if that session is still open and the
    provider says the address is verified and it is the account's. Microsoft Entra doesn't say so by default: its app must
    be set to emit `email` and `verified_primary_email` in the ID token (Better Auth reads that claim, `verified_secondary_email`
    and `email_verified`, not `xms_edov`), or every Microsoft link is refused. Better Auth's own `/link-social`, which asks for no
    password, isn't served. The browser comes back to `/profile?linked=<provider>` or `/profile?link=<provider>&error=<code>`, and Your profile says what came of it. The address holds our provider id, an error code (Better Auth's or the provider's) and sometimes an `error_description` (Better Auth's or the provider's own words, never shown). All of it is read once, then removed from the address. Your profile says a provider is linked only when the account has it, whatever the address says. A sign-in's error comes back to `/login?provider=<id>&error=<code>`, with an `error_description` in the same cases; that address isn't cleaned, its description is never shown, and an unknown code only gets the general text.
  - **An account is made with a provider only from an invitation, and with a password.** `workspace.invitationProvider` (public) starts
    it for a token and address that `workspace.registrationPreview` accepts: a pending invitation, vouched for by the organization's owner, to
    an address with no account. It is Better Auth's link to the invitation's address, so its callback makes a link's checks (the provider
    says the address is verified, and it is that one), stopped before anything is written (`invitation-provider.ts`): no account, no link and no session yet.
    The browser's step (below) must be for the address the callback checked: another invitation's is refused (`state_mismatch`) and stays unconfirmed.
    The mark that makes a callback an invitation's is in the server's own part of the `state`, which no request can set. What the provider confirmed (its subject and
    the name it gives), with the invitation's token and address, waits in an `HttpOnly` cookie, encrypted under a key derived from
    `BETTER_AUTH_SECRET`, for 30 minutes at most from leaving for the provider (the callback doesn't extend it): the token is in no address, and not in the database. The browser comes back to
    `/invitation?provider=<id>`, with `&error=<code>` when refused; `workspace.invitationReturn` (public) reads that browser's own cookie, and the page then
    puts the address back to the invitation's link. `workspace.registerInvitation` checks the invitation again and, with `provider`, that the
    cookie is for this token, address and provider; it makes the person (their address marked verified), their password and the link in one transaction, and accepts the invitation
    in the same one (after it, where identities are on another login). An identity already linked, or an address that has an account by then, makes nothing.
  - **Ownership goes to an account with a password only** (`organization.transferOwnership`): the provider alone never opens an organization.
  - **Every account keeps its password**: unlinking it is refused. A provider can be unlinked, by a session under a day old (Better Auth's `freshAge`); an older one is asked to sign in again. Each link and unlink writes a
    `profile.providerLinked` or `profile.providerUnlinked` Audit row in each workspace the person can open, saying only which provider.
  - **The provider changes nothing on a person who exists**: not their name, their address or whether it is marked verified. Its
    access and refresh tokens are stored encrypted ([cryptography.md](cryptography.md)), its ID token isn't stored, nothing
    reads them, and the Better Auth paths that would answer them aren't served. The callback's code is in its URL: its requests make no span (`telemetry-requests.mjs`).
  - **A provider that is down locks nobody out**: its discovery document is read at the first request that names it, for 10
    seconds at most, never at start. Without its settings it is gone, and its `account` rows do nothing.
  - **On a shared browser**, a page back from a provider with a session tells the other tabs, as a password sign-in does, so the
    previous person's screens go. The tab notes in its own storage that it left for a provider: no link can pretend it. A sign-in that doesn't start, or is given up, clears the note: opening the sign-in page does.
  - **Two-factor:** a provider sign-in never stands for Dispand's code. For a person with two-factor on, the session the provider's return made is ended at once and the browser goes back to the sign-in page, where only the password and a code sign in.
  - **Someone who leaves:** removing them at the provider only stops new sign-ins through it. Their sessions last up
    to 7 days, renewed while they use the app, and their password still signs in. Removing them in **People** ends their access; an archived person gets no session through a provider either.
- **The setup code also resets a password.** Whoever runs the server can already change any row of its
  database, so `auth.resetPassword` (public) gives the setup code's holder no new power: with it, an
  address and a new password, it replaces that account's password, ends its sessions, turns its two-factor off and unlinks its identity providers
  (whoever linked theirs would otherwise still sign in), in one transaction. It is the
  way back in for someone who forgot theirs or lost their authenticator, the owner included. The code is checked in constant time
  and its wrong codes count with setup's, in the same windows, so the two share one budget of guesses.
  The answer is the same whether or not the address has an account, and the password is hashed either
  way. The code travels in the request body only: never in a link, a log or an error. Each workspace
  the person can open gets a `profile.passwordReset` Audit row, with no details, and a `profile.providerUnlinked` one for each provider unlinked. A server that
  doesn't make its own accounts (`setup: false`) refuses it, and its sign-in page doesn't link to it.
  **Accepted:** the setup code stays valid after first-run setup, so anyone who reads the server's
  settings can take over any account; they could already, through the database. Rotate
  `DISPAND_SETUP_CODE` if it leaked. As with setup, anyone who reaches the app can delay resets for 15
  minutes by sending wrong codes.
- **No password reset by e-mail on a self-hosted install.** Better Auth's `/request-password-reset` is
  refused unless the edition gives `createAuth` a `resetEmail` (an edition that sends e-mail). Then the
  link goes only to an address marked verified, since it reaches whoever reads that mailbox (the answer
  is the same either way); a reset through it ends the person's sessions, and the edition is told of it
  to write its own Audit record. The link's token is in its path: its requests make no span
  (`telemetry-requests.mjs`).
- **The app is reachable only through the reverse proxy**, which terminates TLS and sets
  `X-Real-IP` to the peer it saw, overwriting what the client sent. That header alone is the
  sign-in rate-limit identity, so nothing but the proxy may reach the app's published port 3000
  (`docs/user/self-hosting/reverse-proxy.md`): anything else reaching it could choose its identity. A port published on the loopback is
  reachable from neighbor hosts on Docker Engine before 28, and after a firewalld reload before
  28.3.3 (`docs/user/self-hosting/install.md`).
  **Accepted:** a first try over plain HTTP, straight to that port, on a network its operator trusts
  (`docs/user/self-hosting/reverse-proxy.md`, plain HTTP): what people type crosses it unencrypted, and the throttle can be avoided.
- **File downloads enforce the attachment's current scope and never run in the app's origin.** Each one's bytes are stored under its owner id and attachment id, both ids made
  by the server: nothing from the upload or the tool's result (name, type, URI) reaches the key (on the default local store, the path
  `<DISPAND_FILES_DIR>/<ownerId>/<attachmentId>`). The store is read only after the attachment's row; the sweep
  removes the names the store lists that no row has (an interrupted write's `<id>.tmp` among them). They are reachable only through the app, at
  `GET /files/<id>`, which checks the signed-in user on each request and answers 404 for inaccessible ids.
  A Job's file requires current access to that Job. Other readers can download only attachments
  carried in the structured files of a committed user message in that Job's transcript.
  A queued message publishes its attachments when dispatch or steering writes that transcript
  entry, independent of subsequent runner execution. Held drafts belong to the uploader;
  raw tool-result bytes remain available only to the Job's authorized owner. A table's files, a Job file it adopted
  included, are any member's of the table's workspace. Downloads use no-store. A file
  is an image only if its first bytes are PNG, JPEG, GIF or WebP; only those are served inline,
  with that type. Everything else, SVG and HTML included whatever their name or declared type,
  is a download (`application/octet-stream`). Every file gets `X-Content-Type-Options: nosniff`
  and `Content-Security-Policy: default-src 'none'; sandbox`. A cell only holds files of its own
  table. Files are at most 10 MiB. A person's CSV or Excel import (`rows.import`, or `rows.importNew` into a new table: any member, refused to a Job) reads its
  file on the server and keeps nothing of it but the rows, and for a new table its header, as the names of its text
  fields: a file past 10 MiB is refused before it is read, and parsing stops past 5,000 rows (an Excel file is opened only in the bounded child process of [agents.md](agents.md)); every cell goes through the
  checks a typed value does. An agent imports a file it may read by its id instead (`rows_import_file`, under the same
  limits). Agents get a file's content only through a chat message's attachments ([runner.md](runner.md)) and
  `files_read`, which gives a Job only a file it may read, checked at every use ([agents.md](agents.md)). A Job with the `data` bundle sees a row's file names and
  ids, and can set a files cell to files already uploaded to that table (or empty it, after
  which the unused files are swept), like any other value of the row. Files in the result of a
  Job's HTTP tool call (images, embedded resources' blobs; at most 20 a result, each with the
  same bounds and sniffing as an upload) are stored as that Job's, and the agent gets their ids
  in place of the bytes. So are the files a Job's runner tools return: the runner's MCP proxy
  sends them to `POST /mcp/job/files` with the Job's token, which names that one running Job, so
  a stdio server can't put a file in another Job, and the key stays the server's own
  (`<ownerId>/<attachmentId>`). A result is kept or refused whole, with the reason in its text
  (what the agent sees, and the Job's transcript): a file over 10 MiB, more than 20 files, the
  Job's totals (200 MiB and 100 files over every file it keeps, whatever it came from, a file a table took
  included) or the organization's (its owner's setting, 10 GiB until set, over every attachment of its workspaces). A Job's
  results are checked one at a time under a lock of that Job, and the organization's total in the same transaction, under
  the organization's row, so two results can't both fit a total only one fits; the proxy checks the per-result limits before sending, and the endpoint takes one
  result's worth of body (about 268 MiB) and no more.
  A Job can write in a cell only its own such files that no table has
  yet, which then become that table's for good (`writeRow` takes the writer from the call, never
  from its input): never another Job's, nor one a person writes. The bytes are stored as the
  server sent them. A reader must have the download permission for the file's current scope.
- **Every input is validated** by its procedure's Zod schema, and refused before it and before
  the gates when any of its strings or keys holds a character PostgreSQL can't store (a NUL, a
  lone surrogate: `storable`, the runner protocol's rule), with `validation.unstorable` and that
  field's path, or when it nests deeper than 1,000 levels, which no procedure's input comes near
  (`validation.tooDeep`): `inputRefusal` (`rpc/context.ts`, run by `storableInput` in `base`, and
  by `callPlatformTool` before the reads a Job's tool call makes ahead of its procedure) walks it
  with its own stack of at most that many containers, so no input overflows it or makes it hold
  more, and none reaches a query; errors don't leak internals:
  anything but an `ORPCError` reaches the page as the generic message (oRPC sends no text, the
  log only `logError`'s summary), and so does an `ORPCError` with no message key (the page shows
  only keyed messages and text marked external), and a server message's values render as text, never markup. Text from outside stored in a failure column goes through `plainText`, so one shaped like JSON can never read as a stored message.
