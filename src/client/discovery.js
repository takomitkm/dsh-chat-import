    // 发现 + 导入主面板（DiscoveryPanel）及其零件，自上而下：
    //   纯函数（筛选 / 分组 / 窗口算术 / 导入结果收尾）→ hooks（流式扫描、列表窗口）→
    //   子组件（页控件、会话行、工作区分组、工具栏、分页条）→ DiscoveryPanel 本体。
    // 纯函数不碰 React 状态，测试从 bundle 里切出来直接跑（test/panel-discovery.test.mjs）。

    // 列表窗口化的尺寸常量：行高 28px + 行距 1px，分组头 28px + 组间距 6px（见 styles.js）。
    // 固定高度 → 可见区间是纯算术，不需要测量每一行。
    const LIST_ROW_H = 29;
    const LIST_HEAD_H = 34;
    // 视口上下各多渲染「一屏」（原来的 ±10 行在快滚时会露白，观感像「停下来才渲染」）
    const LIST_OVERSCAN_MIN = 10;

    // 后台导入 job 的轮询节奏：正常 running 400ms 一次；连续 3 次拿不到明确状态才提示
    // 「导入仍在后台」——单次桥闪断不等于导入失败（见 doImport 的注释）。
    const IMPORT_POLL_MS = 400;
    const IMPORT_POLL_MAX_FAILS = 3;
    // 连续 disconnected/protocol 的指数退避：400ms × 2^(n-1)，封顶 15s；收到有效 running
    // 立即回到 400ms（见 pollImportJob 的 fails 复位）。
    const IMPORT_POLL_BACKOFF_MAX_MS = 15_000;
    // 未完成后台 job 的持久化键（面板中途关掉/切走后，回来时据此接上仍在跑的导入
    //（localStorage 不可用就退化为「不重连」，不影响导入本身）。
    const IMPORT_JOB_KEY = "chat-import.activeImportJob";
    // 「HTTP 明确拒绝、未创建 job」的状态码白名单：这些回答出自路由在建 job 之前的校验点
    //（400 参数校验 / 403 桥层拒绝 / 409 requestId 协议冲突 / 503 服务卸载中），收到它们
    // 就能断定服务端没有该请求的任务——可以清恢复记录、释放互斥锁。其余失败（网络异常、
    // 5xx、200 丢体）一律按「是否已受理未知」处理。
    const IMPORT_START_REFUSAL_STATUSES = [400, 403, 409, 503];

    // 进度请求的分类：把「HTTP 请求成功」与「JSON 响应有效」分开判——只有明确的服务端
    // 终态才能清恢复信息；桥闪断/5xx 只是 disconnected（暂时失联），429 是可重试限流，
    // HTTP 200 + ok:false / 缺字段 / 畸形 JSON 是 protocol（协议外回答）——都不是终态，
    // 也绝不能静默归类为 running。
    function classifyImportPoll(response, ok) {
      if (!ok) return "disconnected";
      const status = typeof response.status === "number" ? response.status : 200;
      if (status === 429) return "throttled";
      if (status >= 500) return "disconnected";
      if (status !== 200) return "protocol";
      const d = response && typeof response.data === "object" && response.data ? response.data : null;
      if (!d || d.ok !== true) return "protocol"; // 非 JSON/空体；HTTP 200 + ok:false 不是正常 running
      if (d.jobMissing === true || d.expired === true) return "expired";
      if (d.done === true) {
        if (d.cancelled === true) return "cancelled";
        if (d.error) return "failed";
        if (!d.output || !Array.isArray(d.output.results)) return "protocol"; // done:true 却无结果可收尾
        return "completed";
      }
      if (d.done === false) {
        if (typeof d.processed !== "number" || typeof d.total !== "number") return "protocol";
        return "running";
      }
      return "protocol"; // done 缺失/非布尔：判不了，绝不当 running
    }

    // 断连退避步长：第 n 次连续失败睡 min(15s, 400ms·2^(n-1))。running 后 fails 归零。
    function importBackoffMs(fails) {
      return Math.min(IMPORT_POLL_BACKOFF_MAX_MS, IMPORT_POLL_MS * Math.pow(2, Math.max(1, fails) - 1));
    }

    // 连续失败后的最终处理。disconnected 保留 localStorage（任务可能还在服务端跑），
    // expired 才是「服务端明确说 jobId 不存在」——清掉失效记录并明确告知用户。
    function settleImportPoll({ kind, message, reconnect, onSettled, setResult, t }) {
      if (kind === "disconnected") {
        if (!reconnect) setResult(t("error.import.pending", { msg: message }));
        return "disconnected";
      }
      if (kind === "expired") {
        // 面板重连时也不能静默：用户必须知道这笔导入状态无法恢复，别误以为没提交过。
        setResult(t("error.import.expired"));
      } else if (kind === "cancelled") {
        if (!reconnect) setResult(t("error.import.cancelled"));
      } else if (kind === "failed") {
        setResult(t("error.import", { msg: message }));
      }
      // completed / failed / expired / cancelled 都是明确终态：清除恢复信息、释放互斥。
      if (onSettled) onSettled();
      return kind;
    }

    // 重试 Toast 的互斥守卫：旧 Toast 闭包捕获的是「当时的 importing=true」，不是当前
    // 真实状态；同步 ref 才是唯一的活动任务锁（保留 fromToast 解决旧闭包，但不允许它
    // 绕过锁）。锁在任务明确结束/失效/进入可恢复失联态时释放；disconnected 时轮询器
    // 转入自动重试，ref 仍持有该活动任务，后续完成仍走同一收尾。
    function allowImportStart({ items, busyRef, activeJobRef }) {
      if (!items || items.length === 0) return false;
      return !busyRef.current && !(activeJobRef && activeJobRef.current);
    }

    // sleep 阶段收到 abort 立即退场（卸载/切面板不用等下一个 400ms tick）。
    function sleepAbortable(ms, signal) {
      return new Promise((resolve) => {
        if (signal && signal.aborted) return resolve(false);
        const id = setTimeout(() => { detach(); resolve(true); }, ms);
        const onAbort = () => { clearTimeout(id); detach(); resolve(false); };
        const detach = () => { if (signal) signal.removeEventListener("abort", onAbort); };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    // ── 可恢复记录（幂等启动协议的持久化端）────────────────────────────────
    // 记录 = 一次导入意图的可恢复状态（v2）。requestId 是「同一个客户端请求的重试」的身份
    //（与 fingerprint 的「不同请求之间执行语义去重」正交）：POST 之前先落 starting，拿到
    // jobId 才转 running。若服务端已受理而响应丢在路上（桥断/宿主重启/面板销毁），starting
    // 记录原样留着——面板重挂时用**同一个 requestId** 重试，服务端幂等返回原 job（含
    // retention 内已完成的），导入 runner 绝不二次执行。这是「已接受但丢响应」的唯一恢复通道，
    // 所以记录必须在 POST 之前落盘，且新任务绝不允许覆盖状态未知的 starting 记录。
    const IMPORT_JOB_STATE_VERSION = 2;

    // 每次「新的导入意图」生成一个 requestId；同一次意图的重试复用记录里的原值。
    function newImportRequestId() {
      return "req-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
    }

    // 重建启动 POST 所需的全部执行语义（target/force/replace/archiveSources/workspace）：
    // 重试必须与首次逐字同语义，否则服务端按 fingerprint 判成不同请求（409）。
    // workspace 只留 id/name（path 不进 localStorage，服务端按 id 解析）。
    function normalizedJobOpts(opts) {
      const o = opts && typeof opts === "object" ? opts : {};
      return {
        force: o.force === true,
        replace: o.replace === true,
        archiveSources: o.archiveSources === true,
        target: typeof o.target === "string" ? o.target : "",
        workspace: o.workspace && typeof o.workspace === "object" && o.workspace.id
          ? { id: String(o.workspace.id), name: o.workspace.name || "" }
          : null,
      };
    }
    function writeImportJob(rec) {
      try {
        window.localStorage.setItem(IMPORT_JOB_KEY, JSON.stringify({
          v: IMPORT_JOB_STATE_VERSION,
          state: rec.state,
          requestId: rec.requestId || "",
          jobId: rec.jobId || "",
          items: Array.isArray(rec.items) ? rec.items : [],
          opts: normalizedJobOpts(rec.opts),
        }));
      } catch { /* 存不进就只在本会话内存里生效（退化为「不重连」，不影响导入本身） */ }
    }
    function saveImportStarting(rec) {
      writeImportJob({ state: "starting", requestId: rec.requestId, jobId: "", items: rec.items, opts: rec.opts });
    }
    function saveImportRunning(rec) {
      writeImportJob({ state: "running", requestId: rec.requestId, jobId: rec.jobId, items: rec.items, opts: rec.opts });
    }
    // 读回未完成记录 → { state, requestId, jobId, items, opts } | null。
    // 兼容：旧版本（无 v）只存 jobId/纯字符串——没有 requestId 就无从幂等重试，只能按 jobId
    // 续轮询（state=running），这是 v1 用户升级后的既有行为，不丢重连。
    function loadImportJob() {
      try {
        const raw = window.localStorage.getItem(IMPORT_JOB_KEY);
        if (!raw) return null;
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
        const legacyJob = (jobId) => ({ state: "running", requestId: "", jobId, items: [], opts: {} });
        // 旧版本只存纯 jobId 字符串（JSON.parse 抛错或解出字符串）：仍然兼容；其余坏数据丢弃
        if (typeof parsed === "string" && /^import-[A-Za-z0-9-]+$/.test(parsed)) return legacyJob(parsed);
        if (parsed === null && /^import-[A-Za-z0-9-]+$/.test(raw)) return legacyJob(raw);
        if (!parsed || typeof parsed !== "object") return null;
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        const opts = parsed.opts && typeof parsed.opts === "object" ? parsed.opts : {};
        const requestId = typeof parsed.requestId === "string" ? parsed.requestId : "";
        if (parsed.state === "starting") {
          // starting 却没带 requestId：这条记录无法参与幂等重试，按坏数据丢弃
          //（宁可丢恢复，也不能凭空造一个 requestId 去重放导入）。
          if (!requestId) return null;
          return { state: "starting", requestId, jobId: "", items, opts };
        }
        if (typeof parsed.jobId !== "string" || !parsed.jobId) return null;
        return { state: "running", requestId, jobId: parsed.jobId, items, opts };
      } catch {
        return null;
      }
    }
    function clearImportJob() {
      try { window.localStorage.removeItem(IMPORT_JOB_KEY); } catch { /* 清不掉无害：下次重连查到 done 也会清 */ }
    }

    // 启动请求（POST /api-import/import）body：由记录逐字重建 + requestId + async。
    function importStartBody(rec) {
      const o = normalizedJobOpts(rec.opts);
      return {
        items: Array.isArray(rec.items) ? rec.items : [],
        replace: o.replace,
        force: o.force,
        archiveSources: o.archiveSources,
        target: o.target,
        ...(o.workspace ? { workspaceId: o.workspace.id } : {}),
        requestId: rec.requestId,
        async: true,
      };
    }

    // 明确拒绝判据：状态码出自路由「建 job 之前」的校验点（见 IMPORT_START_REFUSAL_STATUSES），
    // 收到即可断定服务端没有该请求的任务。fetch 抛错/无状态码/5xx/200 异常体都不是明确拒绝。
    function isImportStartRefusal(r) {
      return !!r && IMPORT_START_REFUSAL_STATUSES.indexOf(r.status) !== -1;
    }

    // ── 纯函数 ──────────────────────────────────────────────────────────────

    /** 时间筛选：会话最后活跃（缺省创建）时间落在 now 往前 TIME_FILTER_MS[timeFilter] 之内；
     *  '' / 未知档位 = 不筛选（原样返回同一个数组）。 */
    function filterByTime(list, timeFilter, now) {
      const span = TIME_FILTER_MS[timeFilter];
      if (!span) return list;
      const floor = now - span;
      return list.filter((s) => ((s.lastActiveAt || s.createdAt) || 0) >= floor);
    }

    // 组内最新会话的最后编辑时间（组排序键：最近活跃的工作区置顶）
    const groupLatest = (list) => list.reduce((m, s) => Math.max(m, s.lastActiveAt ?? s.createdAt ?? 0), 0);

    /** 按工作区文件夹（project）分组 → [{ name, list }]：组按组内最新会话的最后编辑时间降序
     *  （最近活跃的工作区置顶，时间并列按工作区名升序稳定），组内按最后编辑时间降序；未分组
     *  钉最后。 */
    function groupSessions(sessions) {
      const out = [];
      if (!sessions || sessions.length === 0) return out;
      const byProject = new Map();
      for (const s of sessions) {
        const key = workspaceKey(s);
        if (!byProject.has(key)) byProject.set(key, []);
        byProject.get(key).push(s);
      }
      const names = [...byProject.keys()].sort((a, b) => {
        if (a === NO_WORKSPACE_KEY) return 1;
        if (b === NO_WORKSPACE_KEY) return -1;
        return (groupLatest(byProject.get(b)) - groupLatest(byProject.get(a))) || a.localeCompare(b);
      });
      for (const name of names) out.push({ name, list: [...byProject.get(name)].sort(byTimeDesc) });
      return out;
    }

    /** 每组在列表中的纵向偏移 → [{ group, rowsTop }]（固定行高 → 纯算术；折叠组只算组头）。 */
    function layoutGroups(groups, collapsed) {
      let cursor = 0;
      return groups.map((group) => {
        const rowsTop = cursor + LIST_HEAD_H;
        cursor += LIST_HEAD_H + (collapsed.has(group.name) ? 0 : group.list.length * LIST_ROW_H);
        return { group, rowsTop };
      });
    }

    /** 一组（count 行、行区顶端在 rowsTop）在视口 win = { top, h } 下的窗口切片：只把可见区间
     *  （上下各多一屏、至少 LIST_OVERSCAN_MIN 行）交给 React，其余用等高占位块撑住——滚动条
     *  长度与分组头 sticky 行为都不变。返回 { first, last, padTop, padBottom }，渲染
     *  list.slice(first, last)。 */
    function windowRange(count, rowsTop, win) {
      const total = count * LIST_ROW_H;
      const pad = Math.max(LIST_OVERSCAN_MIN, Math.ceil(win.h / LIST_ROW_H));
      const first = Math.max(0, Math.floor((win.top - rowsTop) / LIST_ROW_H) - pad);
      const last = Math.min(count, Math.ceil((win.top + win.h - rowsTop) / LIST_ROW_H) + pad);
      if (last > first) {
        const padTop = first * LIST_ROW_H;
        return { first, last, padTop, padBottom: total - padTop - (last - first) * LIST_ROW_H };
      }
      const padTop = Math.min(total, Math.max(0, first * LIST_ROW_H));
      return { first, last: first, padTop, padBottom: total - padTop };
    }

    /** 会话行的悬停提示：标题 + 「来源 · 上下文 · 分支 · 导入状态 · 绝对时间」。行内只留
     *  「工具标 + 标题 + 时间」，其余收进提示（行内信息越少越好扫）。 */
    function sessionTip(s, t) {
      const ctxTok = fmtTokenCount(s.contextTokens);
      const meta = [
        sourceLabel(s.format),
        ctxTok ? t("count.contextTokens", { n: ctxTok }) : null,
        s.gitBranch ? s.gitBranch + (s.gitDirty ? " ✗" : "") : null,
        statusLabel(s.importStatus, t),
        fmtTime(s.lastActiveAt || s.createdAt),
      ].filter(Boolean).join(" · ");
      return (s.title || t("noTitle")) + (meta ? "\n" + meta : "");
    }

    /** 行的点亮态 { key, group }（悬停或行内按钮聚焦；组头随所在分组一起变亮）。进入（key
     *  非空）即点亮该行与所在分组；离开（key 为空，only = 离开的那一行）只在点亮的仍是这一行
     *  时连同分组一起熄灭——焦点 / 悬停交错时（先进新行、后离旧行）不会把新行熄掉。 */
    const NO_HOT = { key: null, group: null };
    function nextHot(prev, key, only, group) {
      if (key !== null) {
        const g = group || null;
        return prev.key === key && prev.group === g ? prev : { key, group: g };
      }
      return prev.key === only ? NO_HOT : prev;
    }

    /** 导入结果摘要（结果条文案）：DSH 目标报导入计数，转投目标报转投摘要。归档旧会话（迁移
     *  收尾）的结果如实附在后面：宿主没有归档 API 时点名，不假装成功；导入未成功的条目不会被
     *  归档，条数经 archiveSkipped 单独说明——归档不可逆，不能让用户以为「已归档」等于「已迁移」。 */
    function importSummary(data, archiveSources, t) {
      const summary = data.target && !String(data.target).startsWith("dsh")
        ? fmtTransferResult(data.results, data.target, t)
        : fmtImportResult(data.results, t);
      if (!archiveSources) return summary;
      return summary + [
        data.archiveUnsupported
          ? t("archive.unsupported")
          : typeof data.archived === "number" ? t("archive.done", { n: data.archived }) : "",
        typeof data.archiveSkipped === "number" && data.archiveSkipped > 0
          ? t("archive.skipped", { n: data.archiveSkipped }) : "",
      ].filter(Boolean).map((line) => "\n" + line).join("");
    }

    /** 本次请求里被幂等跳过（already-imported）的条目——Toast 的「重新导入为新会话」用 force
     *  再导的就是这一批。 */
    function alreadyImportedItems(results, items) {
      const paths = new Set((results || [])
        .filter((r) => r && r.status === "already-imported")
        .map((r) => r.sourcePath));
      return items.filter((it) => paths.has(it.sourcePath));
    }

    /** 本次请求里被忽略墓碑挡下（ignored）的条目——Toast 的「仍然导入」用 force 越权重导的
     *  这一批（永久解除走 /unignore）。批量结果只带计数、定位不到逐条时按整批重试：宁可多导
     *  用户显式点过一次的那批，也不给一个点了没反应的按钮。 */
    function ignoredItems(results, items) {
      const list = results || [];
      if (list.some((r) => r && typeof r.ignored === "number" && r.ignored > 0)) return items;
      const paths = new Set(list.filter((r) => r && r.status === "ignored").map((r) => r.sourcePath));
      return items.filter((it) => paths.has(it.sourcePath));
    }

    /** 单条导入（非 force / 非归档 / 非多会话源）成功后，本地把该行标成已导入即可、不重扫：
     *  返回要打标的 sourcePath；其余情况返回 ""（走 epoch 重扫，但不清空旧列表）。重扫只为
     *  刷新状态，而只有这条路径的状态变化是可确定的（multi 源的 partial 语义、force 另铸 id
     *  都不在这里）。 */
    function localImportedPath(results, force, archiveSources) {
      const only = (results || []).length === 1 ? results[0] : null;
      const donePath = only && typeof only.sourcePath === "string" ? only.sourcePath : "";
      return only && only.status === "imported" && only.mode === "single" && !force && !archiveSources ? donePath : "";
    }

    /** 扫描失败被跳过的目标（服务端 warnings：[{ format, target, error }]）→ 列表上方一行不打断
     *  操作的提示：正文按来源去重点名（最多三个），title 悬浮看逐条明细。没有失败返回 null。
     *  labelOf：format 短名 → 来源展示名。 */
    function scanWarningNotice(warnings, t, labelOf) {
      if (!Array.isArray(warnings) || warnings.length === 0) return null;
      const names = [];
      for (const w of warnings) {
        const name = labelOf(w && w.format);
        if (names.indexOf(name) === -1) names.push(name);
      }
      const sources = names.slice(0, 3).join(t("result.separator")) + (names.length > 3 ? " …" : "");
      return {
        text: t("scan.warnings", { n: warnings.length, sources }),
        title: warnings.map((w) => w.format + " @ " + w.target + ": " + w.error).join("\n"),
      };
    }

    // ── hooks ───────────────────────────────────────────────────────────────

    /** 流式加载：后台扫描 + after 游标轮询——会话按发现顺序逐条 append 到缓冲，首屏不被全量
     *  扫描阻塞；每次请求只取 cursor 之后的增量（服务端 seq 去重）。同来源 + 同搜索词的再次
     *  扫描（导入后 epoch 自增触发的刷新）不清空旧列表：旧数据留在屏幕上，新扫描的首批到达时
     *  整批替换——避免「清空 → 重填」那一下闪烁。换来源 / 换搜索词才是真的换了数据集，照旧清空。
     *  onStart：每轮扫描开始时调用；onDshVersion(v)：响应带回宿主会话格式版本时调用。
     *  warnings：本轮扫描失败被跳过的目标（扫描完成的那次响应带回；新一轮开始时清空）。
     *  返回 { items, setItems, stream, error, warnings }。 */
    function useSessionScan({ source, query, epoch, t, onStart, onDshVersion }) {
      const [items, setItems] = useState([]); // 流式累计缓冲（scan 逐条按发现顺序插入）
      const [stream, setStream] = useState({ done: false, cursor: 0, total: 0, started: false });
      const [error, setError] = useState(null);
      const [warnings, setWarnings] = useState([]);
      const scanKeyRef = useRef(null);
      useEffect(() => {
        let cancelled = false;
        const scanKey = source + "\u0000" + query;
        const isRefresh = scanKeyRef.current === scanKey;
        scanKeyRef.current = scanKey;
        (async () => {
          if (!isRefresh) setItems([]);
          let firstBatch = isRefresh;
          setStream({ done: false, cursor: 0, total: 0, started: false });
          setError(null);
          setWarnings([]);
          onStart();
          let after = 0;
          let done = false;
          let failed = null;
          let seen = { done: false, total: 0, started: false }; // 已渲染的流状态（防空轮询重渲染）
          while (!cancelled && !done && !failed) {
            let r;
            try {
              r = await postJson("/api-import/sessions", { source, query, epoch, after }, parsePanelResponse);
            } catch (err) {
              failed = t("error.request", { msg: errorText(err) });
              break;
            }
            if (cancelled) return;
            if (!r.ok) {
              failed = r.error || t("error.load");
              break;
            }
            const data = r.data;
            after = typeof data.cursor === "number" ? data.cursor : after;
            done = data.done === true;
            if (typeof data.dshVersion === "number") onDshVersion(data.dshVersion);
            const batch = Array.isArray(data.sessions) ? data.sessions : [];
            if (batch.length > 0) {
              // 流式期间纯追加（发现顺序，行不跳动、页面稳定）；扫描完成时一次性
              // 重排回时间倒序（单次排序事件，之后恒定）——不做每块全量重排
              // 刷新场景：首批整批替换（旧列表在新数据到达前一直可见）；其余照旧追加
              setItems((prev) => mergeItems(firstBatch ? [] : prev, batch, done));
              firstBatch = false;
            }
            // 只在状态变化时更新流元信息（首帧 / done 翻转 / total 更新）——
            // 扫描中每 250ms 的空轮询不触发重渲染，面板保持稳定
            const nextStream = { done, cursor: after, total: typeof data.total === "number" ? data.total : 0, started: true };
            if (!seen.started || seen.done !== done || seen.total !== nextStream.total) {
              seen = nextStream;
              setStream(nextStream);
            }
            if (done && Array.isArray(data.warnings) && data.warnings.length > 0) setWarnings(data.warnings);
            if (done && typeof data.error === "string" && data.error) {
              failed = data.error;
              break;
            }
            if (!done) {
              // 每块处理完显式让出一个宏任务：浏览器在块间绘制 / 响应输入——
              // 若不让出，连续大块的主线程同步处理会让滚轮与其余 UI 长时间无响应
              await sleep(0);
              // 扫描已完成但条目未排干（total 为数值）→ 排干节奏；扫描中常规频率。
              // 节奏不能比块处理耗时更密（否则主线程被持续占用，块间无响应窗口）。
              await sleep(typeof data.total === "number" ? 120 : 250);
            }
          }
          if (!cancelled && failed) setError(failed);
        })();
        return () => { cancelled = true; };
      }, [source, query, epoch]);
      return { items, setItems, stream, error, warnings };
    }

    /** 列表窗口：跟踪滚动容器的 scrollTop / clientHeight（rAF 合并滚动事件，ResizeObserver
     *  跟容器高度），值不变时不更新状态。只挂载可见区间那几十行（大档位下元素创建 / DOM /
     *  布局都不再随档位线性增长），区间由 windowRange 算。返回 [setListEl（列表容器的 ref
     *  回调）, win, listEl]。 */
    function useListWindow() {
      const [listEl, setListEl] = useState(null);
      const [win, setWin] = useState({ top: 0, h: 600 });
      useEffect(() => {
        if (!listEl) return undefined;
        let frame = 0;
        const sync = () => {
          frame = 0;
          const next = { top: listEl.scrollTop, h: listEl.clientHeight };
          setWin((prev) => (prev.top === next.top && prev.h === next.h ? prev : next));
        };
        const onScroll = () => { if (frame === 0) frame = requestAnimationFrame(sync); };
        sync();
        listEl.addEventListener("scroll", onScroll, { passive: true });
        let ro = null;
        if (typeof ResizeObserver === "function") { ro = new ResizeObserver(sync); ro.observe(listEl); }
        return () => {
          listEl.removeEventListener("scroll", onScroll);
          if (frame) cancelAnimationFrame(frame);
          if (ro) ro.disconnect();
        };
      }, [listEl]);
      return [setListEl, win, listEl];
    }

    // ── 子组件 ──────────────────────────────────────────────────────────────

    /** 页控件：显示「第 x / y 页」，点开在底栏之上弹出页码网格（像选集），点数字直接跳页。
     *  页多时网格自身滚动，并停在当前页附近。 */
    function PageJump({ page, totalPages, onPick }) {
      const t = useTranslate();
      const style = STYLES;
      const [open, setOpen] = useState(false);
      const rootRef = useRef(null);
      const gridRef = useRef(null);
      useEffect(() => {
        if (!open) return undefined;
        const onDown = (e) => { if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false); };
        const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
        document.addEventListener("mousedown", onDown);
        document.addEventListener("keydown", onKey);
        return () => {
          document.removeEventListener("mousedown", onDown);
          document.removeEventListener("keydown", onKey);
        };
      }, [open]);
      // 打开时把当前页滚进可视区（网格每行 6 格、每行 34px）
      useEffect(() => {
        if (open && gridRef.current) {
          gridRef.current.scrollTop = Math.max(0, Math.floor(page / 6) * 34 - 68);
        }
      }, [open, page]);
      const cells = [];
      for (let i = 0; i < totalPages; i += 1) {
        cells.push(h("button", {
          key: i, type: "button", style: { ...style.pageCell, ...(i === page ? style.pageCellActive : null) },
          onClick: () => { onPick(i); setOpen(false); },
          onMouseEnter: (e) => { if (i !== page) e.currentTarget.style.background = COLORS.hover; },
          onMouseLeave: (e) => { if (i !== page) e.currentTarget.style.background = "transparent"; },
        }, String(i + 1)));
      }
      return h("span", {
        ref: rootRef, style: { position: "relative", display: "inline-flex", flex: "none" },
      },
        h("button", {
          type: "button", style: style.pageChip, "aria-haspopup": "true", "aria-expanded": open,
          title: t("page.jump.title"),
          onClick: () => setOpen((v) => !v),
        }, t("page.jump", { page: page + 1, pages: totalPages }),
          h(Icon, { name: "chevronDown", size: 12, strokeWidth: 1.5 })),
        open && h("div", { ref: gridRef, style: style.pageGrid, role: "menu" }, cells));
    }

    /** 会话行（memo）：悬停 / 勾选一次只影响自己这一行——父级重渲染时其余行直接复用上次的
     *  元素树，不再重建（大档位下这是主要开销）。比较字段全是标量，回调由父级 useCallback
     *  固定引用。 */
    const SessionRow = React.memo(function SessionRow(props) {
      const { s, badgeOverlay, label, time, tip, checked, hot, importing, onToggle, onImport, groupName, terms, hit } = props;
      const style = STYLES;
      const colors = COLORS;
      const lit = hot || checked;
      const key = itemKey(s);
      // 勾选入口 = **整行**（点行内任意处，含来源标 / 时间 / 空白），不再要求瞄准 22px 的
      // 方图或某一段文字。因此行的外层容器即勾选控件（role=checkbox + 键盘切换）；行内
      // 的导入按钮是唯一例外——它必须 stopPropagation，否则点按钮会连带切换勾选。
      // 徽标仍作选中态的视觉指示（遮罩 + 勾），不再承担点击。
      const rowStyle = {
        ...style.item,
        background: hot ? colors.hover : "transparent",
        cursor: importing ? "default" : "pointer",
      };
      return h("div", {
        style: rowStyle,
        title: tip,
        role: "checkbox",
        "aria-checked": checked,
        "aria-label": (s.title || props.noTitle) + " · " + props.multiSelectTitle,
        "aria-disabled": importing || undefined,
        tabIndex: importing ? -1 : 0,
        onClick: importing ? undefined : () => onToggle(key),
        onKeyDown: importing ? undefined : (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(key); }
        },
        onFocus: () => props.onHot(key, null, groupName),
        onBlur: () => props.onHot(null, key, groupName),
        onMouseEnter: () => props.onHot(key, null, groupName),
        onMouseLeave: () => props.onHot(null, key, groupName),
        // double-click opens the preview; drag carries the row (or the selection) to a sidebar workspace
        onDoubleClick: importing ? undefined : (e) => { e.preventDefault(); props.onPreview(s); },
        draggable: !importing,
        onDragStart: importing ? undefined : (e) => props.onDragStart(e, s),
        onDragEnd: () => props.onDragEnd(),
      },
        h(SourceBadge, {
          format: s.format, checked, disabled: importing, size: 22,
          title: label,
          palette: { border: colors.border, accent: colors.accent, text: colors.text, overlay: badgeOverlay },
        }),
        h("div", { style: style.itemMain },
          h("div", {
            style: { ...style.itemTitle, ...(lit ? style.itemTitleActive : null) },
          }, h(Highlight, { text: s.title || props.noTitle, terms }))),
        h("div", { style: style.rowSlot },
          hot || !hit ? null : h("span", { style: TOOL_STYLES.hits }, props.hitLabel),
          hot ? null : h("span", { style: style.rowTime }, time),
          // row tools on hover / focus: preview, hide, delete source (each stops the row toggle)
          hot && [["eye", props.previewTitle, props.onPreview], ["eyeOff", props.hideTitle, props.onHide], ["trash", props.deleteTitle, props.onDelete]]
            .map(([icon, title, act]) => h("button", {
              key: icon, type: "button", style: TOOL_STYLES.rowIcon, title, "aria-label": title, disabled: importing,
              onClick: (e) => { e.stopPropagation(); act(icon === "trash" ? [s] : s); },
              onFocus: () => props.onHot(key, null, groupName),
              onBlur: () => props.onHot(null, key, groupName),
            }, h(Icon, { name: icon, size: 14 }))),
          h("button", {
            style: hot ? style.importBtn : style.rowBtnIdle,
            disabled: importing,
            // 行本身可勾选 → 按钮必须拦住冒泡，否则「点导入」会顺带勾上这一行
            onClick: (e) => { e.stopPropagation(); onImport(s); },
            onFocus: () => props.onHot(key, null, groupName),
            onBlur: () => props.onHot(null, key, groupName),
            title: props.importTitle,
          }, props.importLabel)));
    }, (a, b) => a.s === b.s && a.checked === b.checked && a.hot === b.hot && a.importing === b.importing
      && a.label === b.label && a.time === b.time && a.tip === b.tip && a.badgeOverlay === b.badgeOverlay
      && a.onToggle === b.onToggle && a.onImport === b.onImport && a.onHot === b.onHot
      && a.terms === b.terms && a.hit === b.hit && a.hitLabel === b.hitLabel);

    /** 一个工作区分组：组头（点击折叠 / 展开）+ 窗口化的会话行（区间见 windowRange）。组头与
     *  皮肤一致——悬停（或组内有行点亮：groupLit）时文字变亮并露出折叠箭头，不浮背景矩形
     *  （它是标题不是目标）；组头自己的悬停是本组件的局部状态，不惊动整个面板。 */
    function SessionGroup(props) {
      const { entry, win, t, importing, selected, badgeOverlay, isCollapsed, hotKey, groupLit, onCollapse, onToggle, onImport, onHot } = props;
      const { terms, hits, tools } = props;
      const style = STYLES;
      const group = entry.group;
      const [headHover, setHeadHover] = useState(false);
      const range = isCollapsed ? null : windowRange(group.list.length, entry.rowsTop, win);
      const rows = range === null ? [] : group.list.slice(range.first, range.last).map((s) => {
        const key = itemKey(s);
        const hit = hits ? hits.get(key) || null : null;
        return h(SessionRow, {
          key,
          s,
          badgeOverlay,
          groupName: group.name,
          label: sourceLabel(s.format),
          time: relTime(s.lastActiveAt || s.createdAt, t) || t("timeUnknown"),
          tip: sessionTip(s, t) + hitTip(hit, t),
          terms,
          hit,
          hitLabel: hit ? t("search.content.hits", { n: hit.count }) : "",
          onPreview: tools.preview,
          onHide: tools.hide,
          onDelete: tools.remove,
          onDragStart: tools.dragStart,
          onDragEnd: tools.dragEnd,
          previewTitle: t("row.preview"),
          hideTitle: t("row.hide.title"),
          deleteTitle: t("row.delete.title"),
          checked: selected.has(key),
          hot: hotKey === key,
          importing,
          onToggle,
          onImport,
          onHot,
          noTitle: t("noTitle"),
          multiSelectTitle: t("multiSelect.title"),
          importLabel: t("import.one"),
          importTitle: t("import.one.title"),
        });
      });
      const padTop = range === null ? 0 : range.padTop;
      const padBottom = range === null ? 0 : range.padBottom;
      const headHot = headHover || groupLit;
      return h(React.Fragment, null,
        h("div", {
          style: { ...style.group, ...(headHot ? { color: COLORS.text } : null) },
          onClick: () => onCollapse(group.name),
          title: isCollapsed ? t("group.expand") : t("group.collapse"),
          onMouseEnter: () => setHeadHover(true),
          onMouseLeave: () => setHeadHover(false),
        },
          h("span", { style: style.groupLabel }, workspaceLabel(group.name, t)),
          h("span", {
            style: {
              ...style.groupChevron, opacity: headHot ? 1 : 0,
              transform: isCollapsed ? "rotate(-90deg)" : "none",
              transition: "opacity .12s ease, transform .15s ease",
            },
          }, h(Icon, { name: "chevronDown", size: 12, strokeWidth: 1.5 })),
          h("span", { style: style.groupCount }, t("count.sessions", { n: group.list.length }))),
        padTop > 0 ? h("div", { key: "pad-top", "aria-hidden": true, style: { height: padTop + "px" } }) : null,
        rows,
        padBottom > 0 ? h("div", { key: "pad-bottom", "aria-hidden": true, style: { height: padBottom + "px" } }) : null);
    }

    /** 工具栏：全选 / 清空 / 刷新三个动作 + 末位的路径 / 时间两个筛选。
     *  动作按钮的降级判据看「动作按钮组」实测到的可用宽度，而不是面板宽度——筛选芯片也在这条
     *  工具栏上，会按工作区名吃掉宽度，只看面板宽度会让按钮在中间那一段宽度里被压扁 / 折行。
     *  隐藏探针量出文字形态需要多宽，两者一比即可（字体大小随主题偏好变化，不写死阈值）；
     *  窄面板（narrow）一律图标。 */
    function DiscoveryToolbar(props) {
      const { t, narrow, importing, allSelected, hasSelection, canSelectAll, hasItems, onToggleAll, onClearSelection, onRefresh } = props;
      const { workspaceFilter, workspaceOptions, onWorkspaceFilter, timeFilter, onTimeFilter } = props;
      const style = STYLES;
      const [toolsRef, toolsWidth] = useContainerWidth();
      const [toolsProbeRef, toolsNeed] = useContainerWidth();
      const toolsIcon = narrow || (toolsWidth !== 0 && toolsNeed !== 0 && toolsWidth < toolsNeed);
      // 动作按钮：宽态文字、窄态图标（title 保留说明，aria-label 保留可访问名；extra.title
      // 可覆盖默认的「文字即标题」，如刷新的详细提示）。
      const toolBtn = (label, icon, extra) => h("button", {
        style: toolsIcon ? style.iconBtn : style.toolBtn,
        title: label,
        "aria-label": label,
        ...(extra || {}),
      }, toolsIcon ? h(Icon, { name: icon }) : label);
      const selectAllLabel = allSelected ? t("deselectAll") : t("selectAll");
      return h("div", { style: style.toolbar },
        h("div", { ref: toolsRef, style: style.toolbarActions },
          toolBtn(selectAllLabel, "checkSquare", { onClick: onToggleAll, disabled: !canSelectAll || importing }),
          toolBtn(t("clearSelection"), "x", { onClick: onClearSelection, disabled: !hasSelection || importing }),
          toolBtn(t("refresh"), "refresh", { onClick: onRefresh, disabled: importing, title: t("refresh.title") })),
        // 探针：与真实按钮同款文字、同款 button 元素，只为量出「文字形态需要多宽」；
        // 绝对定位 + 不可见，不参与排版也不可交互（tabIndex -1 保证不进键盘序）
        h("div", { ref: toolsProbeRef, "aria-hidden": true, style: style.toolbarProbe },
          [selectAllLabel, t("clearSelection"), t("refresh")]
            .map((label) => h("button", {
              key: label, type: "button", tabIndex: -1, style: style.toolBtn,
            }, label))),
        // 工作区筛选挂在工具栏末位：与动作按钮分组，且不走 toolBtn——窄面板下工具按钮
        // 降级成图标时它仍保持文字
        h("span", { style: style.toolbarFilter },
          // 标签本身就是按钮：默认只写「筛选：路径」，选中后补「· 值」，避免「标签 + 芯片」两段
          h(SearchableSelect, {
            value: workspaceFilter, title: t("workspace.title"), colors: COLORS,
            triggerLabel: workspaceFilter
              ? t("filter.path") + " · " + workspaceLabel(workspaceFilter, t)
              : t("filter.path"),
            disabled: !hasItems || importing,
            searchPlaceholder: t("combobox.search.workspace"),
            noMatchLabel: t("combobox.noMatch"),
            options: [{ value: "", label: t("filter.all") }].concat(
              workspaceOptions.map((o) => {
                const label = workspaceLabel(o.key, t);
                // 路径与显示名不同才当副标题（同名时画一遍就够）
                return { value: o.key, label, sub: o.path && o.path !== label ? o.path : null };
              })),
            onChange: onWorkspaceFilter,
          })),
        // 「筛选：时间」：短菜单（4 项）不挂搜索框
        h("span", { style: style.filterGroup },
          h(SearchableSelect, {
            value: timeFilter, title: t("filter.time"), colors: COLORS,
            searchable: false,
            triggerLabel: timeFilter
              ? t("filter.time") + " · " + t("filter.time." + timeFilter)
              : t("filter.time"),
            disabled: !hasItems || importing,
            options: TIME_FILTERS.map((v) => ({ value: v, label: t("filter.time." + (v || "all")) })),
            onChange: onTimeFilter,
          })));
    }

    /** 底栏：翻页（只留图标、不套框；页码由页控件承担，点开是网格；只有一页时整组不显示）+
     *  状态文案（扫描中报进度，完成后报总数）+ 每页条数（总数不足最小档时换档没有意义，连
     *  选择器一起隐藏）。onPage 收页码或 (p) => 页码 的更新函数（即 setPage）。 */
    function PageBar({ t, page, totalPages, onPage, barText, displayTotal, pageSize, onPageSize, importing }) {
      const style = STYLES;
      const hoverOn = (e) => { e.currentTarget.style.background = COLORS.hover; };
      const hoverOff = (e) => { e.currentTarget.style.background = "transparent"; };
      return h("div", { style: style.pageBar },
        totalPages > 1 && h("button", {
          type: "button", style: style.pageNavBtn, disabled: page === 0 || importing,
          onClick: () => onPage((p) => Math.max(0, p - 1)),
          title: t("previous"), "aria-label": t("previous"),
          onMouseEnter: hoverOn,
          onMouseLeave: hoverOff,
        }, h(Icon, { name: "chevronLeft", size: 16 })),
        totalPages > 1 && h(PageJump, { page, totalPages, onPick: onPage }),
        totalPages > 1 && h("button", {
          type: "button", style: style.pageNavBtn, disabled: page >= totalPages - 1 || importing,
          onClick: () => onPage((p) => Math.min(totalPages - 1, p + 1)),
          title: t("next"), "aria-label": t("next"),
          onMouseEnter: hoverOn,
          onMouseLeave: hoverOff,
        }, h(Icon, { name: "chevronRight", size: 16 })),
        h("span", { style: style.pageInfo, title: barText }, barText),
        displayTotal >= PAGE_SIZES[0] && h("span", { style: style.pageSizeLabel }, t("pageSize")),
        displayTotal >= PAGE_SIZES[0] && h("select", {
          style: { ...style.select, flex: "none", width: "86px", padding: "4px 6px", fontSize: "12px" },
          value: pageSize,
          disabled: importing,
          onChange: (e) => {
            const v = e.target.value;
            onPageSize(v === ALL_PAGE_SIZE ? ALL_PAGE_SIZE : Number(v));
          },
        }, PAGE_SIZES.map((n) => h("option", {
          key: n, value: n,
        }, n === ALL_PAGE_SIZE ? t("pageSizeAll") : String(n)))));
    }

    // ── 主面板 ──────────────────────────────────────────────────────────────

    /** 发现 + 导入面板：来源过滤 + 按工作区文件夹分组 + 单选/多选导入 */
    function DiscoveryPanel() {
      const t = useTranslate();
      const colors = COLORS;
      const style = STYLES;
      const badgeOverlay = overlayColorForAccent(colors.accent);
      // 容器宽度（侧边栏可拖宽）：低于阈值时按钮/分页降级为图标、页码压缩为 1/N。
      const [rootRef, panelWidth] = useContainerWidth();
      const narrow = panelWidth !== 0 && panelWidth < NARROW_MAX_WIDTH;
      const [source, setSource] = useState(SOURCES[0]);
      // 「导入到」：dsh3 / dsh4 = 建指定代次的 DSH 会话（默认按探测到的宿主版本）；
      // claude / codex / kimi / opencode → 转投到目标工具格式。
      // "" = 未定：首个扫描响应带回 dshVersion 后按宿主版本定项（见 onDshVersion）
      const [target, setTarget] = useState("");
      const [workspaceFilter, setWorkspaceFilter] = useState("");
      const [timeFilter, setTimeFilter] = useState(TIME_FILTERS[0]); // '' = 不筛选
      const [selected, setSelected] = useState(new Map()); // key → 会话条目
      const [importing, setImporting] = useState(false);
      // 活动任务互斥锁：只用 ref 判 busy——Toast 回调冻结的旧 state 不能代表当前真实状态；
      // activeJobRef 额外防止同一面板对同一 job 重复起轮询器（卸载由 controller 真正终止）。
      const importBusyRef = useRef(false);
      const activeJobRef = useRef(null);
      const panelControllers = useRef(new Set());
      const finishOnceRef = useRef(new Set());
      const panelMountedRef = useRef(true);
      // 面板卸载时只终止轮询，不取消服务端任务、不清 localStorage。
      useEffect(() => {
        panelMountedRef.current = true;
        return () => {
          panelMountedRef.current = false;
          for (const controller of panelControllers.current) controller.abort();
          panelControllers.current.clear();
        };
      }, []);
      const [progress, setProgress] = useState(null); // 后台 job 进度 { done, total }
      const [result, setResult] = useState(null);
      const [epoch, setEpoch] = useState(0); // 刷新 / 导入后自增 → 服务端新扫描键
      const [queryInput, setQueryInput] = useState(""); // 搜索框输入（未提交）
      const [query, setQuery] = useState(""); // 已提交的搜索词（请求用）
      const [page, setPage] = useState(0); // 当前页（0 基）
      // 每页条数：默认 500（= PAGE_SIZES 最小档；窗口化后档位大小不影响渲染开销，放大只是少翻几次页）
      const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
      const [collapsed, setCollapsed] = useState(new Set()); // 已折叠的工作区分组名
      const [hot, setHot] = useState(NO_HOT); // 点亮中的会话行与其所在分组（见 nextHot）
      // 内容搜索（在会话正文里搜）：预览 / 隐藏 / 删源 / 拖拽的状态与请求在
      // session-tools.js 的 useSessionRowTools 里，面板只留搜索模式与提交词
      const [contentMode, setContentMode] = useState(false);
      const [contentText, setContentText] = useState(""); // submitted content-search text

      const { items, setItems, stream, error, warnings } = useSessionScan({
        source, query, epoch, t,
        // 每轮扫描开始：清掉上一轮的导入结果、回到第一页
        onStart: () => { setResult(null); setProgress(null); setPage(0); },
        // 「导入到」的默认目标跟随探测到的宿主会话格式版本：用户没选过（state 为空）时
        // 首次扫描响应到达即定项——V4 宿主默认 DSH（V4 会话格式），V3 宿主默认 V3。
        onDshVersion: (v) => setTarget((cur) => (cur ? cur : (v >= 4 ? "dsh4" : "dsh3"))),
      });
      const search = useContentSearch({ text: contentMode ? contentText : "", source, query, epoch, ready: stream.done, t });
      const terms = useMemo(() => highlightTerms(contentMode ? contentText : query), [contentMode, contentText, query]);
      const [setListEl, win, listEl] = useListWindow();
      // 换页 / 改每页条数 → 回到列表顶部（否则从第 3 屏切到新页会停在半空）
      useEffect(() => { if (listEl) listEl.scrollTop = 0; }, [listEl, page, pageSize]);
      // 来源/搜索词/工作区变化 → 清空跨页选择（换页/刷新保留选择，支持跨页多选）
      useEffect(() => { setSelected(new Map()); }, [source, query, workspaceFilter, timeFilter]);

      // 显式选了 DSH 来源与 DSH 目标且**代次不同**（V3 ↔ V4）→ 底部多一个「导入所选并
      // 归档旧会话」按钮：导入按目标代次建新会话，同时把源会话在宿主里归档（迁移的收尾）。
      const srcVersion = source === "dsh" ? 3 : source === "dsh4" ? 4 : 0;
      const targetVersion = target === "dsh3" ? 3 : target === "dsh4" ? 4 : 0;
      const migrate = srcVersion !== 0 && targetVersion !== 0 && srcVersion !== targetVersion;

      // 导入完成后的收尾（摘要 / Toast 动作 / 刷新列表）——同步模式与后台 job 共用。
      // keepSelection：重连收尾用——用户可能已经在列表上继续操作，不能清掉当前选择。
      const finishImport = (data, items, { force, archiveSources, workspace, keepSelection = false }) => {
        setResult(importSummary(data, archiveSources, t));
        // 兜底不再静默：被幂等跳过（already-imported）的会话出一条带动作的 Toast，
        // 点「重新导入为新会话」即用 force 再导一次（另铸新会话）。force 轮本身不再提示。
        // 落点与「跳过」合成同一条官方 Toast（shell.overlay 顶部横幅）：面板可能不在
        // 眼前（批量导入时切走 tab / 收起右栏），两件事都得浮出来；动作按钮就是原来
        // 面板内黄条的「忽略警告」。有动作时 holdMs 更长（15s），够点。
        const skipped = force ? [] : alreadyImportedItems(data.results, items);
        // 忽略墓碑挡下的条目同样不能让结果只剩一个「跳过 1」：说清原因，并给一次
        // 「仍然导入」（force 越权）的动作出口（永久解除仍是 /unignore）。
        const ignored = force ? [] : ignoredItems(data.results, items);
        const landed = landingToast(data.results, t);
        const skipLine = skipped.length > 0 ? t("toast.skipped", { n: skipped.length }) : "";
        const ignoredLine = ignored.length > 0
          ? t("toast.ignored", { n: ignored.length, reason: fmtIgnoreReasons(ignoreReasonsOf(data.results), t) })
          : "";
        const dropLine = workspace ? t("drop.done", { name: workspace.name || "" }) : "";
        const toastText = [dropLine, landed, skipLine, ignoredLine].filter(Boolean).join(t("result.separator"));
        const toastActions = [];
        if (skipped.length > 0) {
          toastActions.push({ label: t("toast.ignore"), onClick: () => doImport(skipped, { force: true, fromToast: true }) });
        }
        if (ignored.length > 0) {
          toastActions.push({ label: t("toast.forceImport"), onClick: () => doImport(ignored, { force: true, fromToast: true }) });
        }
        showAppToast(toastText, toastActions.length > 0 ? toastActions : null);
        if (!keepSelection) setSelected(new Map());
        const donePath = localImportedPath(data.results, force, archiveSources);
        if (donePath) {
          setItems((prev) => prev.map((s) => (s.sourcePath === donePath ? { ...s, importStatus: "imported" } : s)));
        } else {
          setEpoch((n) => n + 1);
        }
      };

      // 轮询一个后台 job 到完成（doImport 与「面板重开接上」共用）。opts.signal 是客户端
      // 生命周期信号：卸载时终止请求/sleep/循环，但绝不取消服务端导入、绝不删恢复记录。
      // onSettled 只在明确终态（completed/failed/expired/cancelled）调用。
      // 节奏：running 恒 400ms；连续 disconnected/throttled/protocol 按指数退避（封顶 15s），
      // 收到有效 running 复位；「状态未知」提示在同一断连窗口只报一次，恢复后允许再报。
      const pollImportJob = async (jobId, total, items, opts, onSettled) => {
        const options = opts || {};
        const signal = options.signal;
        const alive = () => !!(panelMountedRef.current && signal && !signal.aborted);
        let fails = 0;
        let pendingShown = false;
        let lastDone = -1; // 进度没变时不 setState，避免 400ms 一次重渲染整个大列表
        let lastTotal = -1;
        for (;;) {
          if (!alive()) return;
          let r, ok;
          try {
            // 轮询是可安全放弃的请求：signal 必须透传（abort 立即打断在途 fetch，
            // 不等响应回来自查——见 utils.js postJson 第 4 参）。
            r = await postJson("/api-import/import/progress", { jobId }, undefined, signal);
            ok = true;
          } catch (err) {
            if (!alive()) return; // AbortError / 卸载：立即退出，不收尾、不清记录、不发取消
            ok = false;
            r = { data: null, error: t("error.request", { msg: errorText(err) }) };
          }
          if (!alive()) return;
          const kind = classifyImportPoll(r, ok);
          if (kind === "running") {
            fails = 0;
            pendingShown = false;
            const d = r.data;
            const done = d.processed;
            const all = d.total;
            if (done !== lastDone || all !== lastTotal) {
              lastDone = done;
              lastTotal = all;
              setProgress({ done, total: all });
            }
            if (!(await sleepAbortable(IMPORT_POLL_MS, signal))) return;
            continue;
          }
          if (kind === "disconnected" || kind === "throttled" || kind === "protocol") {
            fails += 1;
            // 达到阈值只报一次「状态未知」；后续退避重试保持静默（同一断连窗口不刷屏）。
            // 保留 localStorage、保留 busy 锁（服务端可能仍在跑），绝不误报失败/完成。
            if (fails >= IMPORT_POLL_MAX_FAILS && !pendingShown) {
              pendingShown = true;
              if (!options.reconnect) setResult(t("error.import.pending", { msg: (r && r.error) || "" }));
            }
            if (!(await sleepAbortable(importBackoffMs(fails), signal))) return;
            continue;
          }
          // 明确终态：completed / failed / expired / cancelled。
          settleImportPoll({
            kind,
            message: (r && r.error) || "",
            reconnect: !!options.reconnect,
            onSettled,
            setResult,
            t,
          });
          if (kind === "completed") {
            const d = r.data || {};
            // 一个 job 只收尾一次（两个轮询器竞态时也有且只有一次 Toast/刷新）。
            if (!finishOnceRef.current.has(jobId)) {
              finishOnceRef.current.add(jobId);
              finishImport(d.output, items, { ...options, keepSelection: !!options.reconnect });
            }
          }
          return;
        }
      };

      // 执行 / 恢复一条可恢复记录：starting → 带原 requestId 发启动 POST（服务端幂等，
      // 已受理则返回原 job，绝不二次执行 runner）；running（已有 jobId）→ 直接接上轮询。
      // 锁生命周期（与审查表一一对应）：
      //   HTTP 明确拒绝（400/403/409/503，建 job 前的校验点答复）→ markSettled() 清记录 + 释放锁；
      //   网络异常 / 5xx / 200 缺 jobId（是否受理未知）→ 记录与锁一起保留，重挂后同 requestId 重试；
      //   拿到 jobId → saveImportRunning 保留；轮询到明确终态 → markSettled 释放。
      // 创建 POST 不挂 signal：服务端可能已受理，中断只会丢掉 jobId，任务本身照建。
      const beginImportRecord = async (rec, signal, markSettled, isReconnect) => {
        let jobId = typeof rec.jobId === "string" ? rec.jobId : "";
        if (!jobId) {
          let started;
          try {
            started = await postJson("/api-import/import", importStartBody(rec));
          } catch (err) {
            // 桥断/网络异常：服务端可能已接受这个 requestId——保留 starting 记录与锁，
            // 面板重挂时用同一 requestId 幂等重试（见挂载 effect）。
          if (panelMountedRef.current) setResult(t("error.import.pending", { msg: errorText(err) }));
          activeJobRef.current = null;
          return;
          }
          if (started.ok && started.data && started.data.jobId) {
            jobId = started.data.jobId;
            saveImportRunning({ ...rec, jobId });
          } else if (isImportStartRefusal(started)) {
            // 明确的启动拒绝：本请求没有（也不可能有）服务端任务，清记录 + 释放锁，
            // 用户可以立即发起新导入，不会被一次已判死的失败永久卡住。
            markSettled();
            activeJobRef.current = null;
            if (panelMountedRef.current) setResult(started.error || t("error.route"));
            return;
          } else {
            // 200 但缺 jobId / 429 / 5xx / 200+ok:false 等「是否受理未知」：
            // 保留 starting 记录与锁，等重挂载或退避重试，绝不冒然重开新任务。
            if (panelMountedRef.current) setResult(t("error.import.pending", { msg: (started && started.error) || "" }));
            activeJobRef.current = null;
            return;
          }
          if (!panelMountedRef.current) return; // 受理后立即卸载：记录已存，下次挂载接上
        }
        activeJobRef.current = jobId;
        await pollImportJob(jobId, (Array.isArray(rec.items) ? rec.items.length : 0), rec.items,
          { ...rec.opts, reconnect: !!isReconnect, signal }, markSettled);
      };

      // 执行导入（单选/多选共用）：落 starting 记录 → POST /api-import/import {async:true,
      // requestId} → 转 running → 轮询进度 → 收尾。后台 job 把长连接换成短请求，绕开宿主桥的
      // 响应超时——超时后的「导入失败」是假象，服务端会继续跑完（见 lib/import-jobs.mjs）。
      // 因此单次轮询失败不再等于导入失败：容忍网络抖动并按指数退避重试，只有 job 明确
      // done && error 才是真失败；明确拒绝/终态才清记录释放锁，「是否受理未知」一律保留。
      const doImport = async (items, { replace = false, force = false, archiveSources = false, workspace = null } = {}) => {
        // 旧 Toast 回调仍会传 fromToast:true（解构忽略即可）；互斥只看同步 ref——
        // 旧 Toast 点的 force 不能在新任务运行时偷偷起第二个任务。
        if (!allowImportStart({ items, busyRef: importBusyRef, activeJobRef })) return;
        // 持久化端双保险（ref 锁之外的守卫）：状态未知的 starting 记录不允许被新任务覆盖——
        // 那条请求可能已在服务端受理，覆盖记录 = 永久失去找回原 job 的线索。
        const existing = loadImportJob();
        if (existing && existing.state === "starting") {
          setResult(t("error.import.pending", { msg: "" }));
          return;
        }
        importBusyRef.current = true;
        setImporting(true);
        // 每个面板实例的 controller 集合：卸载时逐个 abort，真正终止请求 + sleep + 循环。
        const controller = new AbortController();
        panelControllers.current.add(controller);
        let settled = false;
        const markSettled = () => { settled = true; clearImportJob(); };
        setResult(null);
        setProgress(null);
        const opts = {
          force, replace, archiveSources, workspace,
          // dropped onto a sidebar workspace: always a DSH session, attached to that workspace
          target: workspace && !String(target).startsWith("dsh") ? "dsh" : target,
        };
        const requestId = newImportRequestId();
        try {
          // POST 之前先落 starting：响应丢失（断桥/进程被杀/面板销毁）时这条记录就是
          // 唯一的重试凭据——重挂载后以同一 requestId 幂等重试，服务端返回原 job。
          saveImportStarting({ requestId, items, opts });
          await beginImportRecord({ requestId, jobId: "", items, opts }, controller.signal, markSettled, false);
        } catch (err) {
          if (controller.signal.aborted || !panelMountedRef.current) return;
          setResult(t("error.import", { msg: errorText(err) }));
        } finally {
          panelControllers.current.delete(controller);
          // 未 settled 的退场（卸载 abort / 「是否受理未知」的保留路径）：恢复信息与
          // busy 锁一起保留，第二个任务不能覆盖状态未知的第一个任务。
          if (settled) {
            importBusyRef.current = false;
            if (activeJobRef.current) activeJobRef.current = null;
          }
          if (panelMountedRef.current) {
            setProgress(null);
            setImporting(false);
          }
        }
      };

      // 面板（重新）挂载时接上未完成的可恢复记录：
      // - running：上次导入还在跑就关掉/切走了面板，按持久化 jobId 续上轮询；
      // - starting：POST 已发出但响应丢在路上（服务端可能已受理）——用同一 requestId 重试，
      //   服务端幂等返回原 job（含 retention 内已完成的），导入不会二次执行。
      // items/opts 随记录一起存下来，完成时走完整收尾（Toast 的「仍然导入」force 动作照样
      // 可用）；job 已过期时明确提示状态无法恢复并清掉失效记录。
      useEffect(() => {
        const saved = loadImportJob();
        if (!saved) return undefined;
        if (!allowImportStart({ items: saved.state === "starting" ? saved.items : [{}], busyRef: importBusyRef, activeJobRef })) return undefined;
        importBusyRef.current = true;
        if (saved.jobId) activeJobRef.current = saved.jobId;
        const controller = new AbortController();
        panelControllers.current.add(controller);
        let settled = false;
        const markSettled = () => { settled = true; clearImportJob(); };
        setImporting(true);
        setProgress({ done: 0, total: 0 });
        beginImportRecord(saved, controller.signal, markSettled, true)
          .finally(() => {
            panelControllers.current.delete(controller);
            if (settled) {
              importBusyRef.current = false;
              if (activeJobRef.current) activeJobRef.current = null;
            }
            if (!panelMountedRef.current) return;
            setProgress(null);
            setImporting(false);
          });
        return () => { controller.abort(); };
        // 仅挂载时跑一次：重连只针对「上次会话留下的」记录，本会话内的导入由 doImport 管
      }, []);

      // 搜索：提交词 + 回到第一页；来源/搜索词变化由上方 effect 清空跨页选择
      const applySearch = () => {
        if (contentMode) {
          // content search keeps the list as is and searches inside it (no rescan)
          setContentText(queryInput.trim());
          setPage(0);
          return;
        }
        setQuery(queryInput.trim());
        setPage(0);
        setEpoch((n) => n + 1);
      };
      const clearSearch = () => {
        setQueryInput("");
        setContentText("");
        setPage(0);
        if (query) { setQuery(""); setEpoch((n) => n + 1); }
      };
      const toggleContentMode = () => {
        setContentMode((on) => !on);
        setContentText("");
        setPage(0);
        if (query) { setQuery(""); setEpoch((n) => n + 1); }
      };

      // 行工具（预览 / 隐藏 / 删源 / 拖到侧栏工作区）：状态、请求与浮层都在 session-tools.js，
      // 面板只交出列表、选择集与导入流程
      const rowTools = useSessionRowTools({
        selected, setItems, setSelected, setEpoch, doImport, terms, importing, t,
      });

      // memo 行的回调：实现随每次渲染更新，但暴露给行的函数引用恒定（否则 memo 白做）
      const rowActions = useRef({});
      rowActions.current = {
        toggle: (key) => {
          setSelected((prev) => {
            const next = new Map(prev);
            if (next.has(key)) { next.delete(key); return next; }
            for (const s of items) {
              if (itemKey(s) === key) { next.set(key, s); break; }
            }
            return next;
          });
        },
        import: (s) => doImport([toItem(s)]),
      };
      const onHot = useCallback((key, only, group) => setHot((prev) => nextHot(prev, key, only, group)), []);
      const onToggle = useCallback((key) => rowActions.current.toggle(key), []);
      const onImport = useCallback((s) => rowActions.current.import(s), []);
      const onCollapse = useCallback((name) => setCollapsed((prev) => {
        const next = new Set(prev);
        if (next.has(name)) next.delete(name);
        else next.add(name);
        return next;
      }), []);

      // 以下派生数据全部 memo：悬停 / 勾选引起的重渲染（每行一次）不再重算过滤、分组、排序。
      // 大档位（几百上千行）时这一步才是真正的热点。
      // 路径筛选（工作区）+ 时间筛选（最后活跃/创建时间落在窗口内）叠加
      const contentHits = contentMode && contentText ? search.hits : null;
      const filteredItems = useMemo(() => {
        const base = filterByTime(filterByWorkspace(items, workspaceFilter), timeFilter, Date.now());
        return contentHits ? base.filter((s) => contentHits.has(itemKey(s))) : base;
      }, [items, workspaceFilter, timeFilter, contentHits]);
      const allRows = pageSize === ALL_PAGE_SIZE;
      const totalPages = allRows ? 1 : Math.max(1, Math.ceil(filteredItems.length / pageSize));
      // 当前页窗口 = 工作区筛选后的缓冲切片（服务端不再分页；翻页零重扫）；「全部」档不分页
      const sessions = useMemo(
        () => (allRows ? filteredItems : filteredItems.slice(page * pageSize, (page + 1) * pageSize)),
        [filteredItems, page, pageSize, allRows],
      );
      const workspaceOptions = useMemo(() => buildWorkspaceOptions(items), [items]);
      // 分页文案总数：筛选后的缓冲条数（扫描中即已发现数）
      const displayTotal = filteredItems.length;
      // 底部一条的状态文案：扫描中报进度，扫描完成报总数（合并掉原来列表上方那条独立状态行）
      const scanning = !error && stream.started && !stream.done;
      const contentSearching = !!contentHits && !search.done;
      const barText = scanning
        ? t("scan.status.progress", { n: items.length })
        : contentHits
          ? (contentSearching
            ? t("search.content.progress", { scanned: search.scanned, total: search.total, n: displayTotal })
            : t("search.content.done", { n: displayTotal }))
          : t("count.total", { n: displayTotal });
      const groups = useMemo(() => groupSessions(sessions), [sessions]);
      // 有来源扫描失败（库被锁 / 无权限 / 读取器异常）：其余来源照常列出，只在列表上方点名，
      // 免得「没扫到」看起来像「没有会话」
      const scanNotice = useMemo(() => scanWarningNotice(warnings, t, sourceLabel), [warnings, t]);
      // allSelected 是 O(页大小)：无分页时每次渲染都要扫一遍 10 万行 → memo 到 selected/sessions
      const allSelected = useMemo(
        () => sessions && sessions.length > 0 && sessions.every((s) => selected.has(itemKey(s))),
        [sessions, selected],
      );
      const laid = useMemo(() => layoutGroups(groups, collapsed), [groups, collapsed]);

      const toggleAll = () => {
        if (!sessions || sessions.length === 0) return;
        const allKeys = sessions.map(itemKey);
        const everySelected = allKeys.every((k) => selected.has(k));
        setSelected(everySelected ? new Map() : new Map(allKeys.map((k, i) => [k, sessions[i]])));
      };

      const body = h(React.Fragment, null,
          // 来源与落点读成一行：「从 全部来源 导入到 DSH 会话环境」——「从」与「导入到」都是
          // 连接词，两个下拉的触发器只显文本（品牌标 / 锁标只在下拉弹层里出现），否则这句话
          // 会被两段 logo 切成读不通的碎片
          h("div", { style: style.rowPlain },
            h("span", { style: style.rowJoin }, t("from")),
            h(SearchableSelect, {
              value: source, title: t("source.title"), colors,
              disabled: importing,
              searchPlaceholder: t("combobox.search.source"),
              noMatchLabel: t("combobox.noMatch"),
              // lockup: true —— 来源行画品牌锁标（mark + 字标），只有这个下拉开：导入目标
              // 与工作区行仍然只画「品牌标 + 文本」（目标的 DSH 不是品牌名，工作区没有品牌）
              // DSH 两代的展示名带「会话格式」字样，走 i18n；其余是产品名（不翻译）
              options: SOURCES.map((s) => ({ value: s, label: s ? (s === "dsh" || s === "dsh4" ? t("source." + s) : (SOURCE_LABELS[s] || s)) : t("allSources"), mark: s || null, lockup: true })),
              onChange: (v) => {
                setSource(v);
                setWorkspaceFilter("");
                setPage(0);
                setQuery("");
                setQueryInput("");
              },
            }),
            h("span", { style: style.rowJoin }, t("importTo")),
            h(SearchableSelect, {
              value: target, title: t("importTo.title"), colors,
              disabled: importing,
              searchPlaceholder: t("combobox.search.target"),
              noMatchLabel: t("combobox.noMatch"),
              // dsh3 / dsh4 共用 DSH 品牌标（mark 键仍是 dsh）
              options: IMPORT_TARGETS.map((v) => ({ value: v, label: t("target." + v), mark: String(v).startsWith("dsh") ? "dsh" : v })),
              onChange: (v) => setTarget(v),
            })),
          // DSH 目标（含未定）不显示落点提示；只有转投目标才有
          target === "" || String(target).startsWith("dsh")
            ? null
            : h("div", { style: style.targetHint }, t("target.hint." + target)),
          // 筛选层：搜索词（搜索按钮 / Enter 提交）
          h("div", { style: style.searchRow },
            h("input", {
              style: style.searchInput, value: queryInput,
              placeholder: contentMode ? t("search.content.placeholder") : t("search.placeholder"),
              "aria-label": contentMode ? t("search.content.placeholder") : t("search.placeholder"),
              onChange: (e) => setQueryInput(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter") applySearch(); },
            }),
            h("button", {
              type: "button",
              style: { ...style.toolBtn, ...(contentMode ? { borderColor: colors.accent, color: colors.accent } : null) },
              "aria-pressed": contentMode,
              onClick: toggleContentMode,
              title: t("search.content.title"),
            }, t("search.content")),
            h("button", {
              style: narrow ? style.searchIconBtn : style.searchBtn,
              onClick: applySearch, title: t("search"), "aria-label": t("search"),
            }, narrow ? h(Icon, { name: "search" }) : t("search")),
            h("button", {
              style: narrow ? style.iconBtn : style.toolBtn,
              onClick: clearSearch, disabled: (!queryInput && !query && !contentText) || importing,
              title: t("clearSearch"), "aria-label": t("clearSearch"),
            }, narrow ? h(Icon, { name: "x" }) : t("clearSearch"))),
          h(DiscoveryToolbar, {
            t, narrow, importing, allSelected,
            hasSelection: selected.size > 0,
            canSelectAll: filteredItems.length > 0,
            hasItems: items.length > 0,
            onToggleAll: toggleAll,
            onClearSelection: () => setSelected(new Map()),
            onRefresh: () => setEpoch((n) => n + 1),
            workspaceFilter, workspaceOptions,
            onWorkspaceFilter: (v) => { setWorkspaceFilter(v); setPage(0); },
            timeFilter,
            onTimeFilter: (v) => { setTimeFilter(v); setPage(0); },
          }),
          // 还没拿到第一批数据：居中显示连接提示（拿到数据后状态就交给底部那条）
          !stream.started && !error && h("div", { style: style.status }, t("scan.hint.start")),
          error && h("div", { style: style.error }, error),
          !error && scanNotice && h("div", { style: style.scanNotice, title: scanNotice.title, role: "status" }, scanNotice.text),
          contentHits && search.error && h("div", { style: style.scanNotice, role: "status" }, search.error),
          stream.done && !error && !contentSearching && filteredItems.length === 0 && h("div", { style: style.status }, query || workspaceFilter || contentHits ? t("noMatch") : t("noSessions")),
          // 列表容器**恒渲染**（flex:1 撑满剩余高度）：此前 items 为空时整个容器不存在，
          // 底部操作区（结果摘要 + 导入按钮）就会被内容顶到上面去；空列表时它只是没有行。
          !error && h("div", { ref: setListEl, style: style.list },
            items.length > 0 ? laid.map((entry) => h(SessionGroup, {
              key: entry.group.name,
              entry, win, t, importing, selected, badgeOverlay,
              isCollapsed: collapsed.has(entry.group.name),
              hotKey: hot.key,
              groupLit: hot.group === entry.group.name,
              onCollapse, onToggle, onImport, onHot,
              terms, hits: contentHits, tools: rowTools.tools,
            })) : null),
          items.length > 0 && h(PageBar, {
            t, page, totalPages, barText, displayTotal, pageSize, importing,
            onPage: setPage,
            onPageSize: (n) => { setPageSize(n); setPage(0); },
          }),
          // 底部主操作区：导入结果 + 导入所选（列表与分页之外的固定区，滚动时始终可见）。
          // 跳过提示与落点提示都在顶部官方 Toast 里（见 toast.js），不在这里再画一条。
          result && h("div", { style: style.resultBar }, result),
          h("div", { style: style.importBar },
            migrate && h("button", {
              style: {
                ...style.primaryBtn,
                background: colors.accentForeground,
                color: colors.accent,
                border: "1px solid " + colors.accent,
                // 两个按钮并排：允许收缩、绝不换行（窄了走省略号），窄面板用短标签
                flex: "1 1 auto", minWidth: 0, whiteSpace: "nowrap",
                overflow: "hidden", textOverflow: "ellipsis",
                opacity: selected.size === 0 || importing ? 0.55 : 1,
              },
              disabled: selected.size === 0 || importing,
              title: t("import.selectedArchive.title"),
              onClick: () => doImport([...selected.values()].map(toItem), { archiveSources: true }),
            }, importing ? (progress ? t("import.progress", { i: progress.done, n: progress.total }) : t("importing")) : (narrow
              ? t("import.selectedArchive.short", { n: selected.size })
              : t("import.selectedArchive", { n: selected.size }))),
            h("button", {
              style: { ...style.primaryBtn, opacity: selected.size === 0 || importing ? 0.55 : 1 },
              disabled: selected.size === 0 || importing,
              onClick: () => doImport([...selected.values()].map(toItem)),
            }, importing ? (progress ? t("import.progress", { i: progress.done, n: progress.total }) : t("importing")) : t("import.selected", { n: selected.size }))));
      return h("div", { ref: rootRef, style: { display: "flex", flexDirection: "column", minHeight: 0, flex: 1, position: "relative" } },
        body,
        rowTools.overlay);
    }
