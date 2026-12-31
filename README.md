# Odo Sight
TODO

`web-ext run`

# To produce XPI
In VS code run the `compress to XPI` task.

Or if running manually

`Usage: compress_to_xpi.ps1 <path to files to compress> <path where the final XPI should be placed>`

# Observation settling (`GET_SCREENSHOT`)

OdoBot observes each uncharted step with a `GET_SCREENSHOT` request. It sends one once OdoX has sent no event (other than `NAVIGATION`) for a
while (OdoBot's quiet period, 1.5 s). That alone misses slow loads: OdoX sends a request's `NETWORK_EVENT` only when the
request completes, so while a slow navigation or XHR is in flight the page looks quiet. So before capturing, OdoX waits
for the observed tab to **settle** (`scripts/pageActivity.js`, called from `scripts/guidanceConnector.js`).

**Busy.** The observed tab (the active tab) is busy while either holds:

- a top-frame navigation is pending: `webNavigation.onBeforeNavigate` (frameId 0) has fired, and neither `onCompleted` nor
  `onErrorOccurred` (frameId 0) yet. `onCompleted` fires on the page's `load` event, so the new page's images,
  stylesheets and scripts are covered too;
- a **relevant request** is in flight.

**Relevant request.** A request keeps the tab busy only if all of these hold:

1. **It belongs to the observed tab.** Requests of other tabs, and the browser's own (`tabId -1`: telemetry, updates,
   service workers), never count.
2. **It is a web request:** an `http://` or `https://` URL (not `data:`, `blob:`, `moz-extension:`, ...).
3. **It goes to the application:** it passes `matchesTargetHost` from `background.js`, the same check charted
   `NETWORK_EVENT`s use. Its URL contains a configured target host, or, with the target host `*`, any host but OdoBot's
   own (guidance host, LogUI host, endpoint, OdoSight support host).
4. **Its type could change what the page shows:** any method, any `webRequest` type except `websocket` (stays open),
   `media` (streams), `beacon` and `ping` (fire-and-forget analytics), `csp_report` (fire-and-forget) and `speculative`
   (a pre-connection). So `main_frame`, `sub_frame`, `xmlhttprequest` (including `fetch()`), `script`, `stylesheet`,
   `image`, `imageset`, `font`, `object`, `xslt`, `web_manifest` and `other` all count.
5. **It is in flight:** `onBeforeRequest` has fired, and neither `onCompleted` nor `onErrorOccurred` yet. A redirect keeps
   its `requestId`, so it is the same request until its final completion.
6. **It is not stale:** it started less than 60 s ago, so a lost completion event cannot hold up every later observation.

**This is not the charted network filter.** Which requests become charted `NETWORK_EVENT`s is decided in `background.js`.
`pageActivity.js` neither uses nor changes it: its listeners do not block and filter no responses, it keeps its own map,
and it sends nothing to OdoBot.

| | Charted `NETWORK_EVENT` (`background.js`) | Relevant request (`pageActivity.js`, waiting only) |
|---|---|---|
| Tab | any tab | the observed tab only |
| Host | `matchesTargetHost` | `matchesTargetHost` (the same check) |
| Type and method | `main_frame` or `xmlhttprequest`, or any non-GET | any, except the six types above |
| Recorded | on completion, with headers and body | start and end only, nothing sent to OdoBot |

**Timing.** Once the tab has been idle for `settleMs` (default 500 ms), OdoX captures it. After `settleMaxMs` (default
30 s) it captures it anyway. OdoBot sends both with `GET_SCREENSHOT` (`UnchartedStepObserver.settleMs` / `settleMaxMs`),
and waits 60 s for the reply before asking again (never less than `settleMaxMs` + 2 s).

**Reply.** `SCREENSHOT` carries `settle: {waitedMs, cappedOut, pending}`:

- `waitedMs`: how long OdoX waited;
- `cappedOut`: whether it stopped at `settleMaxMs` with the tab still busy;
- `pending`: up to 10 `{url, type, ageMs}` still in flight then, where `type` is a `webRequest` type or `navigation`.

`settle` is `null` if `PageActivity` is missing or failed; the tab is then captured at once. OdoBot keeps it in the
uncharted observation's `details.settle` in the trajectory database.

Tests: `test/pageActivity.test.js` has a case for each rule, plus a check that loading `pageActivity.js` leaves the
`NETWORK_EVENT`s `background.js` packages unchanged.

# Page changes

OdoBot works out page changes from the address that comes with each event of a page: `scripts/main.js` adds `pageUrl`, the
whole `location.href`, to the event's details.

`scripts/navigationLog.js` also reports each change of the address bar as the browser tells it (`webNavigation`,
`tabs.onActivated`), as `NAVIGATION` custom events with the browser's time. OdoBot only records them and checks its own page
changes against them. Fields and limits: `docs/components/agent-runtime/event-capture.md` in odo-bot, "What the browser reports".
Tests: `test/navigationLog.test.js`, and `test/pageChannel.test.js` for `pageUrl`.

# Messages between the page and the content script

`scripts/main.js`, the content script, and OdoX's scripts in the page (`guidance.js`, `handlerMagic.js`, `logui.bundle.js`)
talk by `CustomEvent`s on `window`. The message, `{origin, type, ...}`, is the event's `detail`:

- `odox:to-page`: from the content script;
- `odox:from-page`: to the content script.

Don't use `window.postMessage`. Firefox probably holds its messages back while a page loads, sometimes for seconds, which
made LogUI start too late. Don't mix the two either: messages have to stay in order, e.g. a click before its step's `EXECUTE_DONE`.
`main.js` copies messages with `cloneInto`, since page and content script can't read each other's objects.

Two more events stay within the page. LogUI sends `logUISessionKnown` when it has got the session's details, and
`odox:logui-ready`, with `{pageLoad}`, once it runs and knows its session. `pageLoad` tells whether the page was loaded while
OdoX was recording.

`guidance.js` answers a `queryDom` with the items of a list. It scrolls the list to its end first, and then looks it up
again, since the page may have replaced it meanwhile (`test/queryDom.test.js`).

# The page load report (synthetic `DOM_EFFECT`)

`libs/dom-effects.js` can't report changes of the page while LogUI doesn't run yet, but it counts them. On
`odox:logui-ready` it sends one `DOM_EFFECT` with `synthetic: true`, unless a change has been reported already or the page
was open before recording started. It has the page's snapshot, and in `missed` how much was missed, which can be nothing.
The scripts load independently, so `dom-effects.js` also asks `LogUI.ready()` once when it runs, in case it came too late
for the event. The diagnostics have `synthetic`, how many reports were sent, and `missed`, which goes on counting whenever
LogUI doesn't run, e.g. after recording stopped. What OdoBot does with
it is in odo-bot, `docs/components/agent-runtime/event-capture.md`.

`libs/logui.bundle.js` is built in the repository log-ui-effects (`npm run build:nouglify:odo-sight`). Don't edit it here.

Tests: `test/pageChannel.test.js` for the messages, `test/domEffects.test.js` for the report.
