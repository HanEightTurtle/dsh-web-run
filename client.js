// dsh-web-run client half: the bundle configuration page rendered on
// the Plugins page. The page reads the running entry config from the Host RPC
// endpoint and saves a validated candidate through the profile's configEditor.
window.__ModuleLoader__.load({
  id: 'dsh-web-run',
  factory: (require) => {
    const React = require('react')
    const { useEffect, useRef, useState } = React
    const h = React.createElement
    const RPC_PATH = '/web-run-rpc'
    const NS = 'webRun'

    const DICTS = {
      en: {
        title: 'Web run',
        intro: 'Token-efficient web_run tool: static HTTP documents support open/outline/find/read_range/close; live patchright browser pages add click/type/select/press/scroll/back/forward/reload. Configure the browser backend here.',
        groupBasic: 'Browser',
        groupAdvanced: 'Advanced options',
        field_browserSource: 'Browser source',
        hint_browserSource: 'auto follows the Auto browser target below; local forces a local launch and ignores endpoint sources; endpoint requires an endpoint. Switching source keeps the other fields so you can switch back without retyping.',
        field_autoTarget: 'Auto browser target',
        hint_autoTarget: 'In auto mode, endpoint connects to browserEndpoint or DSH_BROWSER_ENDPOINT and falls back to a local launch when no endpoint is set; local always launches a local browser.',
        field_isolated: 'Use isolated anonymous context',
        hint_isolated: 'Off by default: local launches use one persistent profile and endpoints reuse the browser’s existing default context (or one shared context), so cookies and logins are shared across documents, agents and sessions while the plugin runs. Turn on for a fresh isolated context per opened document.',
        field_chromeExecutablePath: 'Local browser path',
        hint_chromeExecutablePath: 'Path to an existing Chrome/Chromium executable. Leave empty to detect a system-installed browser. The plugin never downloads a browser.',
        field_userDataDir: 'Profile data directory',
        hint_userDataDir: 'Persistent profile directory for the default ordinary local page. Leave empty to use the per-user plugin data directory (for example ~/.local/share/dsh-web-run/chromium-profile on Linux). Supports ~ paths; ignored when isolated is on.',
        field_connectMode: 'Connection protocol',
        hint_connectMode: 'CDP uses connectOverCDP. Playwright uses chromium.connect for a Playwright browser server such as ws://127.0.0.1:3000/chromium/playwright. Auto infers Playwright for WebSocket URLs without /devtools/.',
        field_browserEndpoint: 'Browser endpoint',
        hint_browserEndpoint: 'CDP URL (http://127.0.0.1:9222 or ws://host/devtools/browser/...) or Playwright browser-server URL (ws://127.0.0.1:3000/chromium/playwright).',
        field_proxy: 'Proxy',
        hint_proxy: 'Explicit HTTP(S) proxy for HTTP fetches and isolated browser contexts (http:// or https://). SOCKS proxies are rejected. Empty follows the DSH proxy policy (HTTP_PROXY / NO_PROXY). For a local browser the plugin routes requests through its loopback bridge and only the bridge sends proxy credentials. Test checks reachability from the DSH Host process, not from the browser.',
        hint_proxyDisabled: 'Disabled while isolated mode is off: ordinary browser pages use the persistent profile or endpoint browser’s own proxy settings and ignore this value. HTTP static fetches still use it. Turn on “Use isolated anonymous context” to apply it to browser pages.',
        testProxy: 'Test',
        testingProxy: 'Testing…',
        testBrowser: 'Test browser',
        testingBrowser: 'Testing browser…',
        browserTestOk: 'Browser ready ({mode}).',
        browserTestFail: 'Browser test failed: {reason}',
        proxyEmpty: 'Enter a proxy URL to test.',
        proxyReachable: 'Proxy reachable from DSH ({host}:{port}, {latency} ms).',
        proxyUnreachable: 'Proxy unreachable from DSH: {reason}',
        field_userAgent: 'User-Agent',
        hint_userAgent: 'User-Agent for both tiers. Empty (default) keeps each tier’s own identity so the browser UA matches its client hints.',
        field_waitUntil: 'Navigation condition',
        hint_waitUntil: 'load waits for the load event; networkidle waits for 500 ms of network quiet; commit/domcontentloaded return earlier.',
        field_headless: 'Headless local launch',
        hint_headless: 'Run a locally launched browser headless. Ignored for a remote endpoint.',
        field_chromiumSandbox: 'Enable Chromium sandbox for local launch',
        hint_chromiumSandbox: 'Off by default for broad container compatibility. Enabling requires a host where Chromium sandboxing works; disabling it weakens browser isolation for untrusted pages.',
        field_ignoreHttpsErrors: 'Ignore HTTPS certificate errors in the browser',
        hint_ignoreHttpsErrors: 'Off by default; enabling weakens HTTPS verification for rendered pages.',
        field_chromeChannel: 'Local browser channel',
        hint_chromeChannel: 'For example chrome or chromium. Empty uses the detected local executable.',
        field_launchArgs: 'Local Chromium arguments (JSON string array)',
        hint_launchArgs: 'Extra Chromium launch arguments; the AutomationControlled default is always kept.',
        field_connectTimeoutMs: 'Connect timeout (ms)',
        field_browserTimeoutMs: 'Navigation timeout (ms)',
        field_requestTimeoutMs: 'Overall request timeout (ms)',
        field_allowPrivateAddresses: 'Allow private/local addresses',
        hint_allowPrivateAddresses: 'Off by default. When off, loopback, private, link-local and shared (CGNAT) destinations are rejected in both tiers.',
        field_maxBrowserConcurrency: 'Max concurrent browser renders',
        field_browserIdleTimeoutMs: 'Browser idle close (ms)',
        field_blockResourceTypes: 'Blocked resource types (JSON string array)',
        field_maxLiveSessions: 'Max live browser pages',
        field_maxDocuments: 'Max open documents per session',
        field_documentTtlMs: 'Document idle expiry (ms)',
        field_actionSettleMs: 'Action settle wait (ms)',
        field_renderSettleMs: 'Async render settle wait (ms)',
        hint_renderSettleMs: 'Wait for a shell-like live page to finish asynchronous rendering, for hydration DOM nodes to stabilize before an open/reload snapshot, or for request/navigation activity triggered by an action to go quiet, before snapshotting. An auto-mode shell fallback may extend the wait while request activity is pending, up to browserTimeoutMs. 0 disables these conditional waits.',
        field_maxOutlineItems: 'Max outline headings',
        field_maxControls: 'Max browser controls',
        field_maxLinks: 'Max HTTP links',
        field_maxFindMatches: 'Max find matches',
        field_findContextChars: 'Find snippet chars',
        field_maxRangeLines: 'Max read_range lines',
        field_maxRangeChars: 'Max read_range chars',
        field_openPreviewLines: 'Open preview lines',
        field_openPreviewChars: 'Open preview chars',
        field_maxResponseBytes: 'Max HTTP response bytes',
        field_maxBodyChars: 'Max decoded body/document chars',
        field_maxHtmlChars: 'Max HTML chars before conversion',
        field_minTextChars: 'Min visible text chars',
        hint_minTextChars: 'Below this length, an HTML shell with SPA markers escalates to the browser.',
        field_connectOptions: 'Connect options (JSON object)',
        hint_connectOptions: 'Extra options passed to connect/connectOverCDP, such as headers or slowMo.',
        field_launchOptions: 'Launch options (JSON object)',
        hint_launchOptions: 'Extra options passed to local launch (chromium.launch or launchPersistentContext). A launchOptions.args array is appended to the derived args, which keep the AutomationControlled default.',
        opt_browserSource_auto: 'auto — follow the auto target below',
        opt_browserSource_local: 'local — always launch a local browser',
        opt_browserSource_endpoint: 'endpoint — connect to a configured browser endpoint',
        opt_autoTarget_local: 'local — always launch a local browser',
        opt_autoTarget_endpoint: 'endpoint — connect to an endpoint, else launch locally',
        opt_connectMode_auto: 'auto — infer from endpoint',
        opt_connectMode_cdp: 'cdp — connectOverCDP',
        opt_connectMode_endpoint: 'playwright — chromium.connect',
        opt_waitUntil_load: 'load',
        opt_waitUntil_domcontentloaded: 'domcontentloaded',
        opt_waitUntil_networkidle: 'networkidle',
        opt_waitUntil_commit: 'commit',
        loading: 'Reading Web run settings…',
        retry: 'Retry',
        save: 'Save',
        saving: 'Saving…',
        reload: 'Reload',
        reloadHint: 'Discard unsaved edits and read the settings again from the Host.',
        unsaved: 'Unsaved changes',
        saved: 'Saved. The plugin restarted with the new configuration.',
        documentPath: 'Profile patch: {path}',
        envEndpoint: 'Environment endpoint: {endpoint}',
        entryMissing: 'The profile entry “web-run” is unavailable.',
        invalidNumber: '“{field}” must be an integer.',
        invalidJson: '“{field}” is not valid JSON.',
        invalidJsonArray: '“{field}” must be a JSON array of strings.',
        invalidJsonObject: '“{field}” must be a JSON object.',
      },
      zh: {
        title: '网页运行',
        intro: '节省 token 的 web_run 工具：HTTP 静态文档支持 open/outline/find/read_range/close；浏览器活页面另外支持 click/type/select/press/scroll/back/forward/reload。可在此配置浏览器后端。',
        groupBasic: '浏览器',
        groupAdvanced: '高级选项',
        field_browserSource: '浏览器来源',
        hint_browserSource: 'auto：按下面的“自动目标”选择；local：强制本地启动并忽略端点来源；endpoint：必须提供端点。切换来源时会保留另一边的已填内容，切回来无需重填。',
        field_autoTarget: '自动目标',
        hint_autoTarget: 'auto 模式下，endpoint：有 browserEndpoint 或 DSH_BROWSER_ENDPOINT 环境变量端点时连接端点，否则回退到本地启动；local：总是本地启动浏览器。',
        field_isolated: '使用隔离的匿名上下文',
        hint_isolated: '默认关闭：本地启动使用一个持久化普通配置，端点复用浏览器已有的默认上下文（或创建一个共享上下文），插件运行期间不同文档、agent 和会话共享 Cookie 与登录态。开启后每次打开文档都新建隔离上下文。',
        field_chromeExecutablePath: '本地浏览器路径',
        hint_chromeExecutablePath: '已安装的 Chrome/Chromium 可执行文件路径。留空探测系统已安装的浏览器。插件不会自动下载浏览器。',
        field_userDataDir: '配置数据目录',
        hint_userDataDir: '默认可持久化本地页面的配置目录。留空使用按用户插件数据目录（例如 Linux 的 ~/.local/share/dsh-web-run/chromium-profile）。支持 ~ 路径；开启隔离后忽略。',
        field_connectMode: '连接协议',
        hint_connectMode: 'CDP 使用 connectOverCDP；Playwright 使用 chromium.connect 连接浏览器服务（例如 ws://127.0.0.1:3000/chromium/playwright）；auto 对不含 /devtools/ 的 WebSocket 地址自动使用 Playwright。',
        field_browserEndpoint: '浏览器端点',
        hint_browserEndpoint: 'CDP 地址（http://127.0.0.1:9222 或 ws://host/devtools/browser/...）或 Playwright 浏览器服务地址（ws://127.0.0.1:3000/chromium/playwright）。',
        field_proxy: '代理',
        hint_proxy: 'HTTP 抓取和隔离浏览器上下文使用的显式 HTTP(S) 代理（http:// 或 https://），不支持 SOCKS。留空则遵循 DSH 代理策略（HTTP_PROXY / NO_PROXY）。本地浏览器通过插件回环桥转发请求，只有桥在连接上游代理时发送代理认证凭据。测试按钮从 DSH Host 进程侧检测连通性，而不是从浏览器侧。',
        hint_proxyDisabled: '关闭隔离模式时此项禁用：普通浏览器页面沿用持久化配置或端点浏览器自身的代理设置，会忽略这里的值；HTTP 静态抓取仍使用该代理。开启“使用隔离的匿名上下文”后浏览器页面才会生效。',
        testProxy: '测试',
        testingProxy: '测试中…',
        testBrowser: '测试浏览器',
        testingBrowser: '测试浏览器中…',
        browserTestOk: '浏览器就绪（{mode}）。',
        browserTestFail: '浏览器测试失败：{reason}',
        proxyEmpty: '请先填写代理地址再测试。',
        proxyReachable: '代理连通（从 DSH 侧访问 {host}:{port}，{latency} ms）。',
        proxyUnreachable: '代理不通（从 DSH 侧访问失败）：{reason}',
        field_userAgent: 'User-Agent',
        hint_userAgent: '两个层级使用的 User-Agent；默认留空，保持各层自身标识，使浏览器 UA 与客户端提示一致。',
        field_waitUntil: '导航完成条件',
        hint_waitUntil: 'load 等待 load 事件；networkidle 等待网络空闲 500ms；commit/domcontentloaded 更早返回。',
        field_headless: '本地启动使用无头模式',
        hint_headless: '本地启动浏览器时使用无头模式；远程端点忽略此项。',
        field_chromiumSandbox: '本地启动启用 Chromium 沙箱',
        hint_chromiumSandbox: '默认关闭以兼容容器环境；开启需要宿主支持 Chromium 沙箱。关闭沙箱会削弱访问不受信任页面的浏览器隔离。',
        field_ignoreHttpsErrors: '浏览器忽略 HTTPS 证书错误',
        hint_ignoreHttpsErrors: '默认关闭；开启会削弱渲染页面的 HTTPS 校验。',
        field_chromeChannel: '本地浏览器通道',
        hint_chromeChannel: '例如 chrome 或 chromium。留空使用探测到的本地可执行文件。',
        field_launchArgs: '本地 Chromium 参数（JSON 字符串数组）',
        hint_launchArgs: '额外的 Chromium 启动参数；始终保留 AutomationControlled 默认参数。',
        field_connectTimeoutMs: '连接超时（毫秒）',
        field_browserTimeoutMs: '导航超时（毫秒）',
        field_requestTimeoutMs: '整体请求超时（毫秒）',
        field_allowPrivateAddresses: '允许访问本机/内网地址',
        hint_allowPrivateAddresses: '默认关闭；关闭时两个层级都会拒绝回环、内网、链路本地和共享（CGNAT）地址。',
        field_maxBrowserConcurrency: '浏览器并发渲染上限',
        field_browserIdleTimeoutMs: '浏览器空闲回收（毫秒）',
        field_blockResourceTypes: '屏蔽的资源类型（JSON 字符串数组）',
        field_maxLiveSessions: '浏览器活页面上限',
        field_maxDocuments: '每会话文档上限',
        field_documentTtlMs: '文档空闲过期时间（毫秒）',
        field_actionSettleMs: '交互后等待时间（毫秒）',
        field_renderSettleMs: '异步渲染等待时间（毫秒）',
        hint_renderSettleMs: '浏览器页面仍像未完成的 JavaScript 壳时等待异步渲染、打开/刷新首次快照前等待 hydration DOM 节点稳定，或动作触发请求/导航后等待网络与页面活动安静的时间；auto 模式 shell 回退在请求活动仍挂起时可将等待延长到 browserTimeoutMs；设为 0 关闭这些条件等待。',
        field_maxOutlineItems: '大纲标题上限',
        field_maxControls: '浏览器控件上限',
        field_maxLinks: 'HTTP 链接上限',
        field_maxFindMatches: 'find 匹配行上限',
        field_findContextChars: 'find 片段字符数',
        field_maxRangeLines: 'read_range 行数上限',
        field_maxRangeChars: 'read_range 字符上限',
        field_openPreviewLines: 'open 预览行数',
        field_openPreviewChars: 'open 预览字符数',
        field_maxResponseBytes: 'HTTP 响应最大字节数',
        field_maxBodyChars: '正文/文档最大字符数',
        field_maxHtmlChars: '转换前 HTML 最大字符数',
        field_minTextChars: '可见正文最小字符数',
        hint_minTextChars: '低于该长度且带 SPA 标记的 HTML 壳会升级到浏览器。',
        field_connectOptions: '连接选项（JSON 对象）',
        hint_connectOptions: '传给 connect/connectOverCDP 的额外选项，例如 headers 或 slowMo。',
        field_launchOptions: '启动选项（JSON 对象）',
        hint_launchOptions: '传给本地启动（chromium.launch 或 launchPersistentContext）的额外选项；launchOptions.args 会追加到派生参数之后，并保留 AutomationControlled 默认参数。',
        opt_browserSource_auto: 'auto — 按下面的自动目标选择',
        opt_browserSource_local: 'local — 总是本地启动浏览器',
        opt_browserSource_endpoint: 'endpoint — 连接配置的浏览器端点',
        opt_autoTarget_local: 'local — 总是本地启动浏览器',
        opt_autoTarget_endpoint: 'endpoint — 有端点连端点，否则本地启动',
        opt_connectMode_auto: 'auto — 按端点自动判断',
        opt_connectMode_cdp: 'cdp — connectOverCDP',
        opt_connectMode_endpoint: 'playwright — chromium.connect',
        opt_waitUntil_load: 'load',
        opt_waitUntil_domcontentloaded: 'domcontentloaded',
        opt_waitUntil_networkidle: 'networkidle',
        opt_waitUntil_commit: 'commit',
        loading: '正在读取网页运行配置…',
        retry: '重试',
        save: '保存',
        saving: '保存中…',
        reload: '重新读取',
        reloadHint: '丢弃未保存的修改，重新从 Host 读取配置。',
        unsaved: '有未保存的修改',
        saved: '已保存，插件已按新配置重启。',
        documentPath: 'Profile 补丁：{path}',
        envEndpoint: '环境变量端点：{endpoint}',
        entryMissing: 'Profile 条目“web-run”不可用。',
        invalidNumber: '“{field}”必须是整数。',
        invalidJson: '“{field}”不是有效 JSON。',
        invalidJsonArray: '“{field}”必须是字符串 JSON 数组。',
        invalidJsonObject: '“{field}”必须是 JSON 对象。',
      },
    }

    const BASIC_FIELDS = [
      { key: 'browserSource', type: 'select', options: ['auto', 'local', 'endpoint'] },
      { key: 'autoTarget', type: 'select', options: ['local', 'endpoint'], when: draft => draft.browserSource === 'auto' },
      { key: 'isolated', type: 'boolean' },
      { key: 'chromeExecutablePath', type: 'text', when: draft => effectiveBrowserSource(draft) === 'local' },
      { key: 'userDataDir', type: 'text', when: draft => effectiveBrowserSource(draft) === 'local' && draft.isolated !== true },
      { key: 'connectMode', type: 'select', options: ['auto', 'cdp', 'endpoint'], when: draft => effectiveBrowserSource(draft) === 'endpoint' },
      { key: 'browserEndpoint', type: 'text', when: draft => effectiveBrowserSource(draft) === 'endpoint' },
      {
        key: 'proxy',
        type: 'text',
        disabled: draft => draft.isolated !== true,
        disabledHint: 'hint_proxyDisabled',
      },
    ]

    const ADVANCED_FIELDS = [
      { key: 'userAgent', type: 'text' },
      { key: 'headless', type: 'boolean' },
      { key: 'chromiumSandbox', type: 'boolean' },
      { key: 'waitUntil', type: 'select', options: ['load', 'domcontentloaded', 'networkidle', 'commit'] },
      { key: 'ignoreHttpsErrors', type: 'boolean' },
      { key: 'chromeChannel', type: 'text' },
      { key: 'launchArgs', type: 'json', jsonType: 'array' },
      { key: 'connectTimeoutMs', type: 'number' },
      { key: 'browserTimeoutMs', type: 'number' },
      { key: 'requestTimeoutMs', type: 'number' },
      { key: 'maxResponseBytes', type: 'number' },
      { key: 'maxBodyChars', type: 'number' },
      { key: 'maxHtmlChars', type: 'number' },
      { key: 'minTextChars', type: 'number' },
      { key: 'allowPrivateAddresses', type: 'boolean' },
      { key: 'maxBrowserConcurrency', type: 'number' },
      { key: 'browserIdleTimeoutMs', type: 'number' },
      { key: 'blockResourceTypes', type: 'json', jsonType: 'array' },
      { key: 'maxLiveSessions', type: 'number' },
      { key: 'maxDocuments', type: 'number' },
      { key: 'documentTtlMs', type: 'number' },
      { key: 'actionSettleMs', type: 'number' },
      { key: 'renderSettleMs', type: 'number' },
      { key: 'maxOutlineItems', type: 'number' },
      { key: 'maxControls', type: 'number' },
      { key: 'maxLinks', type: 'number' },
      { key: 'maxFindMatches', type: 'number' },
      { key: 'findContextChars', type: 'number' },
      { key: 'maxRangeLines', type: 'number' },
      { key: 'maxRangeChars', type: 'number' },
      { key: 'openPreviewLines', type: 'number' },
      { key: 'openPreviewChars', type: 'number' },
      { key: 'connectOptions', type: 'json', jsonType: 'object' },
      { key: 'launchOptions', type: 'json', jsonType: 'object' },
    ]

    const ALL_FIELDS = [...BASIC_FIELDS, ...ADVANCED_FIELDS]

    function effectiveBrowserSource(draft) {
      if (draft.browserSource === 'auto') return draft.autoTarget === 'local' ? 'local' : 'endpoint'
      return draft.browserSource === 'local' ? 'local' : 'endpoint'
    }

    const styles = {
      page: {
        padding: '16px',
        display: 'grid',
        gap: '14px',
        maxWidth: '920px',
        color: 'var(--dsw-alias-label-primary)',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '10px',
        padding: '12px 14px',
        background: 'var(--dsw-alias-bg-layer-1)',
        display: 'grid',
        gap: '10px',
      },
      title: { margin: 0, fontSize: '15px', fontWeight: 600 },
      hint: { margin: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', lineHeight: 1.5 },
      field: { display: 'grid', gap: '4px' },
      label: { fontSize: '13px', fontWeight: 600 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        font: 'inherit',
        fontSize: '13px',
      },
      inputRow: { display: 'flex', alignItems: 'center', gap: '6px' },
      inlineInput: {
        flex: '1 1 auto',
        minWidth: 0,
        width: 'auto',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        font: 'inherit',
        fontSize: '13px',
      },
      textarea: {
        width: '100%',
        boxSizing: 'border-box',
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '6px 8px',
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
        fontSize: '12px',
        resize: 'vertical',
      },
      checkboxRow: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px' },
      button: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '6px',
        padding: '5px 10px',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '12px',
      },
      primary: {
        border: '1px solid var(--dsw-alias-brand-primary)',
        borderRadius: '6px',
        padding: '6px 14px',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-label-primary-foreground)',
        cursor: 'pointer',
        font: 'inherit',
        fontSize: '12px',
      },
      footer: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      notice: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary)' },
      dirty: { fontSize: '12px', color: 'var(--dsw-alias-state-warning-primary, #b26a00)' },
      error: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' },
      badge: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      advanced: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px', padding: '10px 12px' },
      summary: { cursor: 'pointer', fontSize: '13px', fontWeight: 600 },
      advancedBody: { display: 'grid', gap: '10px', marginTop: '10px' },
    }

    const disabledLook = style => ({ ...style, opacity: 0.5, cursor: 'not-allowed' })
    const buttonStyle = disabled => disabled === true ? disabledLook(styles.button) : styles.button
    const primaryStyle = disabled => disabled === true ? disabledLook(styles.primary) : styles.primary

    function rpc(ctx, method, payload) {
      const call = ctx?.connection?.rpc?.call
      if (typeof call !== 'function') return Promise.reject(new Error('connection is unavailable'))
      return Promise.resolve(call(RPC_PATH, method, payload ?? {})).then(result => {
        if (result !== null && typeof result === 'object' && result.ok === true) return result.value
        throw new Error(result?.error?.message ?? 'RPC failed')
      })
    }

    function clone(value) {
      return JSON.parse(JSON.stringify(value))
    }

    function draftFromConfig(config, defaults) {
      const draft = {}
      for (const field of ALL_FIELDS) {
        if (field.pseudo === true) continue
        const value = config?.[field.key]
        const fallback = defaults?.[field.key]
        if (field.type === 'boolean') draft[field.key] = value === true
        else if (field.type === 'json') {
          const chosen = value === undefined ? fallback : value
          draft[field.key] = JSON.stringify(chosen ?? (field.jsonType === 'array' ? [] : {}), null, 2)
        } else if (field.type === 'number') draft[field.key] = value === undefined ? '' : String(value)
        else draft[field.key] = value === undefined ? '' : String(value)
      }
      const source = config?.browserSource
      draft.browserSource = source === 'local' || source === 'endpoint' ? source : 'auto'
      draft.autoTarget = config?.autoTarget === 'local' ? 'local' : 'endpoint'
      return draft
    }

    function buildConfig(draft, tr) {
      const config = {}
      for (const field of ALL_FIELDS) {
        if (field.pseudo === true) continue
        const raw = draft[field.key]
        const label = tr('field_' + field.key)
        if (field.type === 'boolean') {
          config[field.key] = raw === true
        } else if (field.type === 'number') {
          const text = String(raw ?? '').trim()
          if (!/^-?\d+$/.test(text)) throw new Error(tr('invalidNumber', { field: label }))
          config[field.key] = Number(text)
        } else if (field.type === 'json') {
          const text = String(raw ?? '').trim()
          let value
          try {
            value = text === '' ? (field.jsonType === 'array' ? [] : {}) : JSON.parse(text)
          } catch {
            throw new Error(tr('invalidJson', { field: label }))
          }
          if (field.jsonType === 'array') {
            if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
              throw new Error(tr('invalidJsonArray', { field: label }))
            }
          } else if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new Error(tr('invalidJsonObject', { field: label }))
          }
          config[field.key] = value
        } else {
          config[field.key] = String(raw ?? '').trim()
        }
      }
      return config
    }

    function FieldControl({ field, value, disabled, tr, onChange, action, feedback }) {
      const label = tr('field_' + field.key)
      const hintKey = disabled && typeof field.disabledHint === 'string'
        ? field.disabledHint
        : 'hint_' + field.key
      const hint = tr(hintKey)
      const hintNode = hint === hintKey ? null : h('p', { style: styles.hint }, hint)
      if (field.type === 'boolean') {
        return h('div', { style: styles.field },
          h('label', { style: styles.checkboxRow },
            h('input', {
              type: 'checkbox',
              checked: value === true,
              disabled,
              onChange: event => onChange(event.target.checked),
            }),
            h('span', { style: styles.label }, label),
          ),
          hintNode,
        )
      }
      if (field.type === 'select') {
        const optionKey = 'opt_' + (field.pseudo === true ? field.key : field.key)
        const selectStyle = action === undefined ? styles.input : styles.inlineInput
        const selectNode = h('select', {
          style: disabled ? disabledLook(selectStyle) : selectStyle,
          value: value ?? '',
          disabled,
          onChange: event => onChange(event.target.value),
        }, field.options.map(option => h('option', { key: option, value: option }, tr(optionKey + '_' + option))))
        return h('div', { style: styles.field },
          h('label', { style: styles.label }, label),
          action === undefined ? selectNode : h('div', { style: styles.inputRow }, selectNode, action),
          feedback ?? null,
          hintNode,
        )
      }
      if (field.type === 'json') {
        return h('div', { style: styles.field },
          h('label', { style: styles.label }, label),
          h('textarea', {
            style: disabled ? disabledLook(styles.textarea) : styles.textarea,
            rows: 4,
            value: value ?? '',
            disabled,
            spellCheck: false,
            onChange: event => onChange(event.target.value),
          }),
          hintNode,
        )
      }
      const inputStyle = action === undefined ? styles.input : styles.inlineInput
      const inputNode = h('input', {
        style: disabled ? disabledLook(inputStyle) : inputStyle,
        type: 'text',
        inputMode: field.type === 'number' ? 'numeric' : undefined,
        value: value ?? '',
        disabled,
        spellCheck: false,
        onChange: event => onChange(event.target.value),
      })
      return h('div', { style: styles.field },
        h('label', { style: styles.label }, label),
        action === undefined ? inputNode : h('div', { style: styles.inputRow }, inputNode, action),
        feedback ?? null,
        hintNode,
      )
    }

    function renderField(field, draft, disabled, t, update, proxyTest = {}, browserTest = {}) {
      if (field.when !== undefined && !field.when(draft)) return null
      const fieldDisabled = disabled || (typeof field.disabled === 'function' && field.disabled(draft) === true)
      const isProxy = field.key === 'proxy'
      // The browser test sits on whichever target row is visible (also in auto mode).
      const browserTestField = field.key === 'chromeExecutablePath' || field.key === 'browserEndpoint'
      let action
      if (isProxy) {
        action = h('button', {
          type: 'button',
          style: buttonStyle(fieldDisabled || proxyTest.testing === true),
          disabled: fieldDisabled || proxyTest.testing === true,
          onClick: () => proxyTest.onTest?.(),
        }, proxyTest.testing === true ? t('testingProxy') : t('testProxy'))
      } else if (browserTestField) {
        action = h('button', {
          type: 'button',
          style: buttonStyle(fieldDisabled || browserTest.testing === true),
          disabled: fieldDisabled || browserTest.testing === true,
          onClick: () => browserTest.onTest?.(),
        }, browserTest.testing === true ? t('testingBrowser') : t('testBrowser'))
      }
      const activeTest = isProxy ? proxyTest : (browserTestField ? browserTest : {})
      const feedback = (isProxy || browserTestField) && activeTest.result
        ? h('p', { style: activeTest.result.ok ? styles.notice : styles.error }, activeTest.result.message)
        : undefined
      return h(FieldControl, {
        key: field.key,
        field,
        value: draft[field.key],
        disabled: fieldDisabled,
        tr: t,
        action,
        feedback,
        onChange: value => update(field.key, value),
      })
    }

    function SettingsPage({ api, t }) {
      const [data, setData] = useState(null)
      const [draft, setDraft] = useState(null)
      const [baseline, setBaseline] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [proxyTesting, setProxyTesting] = useState(false)
      const [proxyResult, setProxyResult] = useState(null)
      const [browserTesting, setBrowserTesting] = useState(false)
      const [browserResult, setBrowserResult] = useState(null)
      const proxySeq = useRef(0)
      const browserSeq = useRef(0)
      const draftRef = useRef(null)

      useEffect(() => {
        draftRef.current = draft
      }, [draft])

      const load = async () => {
        proxySeq.current += 1
        browserSeq.current += 1
        setProxyTesting(false)
        setBrowserTesting(false)
        setBusy(true)
        setError('')
        setNotice('')
        setProxyResult(null)
        setBrowserResult(null)
        try {
          const value = await api('load')
          setData(value)
          const next = draftFromConfig(value.config, value.defaults)
          draftRef.current = next
          setDraft(next)
          setBaseline(clone(next))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy(false)
        }
      }

      useEffect(() => {
        void load()
      }, [])

      const update = (key, value) => {
        let next = draft === null ? null : { ...draft, [key]: value }
        if (next !== null && key === 'browserSource' && value === 'auto'
          && (draft.browserSource === 'local' || draft.browserSource === 'endpoint')) {
          next = { ...next, autoTarget: draft.browserSource }
        }
        draftRef.current = next
        setDraft(next)
        setNotice('')
        setBrowserResult(null)
        if (key === 'proxy') setProxyResult(null)
      }

      const testProxy = async () => {
        if (draft === null) return
        const proxy = String(draft.proxy ?? '').trim()
        if (proxy === '') {
          setProxyResult({ ok: false, message: t('proxyEmpty') })
          return
        }
        const seq = ++proxySeq.current
        const startedProxy = String(draftRef.current?.proxy ?? '').trim()
        setProxyTesting(true)
        setProxyResult(null)
        try {
          const value = await api('testProxy', { proxy })
          if (seq !== proxySeq.current) return
          if (String(draftRef.current?.proxy ?? '').trim() !== startedProxy) return
          if (value?.reachable === true) {
            setProxyResult({
              ok: true,
              message: t('proxyReachable', {
                host: String(value.host ?? ''),
                port: String(value.port ?? ''),
                latency: String(value.latencyMs ?? 0),
              }),
            })
          } else {
            setProxyResult({
              ok: false,
              message: t('proxyUnreachable', { reason: String(value?.message ?? 'unreachable') }),
            })
          }
        } catch (cause) {
          if (seq !== proxySeq.current) return
          if (String(draftRef.current?.proxy ?? '').trim() !== startedProxy) return
          setProxyResult({
            ok: false,
            message: t('proxyUnreachable', { reason: cause instanceof Error ? cause.message : String(cause) }),
          })
        } finally {
          if (seq === proxySeq.current) setProxyTesting(false)
        }
      }

      const testBrowser = async () => {
        if (draft === null) return
        const seq = ++browserSeq.current
        const startedDraft = JSON.stringify(draftRef.current ?? draft)
        setBrowserTesting(true)
        setBrowserResult(null)
        try {
          const config = buildConfig(draft, t)
          const value = await api('testBrowser', { config })
          if (seq !== browserSeq.current) return
          if (JSON.stringify(draftRef.current ?? {}) !== startedDraft) return
          if (value?.ok === true) {
            setBrowserResult({ ok: true, message: t('browserTestOk', { mode: String(value.mode ?? '') }) })
          } else {
            setBrowserResult({ ok: false, message: t('browserTestFail', { reason: String(value?.message ?? 'failed') }) })
          }
        } catch (cause) {
          if (seq !== browserSeq.current) return
          if (JSON.stringify(draftRef.current ?? {}) !== startedDraft) return
          setBrowserResult({ ok: false, message: t('browserTestFail', { reason: cause instanceof Error ? cause.message : String(cause) }) })
        } finally {
          if (seq === browserSeq.current) setBrowserTesting(false)
        }
      }

      const save = async () => {
        if (draft === null) return
        setBusy(true)
        setError('')
        setNotice('')
        try {
          const config = buildConfig(draft, t)
          const baselineConfig = buildConfig(baseline ?? draft, t)
          const changes = ALL_FIELDS
            .filter(field => field.pseudo !== true && JSON.stringify(config[field.key]) !== JSON.stringify(baselineConfig[field.key]))
            .map(field => field.key)
          const value = await api('save', { config, changes })
          const next = draftFromConfig(value.config ?? config, data?.defaults)
          setData(current => current === null ? current : { ...current, config: value.config ?? config, documentPath: value.documentPath ?? current.documentPath })
          draftRef.current = next
          setDraft(next)
          setBaseline(clone(next))
          setNotice(t('saved'))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause))
        } finally {
          setBusy(false)
        }
      }

      if (data === null || draft === null) {
        return h('div', { style: styles.page },
          h('p', { style: error === '' ? styles.hint : styles.error }, error === '' ? t('loading') : error),
          h('button', { type: 'button', style: styles.button, disabled: busy, onClick: () => void load() }, t('retry')),
        )
      }

      const dirty = JSON.stringify(draft) !== JSON.stringify(baseline)
      const disabled = busy

      return h('div', { style: styles.page },
        h('p', { style: styles.hint }, t('intro')),
        data.entryFound === false ? h('p', { style: styles.error }, t('entryMissing')) : null,
        h('div', { style: styles.card },
          h('h3', { style: styles.title }, t('groupBasic')),
          h('div', { style: { display: 'grid', gap: '10px' } },
            BASIC_FIELDS.map(field => renderField(field, draft, disabled, t, update, {
              testing: proxyTesting,
              result: proxyResult,
              onTest: () => void testProxy(),
            }, {
              testing: browserTesting,
              result: browserResult,
              onTest: () => void testBrowser(),
            })),
          ),
        ),
        h('details', { style: styles.advanced },
          h('summary', { style: styles.summary }, t('groupAdvanced')),
          h('div', { style: styles.advancedBody },
            ADVANCED_FIELDS.map(field => renderField(field, draft, disabled, t, update)),
          ),
        ),
        h('div', { style: styles.footer },
          h('button', {
            type: 'button',
            style: primaryStyle(disabled || !dirty),
            disabled: disabled || !dirty,
            onClick: () => void save(),
          }, busy ? t('saving') : t('save')),
          h('button', {
            type: 'button',
            style: buttonStyle(disabled),
            disabled,
            title: t('reloadHint'),
            onClick: () => void load(),
          }, t('reload')),
          dirty ? h('span', { style: styles.dirty }, t('unsaved')) : null,
          notice ? h('span', { style: styles.notice }, notice) : null,
          error ? h('span', { style: styles.error }, error) : null,
        ),
        data.envEndpoint ? h('p', { style: styles.badge }, t('envEndpoint', { endpoint: data.envEndpoint })) : null,
        data.documentPath ? h('p', { style: styles.badge }, t('documentPath', { path: data.documentPath })) : null,
      )
    }

    const exports = {
      name: 'web-run-settings',
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        const register = () => ctx.locale.register(NS, DICTS)
        if (typeof ctx.effect === 'function') ctx.effect(register, 'web-run: dictionaries')
        else register()
        const t = typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(NS) : key => key
        const api = (method, payload) => rpc(ctx, method, payload)
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-web-run',
          locale: NS,
        }, props => h(SettingsPage, { ...props, api, t })))
      },
    }
    return exports
  },
})
