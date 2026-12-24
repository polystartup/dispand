// The views' shell (`connector/view.ts`). `App` and `PostMessageTransport` come from the MCP Apps
// client inlined before it, `visibleText` from `visible-text.ts`, and `render(result, el)` from the view's own script. The shell renders
// only the tool's result, never the input the host forwards (no `ontoolinput`), and asks the host
// for nothing but to open a link: the app declares no capability and sends no message to the model.

let root = document.getElementById("view");
const app = new App({ name: document.title, version: "1.0.0" }, {});

/** An element holding `text` as text, never as markup, its hidden characters written out (`visibleText`). */
function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = visibleText(String(text));
  if (className) node.className = className;
  return node;
}

/** Asks the host to open `url`, which it shows the person first. */
el.openLink = (url) => app.openLink({ url });

function setTheme(context) {
  if (context && (context.theme === "light" || context.theme === "dark")) document.documentElement.dataset.theme = context.theme;
}

app.ontoolresult = (result) => {
  const main = el("main");
  main.id = "view";
  main.setAttribute("aria-live", "polite");
  const shown = render(result, el);
  main.append(...(shown ? [shown] : [el("p", "Nothing to show.", "muted")]));
  root.replaceWith(main);
  root = main;
};
app.onhostcontextchanged = setTheme;
// Host messages only from the window that holds the view: the transport drops any other window's.
await app.connect(new PostMessageTransport(window.parent, window.parent));
setTheme(app.getHostContext());
