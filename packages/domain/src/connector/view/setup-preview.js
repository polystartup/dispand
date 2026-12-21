// The setup preview view. `App` and `PostMessageTransport` come from the MCP Apps client inlined
// before this script. Every string is set as text, and only the tool's result is rendered: the
// tool's input, written by the model, is never shown. The view asks the host for nothing but to
// open the connect page.

let view = document.getElementById("view");
const app = new App({ name: "Dispand setup preview", version: "1.0.0" }, {});

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function list(lines) {
  const ul = el("ul");
  for (const line of lines) ul.append(el("li", line));
  return ul;
}

function section(title, ...children) {
  const node = el("section");
  node.append(el("h2", title), ...children);
  return node;
}

function setTheme(context) {
  if (context && (context.theme === "light" || context.theme === "dark")) document.documentElement.dataset.theme = context.theme;
}

const strings = (value) => Array.isArray(value) && value.every((s) => typeof s === "string");

function render(v) {
  const main = el("main");
  main.id = "view";
  main.setAttribute("aria-live", "polite");
  main.append(el("h1", `${v.business}: draft`));
  if (v.tables.length)
    main.append(section("Tables", list(v.tables.map((t) => `${t.name}${t.canStartJobs ? " (its rows can start Jobs)" : ""}: ${t.fields.join(", ")}`))));
  if (v.agents.length)
    main.append(
      section("Agents", list(v.agents.map((a) => `${a.name}. ${a.runs}. Works on ${a.tables}.${a.tools.length ? ` Uses ${a.tools.join("; ")}.` : ""}`))),
    );
  if (v.triggers.length) main.append(section("Triggers", list(v.triggers)));
  const does = el("dl");
  for (const c of v.consequences) does.append(el("dt", c.title), el("dd", c.subjects.join(", ")));
  main.append(section("What this setup would do", v.consequences.length ? does : el("p", "Nothing the approval card warns about.", "muted")));
  main.append(section("What you'll need", list(v.needs)));
  main.append(el("p", "This is a preview. Nothing is set up until you approve it.", "muted"));

  const status = el("p", undefined, "muted");
  status.setAttribute("role", "status");
  const copy = el("button", "Copy for Stem", "primary");
  copy.type = "button";
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(v.prompt);
      status.textContent = "Copied. Paste it into Stem in your Dispand workspace.";
    } catch {
      status.textContent = "This app can't copy here: select the text below, copy it and paste it into Stem.";
      const area = el("textarea", v.prompt);
      area.readOnly = true;
      area.setAttribute("aria-label", "The prompt for Stem");
      status.after(area);
      area.select();
    }
  });
  const how = el("button", "How to deploy");
  how.type = "button";
  how.addEventListener("click", () => app.openLink({ url: v.connectUrl }));
  const actions = el("div", undefined, "actions");
  actions.append(copy, how);
  main.append(actions, status);
  view.replaceWith(main);
  view = main;
}

app.ontoolresult = (result) => {
  const v = result && result.structuredContent;
  // A result with problems carries no view: the host's model fixes them first, and nothing older stays shown.
  if (!v || typeof v.business !== "string" || typeof v.prompt !== "string" || typeof v.connectUrl !== "string" || !strings(v.triggers) || !strings(v.needs)) {
    const main = el("main");
    main.id = "view";
    main.append(el("p", "Nothing to preview: this answer holds no checked draft.", "muted"));
    view.replaceWith(main);
    view = main;
    return;
  }
  render(v);
};
app.onhostcontextchanged = setTheme;
await app.connect(new PostMessageTransport(window.parent, window.parent));
setTheme(app.getHostContext());
