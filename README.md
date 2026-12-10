# Odo Sight
TODO

`web-ext run`

# To produce XPI
In VS code run the `compress to XPI` task.

Or if running manually

`Usage: compress_to_xpi.ps1 <path to files to compress> <path where the final XPI should be placed>`

# Observation settling (`GET_SCREENSHOT`)

OdoBot observes each uncharted step with a `GET_SCREENSHOT` request. It sends one once OdoX has sent no event for a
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
