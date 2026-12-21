window.__ModuleLoader__.load({
  id: 'dsh-lan-gateway',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /**
     * 局域网 / 虚拟局域网用普通 HTTP 访问时，页面不是安全上下文
     * （isSecureContext=false），浏览器不会暴露 navigator.clipboard。
     * DSH 自带的“复制链接地址”按钮直接调 navigator.clipboard.writeText，
     * 于是抛 TypeError，界面显示“无法复制，请检查内容是否可用后重试”。
     *
     * 这里补一个兼容实现：用 document.execCommand('copy') 完成复制。
     * 只在原生 API 缺失时安装；本机 127.0.0.1 或 HTTPS 访问不受影响。
     */
    function installClipboardFallback() {
      if (typeof navigator === 'undefined' || typeof document === 'undefined') return;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') return;
      const writeText = (text) => new Promise((resolve, reject) => {
        const area = document.createElement('textarea');
        area.value = String(text ?? '');
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.top = '-9999px';
        area.style.left = '-9999px';
        area.style.opacity = '0';
        const parent = document.body ?? document.documentElement;
        parent.appendChild(area);
        let ok = false;
        try {
          area.select();
          area.setSelectionRange(0, area.value.length);
          ok = document.execCommand('copy');
        } catch (error) {
          parent.removeChild(area);
          reject(error);
          return;
        }
        parent.removeChild(area);
        if (ok) resolve();
        else reject(new Error('copy command was rejected'));
      });
      try {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText },
        });
      } catch {
        // 浏览器拒绝改写时保持原样，复制按钮仍会提示失败。
      }
    }
    installClipboardFallback();

    const NAMESPACE = 'lan-gateway';
    const CSS_ID = 'dsh-lan-gateway/settings';
    const css = `
      .lgw-page { max-width: 720px; display: flex; flex-direction: column; gap: 14px; color: var(--dsw-alias-label-primary); }
      .lgw-title { margin: 0; font-size: 18px; line-height: 26px; font-weight: 600; }
      .lgw-copy { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
      .lgw-block { display: flex; flex-direction: column; gap: 8px; }
      .lgw-label { font-size: 13px; font-weight: 500; }
      .lgw-endpoint, .lgw-row { box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); }
      .lgw-endpoint { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; font-family: inherit; font-size: 13px; line-height: 20px; }
      .lgw-readonly { color: var(--dsw-alias-label-tertiary); font-size: 12px; }
      .lgw-list { display: flex; flex-direction: column; gap: 8px; }
      .lgw-row { display: grid; grid-template-columns: minmax(0, 1fr) 132px auto auto; align-items: end; gap: 10px; padding: 10px; }
      .lgw-field { min-width: 0; display: flex; flex-direction: column; gap: 5px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .lgw-input { box-sizing: border-box; width: 100%; min-width: 0; height: 34px; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 5px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); font-family: inherit; font-size: 13px; }
      .lgw-input:focus-visible, .lgw-button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
      .lgw-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .lgw-button { min-height: 34px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 5px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); font-family: inherit; font-size: 13px; cursor: pointer; }
      .lgw-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
      .lgw-button:disabled { opacity: .5; cursor: not-allowed; }
      .lgw-primary { border-color: var(--dsw-alias-state-business-primary); color: var(--dsw-alias-label-on-color, #fff); background: var(--dsw-alias-state-business-primary); }
      .lgw-danger { color: var(--dsw-alias-state-danger-label); }
      .lgw-danger-solid { border-color: #c62828; color: #fff; background: #c62828; }
      .lgw-danger-solid:hover:not(:disabled) { border-color: #a31b1b; background: #a31b1b; }
      .lgw-status { min-height: 20px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 20px; }
      .lgw-badge { align-self: end; box-sizing: border-box; height: 34px; display: inline-flex; align-items: center; padding: 0 9px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 5px; color: var(--dsw-alias-label-secondary); background: transparent; font-size: 12px; white-space: nowrap; }
      .lgw-badge-ok { border-color: #2ea043; color: #2ea043; background: rgba(46, 160, 67, .10); font-weight: 500; }
      .lgw-badge-bad { border-color: #d1242f; color: #d1242f; background: rgba(209, 36, 47, .10); font-weight: 500; }
      .lgw-error { color: var(--dsw-alias-state-danger-label); }
      .lgw-url { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lgw-pair-row { box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); }
      .lgw-pair-code { font-size: 13px; line-height: 20px; }
      .lgw-pair-code strong { margin-left: 4px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 20px; line-height: 24px; letter-spacing: .08em; }
      .lgw-pair-meta { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
      .lgw-group-list { display: flex; flex-direction: column; gap: 10px; }
      .lgw-group { box-sizing: border-box; display: flex; flex-direction: column; gap: 10px; padding: 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
      .lgw-group-header, .lgw-device-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
      .lgw-group-header .lgw-input, .lgw-device-head .lgw-input { flex: 1 1 180px; width: auto; }
      .lgw-group-devices { display: flex; flex-direction: column; gap: 10px; }
      .lgw-device-box { display: flex; flex-direction: column; gap: 5px; padding-top: 10px; border-top: 1px dashed var(--dsw-alias-border-l2); }
      .lgw-device-box:first-child { padding-top: 0; border-top: 0; }
      .lgw-device-details { display: flex; flex-direction: column; gap: 2px; }
      .lgw-name-display { display: inline-block; flex: 1 1 200px; min-width: 0; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 24px; font-weight: 700; line-height: 34px; text-align: left; cursor: text; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .lgw-name-display:hover { color: var(--dsw-alias-state-business-primary); }
      .lgw-name-editor { display: flex; flex: 1 1 220px; min-width: 0; align-items: center; gap: 8px; }
      .lgw-name-input { height: 32px; font-size: 16px; font-weight: 600; }
      .lgw-join { display: flex; align-items: center; gap: 8px; }
      .lgw-select { width: auto; min-width: 130px; max-width: 200px; }
      .lgw-group-header > .lgw-danger-solid { margin-left: auto; }
      .lgw-subhead { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 600; }
      .lgw-download-dir { flex: 1 1 320px; width: auto; }
      .lgw-download-file { box-sizing: border-box; display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); }
      .lgw-download-name { font-size: 14px; font-weight: 600; word-break: break-all; }
      .lgw-download-meta { color: var(--dsw-alias-label-secondary); font-size: 12px; }
      @media (max-width: 560px) { .lgw-row { grid-template-columns: minmax(0, 1fr) 100px; } .lgw-row .lgw-remove { grid-column: 1 / -1; justify-self: end; } .lgw-endpoint { align-items: flex-start; flex-direction: column; } }
    `;

    function installStyles() {
      if (typeof document === 'undefined' || document.querySelector(`style[data-plugin-css="${CSS_ID}"]`)) return;
      const tag = document.createElement('style');
      tag.dataset.pluginCss = CSS_ID;
      tag.dataset.plugin = 'dsh-lan-gateway';
      tag.textContent = css;
      document.head.appendChild(tag);
    }

    function useFormSnapshot(form, selector = (value) => value) {
      const snapshot = React.useSyncExternalStore(
        (listener) => form.subscribe(listener),
        () => form.getSnapshot(),
        () => form.getSnapshot(),
      );
      return selector(snapshot);
    }

    function SettingsPage({ form, useSnapshot, uiWorkspace }) {
      const snapshot = useSnapshot((value) => value);
      const [draft, setDraft] = React.useState([]);
      const [draftRevision, setDraftRevision] = React.useState(undefined);
      const [dirty, setDirty] = React.useState(false);
      const [saving, setSaving] = React.useState(false);
      const [rebinding, setRebinding] = React.useState(false);
      const [notice, setNotice] = React.useState('');
      const [error, setError] = React.useState('');
      const [conflict, setConflict] = React.useState(false);

      React.useEffect(() => {
        if (snapshot.status !== 'ready') return;
        const current = Array.isArray(snapshot.value?.listeners) ? snapshot.value.listeners : [];
        if (!dirty) {
          setDraft(current.map((item) => ({ host: String(item?.host ?? ''), port: String(item?.port ?? '') })));
          setDraftRevision(snapshot.revision);
          setConflict(false);
        } else if (draftRevision !== snapshot.revision) {
          setConflict(true);
        }
      }, [snapshot.status, snapshot.value, snapshot.revision, dirty, draftRevision]);

      React.useEffect(() => {
        installStyles();
      }, []);

      const writable = snapshot.status === 'ready' && snapshot.writable === true;

      // 绑定状态由插件在本体进程里回写（config.bindStates），设置页只负责显示。
      // 不能在浏览器里 fetch 这些地址来猜：页面有 CSP/私有网络策略，跨源请求会被
      // 拦掉，导致已经绑定的地址被误判成"未绑定"。
      const savedStates = Array.isArray(snapshot.value?.bindStates) ? snapshot.value.bindStates : [];
      const stateOf = (row) => {
        const host = String(row?.host ?? '').trim().toLowerCase();
        const port = Number(row?.port);
        if (!host || !Number.isInteger(port)) return undefined;
        return savedStates.find((item) => String(item?.host ?? '').toLowerCase() === host && Number(item?.port) === port);
      };
      const isSaved = (row) => {
        const saved = Array.isArray(snapshot.value?.listeners) ? snapshot.value.listeners : [];
        const host = String(row?.host ?? '').trim().toLowerCase();
        const port = Number(row?.port);
        return saved.some((item) => String(item?.host ?? '').toLowerCase() === host && Number(item?.port) === port);
      };
      const bindBadge = (row) => {
        if (!isSaved(row)) return h('span', { className: 'lgw-badge', title: '保存后才会真正监听' }, '未保存');
        const state = stateOf(row);
        if (state?.bound === true) return h('span', { className: 'lgw-badge lgw-badge-ok', title: '该地址已成功监听' }, '已绑定');
        if (state?.reason === 'retrying') return h('span', { className: 'lgw-badge lgw-badge-bad', title: '该地址暂时不可用，正在后台自动重试' }, '未绑定');
        if (state !== undefined) return h('span', { className: 'lgw-badge lgw-badge-bad', title: '该地址绑定失败，重试也不会自动恢复' }, '未绑定');
        return h('span', { className: 'lgw-badge', title: '等待插件回报状态' }, '检测中');
      };

      const mutateDraft = (next) => {
        setDraft(next);
        setDirty(true);
        setNotice('');
        setError('');
      };
      const updateRow = (index, key, value) => mutateDraft(draft.map((row, rowIndex) => rowIndex === index ? { ...row, [key]: value } : row));
      const addRow = () => mutateDraft([...draft, { host: '', port: '' }]);
      const removeRow = (index) => mutateDraft(draft.filter((_, rowIndex) => rowIndex !== index));
      const validationError = () => {
        const seen = new Set();
        for (let index = 0; index < draft.length; index++) {
          const row = draft[index];
          if (!row.host.trim()) return `第 ${index + 1} 行：监听地址不能为空。`;
          if (!/^\d+$/.test(row.port.trim())) return `第 ${index + 1} 行：端口必须是 1 到 65535 的整数。`;
          const port = Number(row.port);
          if (!Number.isInteger(port) || port < 1 || port > 65535) return `第 ${index + 1} 行：端口必须是 1 到 65535 的整数。`;
          const key = `${row.host.trim().toLowerCase()}\u0000${port}`;
          if (seen.has(key)) return `第 ${index + 1} 行：监听地址和端口不能重复。`;
          seen.add(key);
        }
        return '';
      };
      const save = async () => {
        if (!writable || saving) return;
        const invalid = validationError();
        if (invalid) {
          setError(invalid);
          setNotice('');
          return;
        }
        if (conflict || draftRevision !== snapshot.revision) {
          setConflict(true);
          setError('配置已在其他位置更新。当前草稿已保留，请重新加载后再保存。');
          return;
        }
        setSaving(true);
        setError('');
        setNotice('正在保存…');
        const listeners = draft.map(({ host, port }) => ({ host: host.trim(), port: Number(port) }));
        try {
          const accepted = await form.mutate([{ op: 'set', path: ['listeners'], value: listeners }], draftRevision);
          if (!accepted) {
            setConflict(true);
            setNotice('');
            setError('配置修订号冲突或保存被拒绝。草稿已保留；重新加载最新配置后再编辑。');
            return;
          }
          setDraftRevision(form.getSnapshot().revision);
          setDirty(false);
          setConflict(false);
          setNotice('监听配置已保存。');
        } catch (_error) {
          setNotice('');
          setError('保存失败。草稿已保留，请稍后重试。');
        } finally {
          setSaving(false);
        }
      };
      const reload = () => {
        const latest = form.getSnapshot();
        if (latest.status !== 'ready') return;
        const current = Array.isArray(latest.value?.listeners) ? latest.value.listeners : [];
        setDraft(current.map((item) => ({ host: String(item?.host ?? ''), port: String(item?.port ?? '') })));
        setDraftRevision(latest.revision);
        setDirty(false);
        setConflict(false);
        setError('');
        setNotice('已加载最新配置。');
      };
      const rebind = async () => {
        if (!writable || saving || rebinding) return;
        if (dirty || conflict || draftRevision !== snapshot.revision) {
          setError('请先保存或重新加载当前监听配置，再重新绑定。');
          setNotice('');
          return;
        }
        const latest = form.getSnapshot();
        if (latest.status !== 'ready') return;
        const rawNonce = latest.value?.rebindNonce;
        const currentNonce = Number(rawNonce !== null && typeof rawNonce === 'object' && typeof rawNonce.get === 'function' ? rawNonce.get() : rawNonce ?? 0);
        const nextNonce = Number.isSafeInteger(currentNonce) && currentNonce >= 0 ? currentNonce + 1 : 1;
        setRebinding(true);
        setError('');
        setNotice('正在发起重新绑定…');
        try {
          const accepted = await form.mutate([{ op: 'set', path: ['rebindNonce'], value: nextNonce }], latest.revision);
          if (!accepted) {
            setNotice('');
            setError('重新绑定请求被拒绝，配置可能已在其他位置更新。');
            return;
          }
          setNotice('已发起重新绑定；失败入口会自动重试，请查看日志或稍后访问。');
        } catch (_error) {
          setNotice('');
          setError('重新绑定请求失败，请稍后重试。');
        } finally {
          setRebinding(false);
        }
      };
      const unavailable = snapshot.status === 'unavailable';
      const loading = snapshot.status === 'loading' || snapshot.status === 'idle';
      // 终点不做配置项：网关每次请求现取宿主 webServer 的实际地址。这里展示
      // 打开本页所用的地址即可——本机打开时它正好等于终点。
      const pageOrigin = (() => {
        try {
          return window.location.origin;
        } catch {
          return 'http://127.0.0.1:3080';
        }
      })();

      return h('section', { className: 'lgw-page' },
        h('h2', { className: 'lgw-title' }, '局域网网关'),
        h('p', { className: 'lgw-copy' }, '管理网关接收连接的监听地址和端口。移除所有监听项会停用网关。'),
        h('div', { className: 'lgw-block' },
          h('div', { className: 'lgw-label' }, '终点（自动跟随 DSH 本体）'),
          h('div', { className: 'lgw-endpoint', 'aria-label': `终点自动跟随 DSH 本体，本页访问地址 ${pageOrigin}` },
            h('code', null, pageOrigin),
            h('span', { className: 'lgw-readonly' }, '自动，不可修改'),
          ),
          h('p', { className: 'lgw-copy' }, '网关始终转发到 DSH 本体的实际监听地址，所以 DSH 换端口（包括启动时随机分配的端口）都不用改这里；上面显示的是你打开本页时用的地址。'),
        ),
        loading ? h('p', { className: 'lgw-status', role: 'status' }, '正在加载配置…') : null,
        unavailable ? h('p', { className: 'lgw-status lgw-error', role: 'status' }, '局域网网关配置当前不可用。') : null,
        snapshot.status === 'ready' ? h('div', { className: 'lgw-block' },
          h('div', { className: 'lgw-label' }, '监听地址'),
          h('div', { className: 'lgw-list' }, draft.length === 0
            ? h('p', { className: 'lgw-copy' }, '没有监听地址；保存空列表将停用全部网关。')
            : draft.map((row, index) => h('div', { className: 'lgw-row', key: index },
              h('label', { className: 'lgw-field' }, '地址', h('input', {
                className: 'lgw-input', type: 'text', value: row.host, placeholder: '例如 0.0.0.0',
                autoComplete: 'off', spellCheck: false, disabled: !writable || saving,
                onChange: (event) => updateRow(index, 'host', event.target.value),
              })),
              h('label', { className: 'lgw-field' }, '端口', h('input', {
                className: 'lgw-input', type: 'number', min: 1, max: 65535, step: 1, value: row.port,
                disabled: !writable || saving,
                onChange: (event) => updateRow(index, 'port', event.target.value),
              })),
              bindBadge(row),
              h('button', { className: 'lgw-button lgw-danger lgw-remove', type: 'button', disabled: !writable || saving, onClick: () => removeRow(index), 'aria-label': `删除第 ${index + 1} 行监听地址` }, '删除'),
            )),
          ),
          h('div', { className: 'lgw-actions' },
            h('button', { className: 'lgw-button', type: 'button', disabled: !writable || saving, onClick: addRow }, '新增监听地址'),
            conflict ? h('button', { className: 'lgw-button', type: 'button', disabled: saving || rebinding || snapshot.status !== 'ready', onClick: reload }, '重新加载最新配置') : null,
            h('button', { className: 'lgw-button', type: 'button', disabled: !writable || saving || rebinding || dirty || conflict, onClick: rebind }, rebinding ? '发起中…' : '重新绑定失败入口'),
            h('button', { className: 'lgw-button lgw-primary', type: 'button', disabled: !writable || saving || rebinding || !dirty, onClick: save }, saving ? '保存中…' : '保存'),
          ),
          !snapshot.writable ? h('p', { className: 'lgw-status' }, '当前配置为只读，无法修改。') : null,
          conflict && !error ? h('p', { className: 'lgw-status lgw-error', role: 'status' }, '配置已在其他位置更新。草稿已保留；重新加载最新配置会替换当前草稿。') : null,
          error ? h('p', { className: 'lgw-status lgw-error', role: 'alert' }, error) : null,
          notice ? h('p', { className: 'lgw-status', role: 'status' }, notice) : null,
        ) : null,
        h(LanDownloadSection, { key: 'lan-download', uiWorkspace }),
      );
    }

    /** 把 RemoteResult 的失败或异常变成可读文字。 */
    function remoteErrorMessage(error) {
      if (error === null || error === undefined) return '未知错误';
      if (typeof error === 'string') return error;
      if (typeof error.message === 'string' && error.message) return error.message;
      if (typeof error.code === 'string' && error.code) return error.code;
      return '请求失败';
    }

    /** 从监听配置/绑定状态里整理出其他设备可打开的地址。 */
    function collectAccessUrls(snapshot) {
      const urls = [];
      const states = Array.isArray(snapshot?.value?.bindStates) ? snapshot.value.bindStates : [];
      for (const row of states) {
        if (Array.isArray(row?.urls)) urls.push(...row.urls);
      }
      const listeners = Array.isArray(snapshot?.value?.listeners) ? snapshot.value.listeners : [];
      for (const row of listeners) {
        const host = String(row?.host ?? '').trim();
        const port = Number(row?.port);
        if (!host || !Number.isInteger(port) || host === '0.0.0.0' || host === '::') continue;
        const display = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
        urls.push(`http://${display}:${port}`);
      }
      return [...new Set(urls)];
    }

    /** 安全读取配置快照：即使配置表单尚未挂载，也先渲染页面而不是整页崩溃。 */
    function useConfigSnapshot(form) {
      const read = () => {
        try {
          return form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : null;
        } catch {
          return null;
        }
      };
      const [snapshot, setSnapshot] = React.useState(read);
      React.useEffect(() => {
        if (!form || typeof form.getSnapshot !== 'function' || typeof form.subscribe !== 'function') return undefined;
        try {
          const update = () => setSnapshot(read());
          update();
          return form.subscribe(update);
        } catch {
          return undefined;
        }
      }, [form]);
      return snapshot;
    }

    function formatDownloadSize(value) {
      const size = Number(value);
      if (!Number.isFinite(size) || size < 0) return '';
      if (size < 1024) return `${size} B`;
      if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
      if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
      return `${(size / 1024 / 1024 / 1024).toFixed(1)} GB`;
    }

    /** 「局域网网关」设置页里的“局域网下载”区块：与 AI 的 lan_download 工具同一状态。 */
    function LanDownloadSection({ uiWorkspace }) {
      const [state, setState] = React.useState({ status: 'loading', enabled: false, directory: '', urls: [], files: [], error: '' });
      const [busy, setBusy] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [actionError, setActionError] = React.useState('');
      const [reloadKey, setReloadKey] = React.useState(0);

      React.useEffect(() => { installStyles(); }, []);
      React.useEffect(() => {
        let active = true;
        let timer;
        const read = async () => {
          try {
            const response = await fetch('/lan-gateway/download', { cache: 'no-store' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const value = await response.json();
            if (!active) return;
            setState({
              status: 'ready',
              enabled: value?.enabled === true,
              directory: typeof value?.directory === 'string' ? value.directory : '',
              urls: Array.isArray(value?.urls) ? value.urls : [],
              files: Array.isArray(value?.files) ? value.files : [],
              error: typeof value?.error === 'string' ? value.error : '',
            });
          } catch (error) {
            if (!active) return;
            setState({ status: 'error', enabled: false, directory: '', urls: [], files: [], error: remoteErrorMessage(error) });
          }
          timer = setTimeout(read, 3000);
        };
        void read();
        return () => { active = false; clearTimeout(timer); };
      }, [reloadKey]);
      const applyValue = (value) => {
        setState({
          status: 'ready',
          enabled: value?.enabled === true,
          directory: typeof value?.directory === 'string' ? value.directory : '',
          urls: Array.isArray(value?.urls) ? value.urls : [],
          files: Array.isArray(value?.files) ? value.files : [],
          error: typeof value?.error === 'string' ? value.error : '',
        });
      };
      const chooseDirectory = async () => {
        if (busy) return;
        if (!uiWorkspace || typeof uiWorkspace.pickDirectory !== 'function') {
          setActionError('当前客户端不支持目录选择窗口。');
          return;
        }
        setBusy('directory');
        setActionError('');
        setNotice('');
        try {
          const selected = await uiWorkspace.pickDirectory();
          if (selected === null || typeof selected !== 'string' || selected.trim() === '') return;
          const value = await postDeviceAction('download/config', { directory: selected });
          applyValue(value);
          setNotice('共享目录已保存。');
        } catch (error) {
          setActionError(`选择共享目录失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusy('');
        }
      };
      const toggleDownload = async () => {
        if (busy) return;
        setBusy('toggle');
        setActionError('');
        setNotice('');
        try {
          const value = await postDeviceAction('download/toggle', { enabled: !state.enabled });
          applyValue(value);
          setNotice(value?.enabled === true ? '局域网下载已开启。' : '局域网下载已关闭。');
        } catch (error) {
          setActionError(`切换下载开关失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusy('');
        }
      };
      const copyLink = async (link) => {
        try {
          await copyText(link);
          setNotice('已复制到剪贴板。');
        } catch {
          setNotice('复制失败，请手动选择文本。');
        }
      };

      const files = Array.isArray(state.files) ? state.files : [];
      return h('div', { className: 'lgw-block', 'aria-label': '局域网下载' },
        h('div', { className: 'lgw-label' }, '局域网下载'),
        h('p', { className: 'lgw-copy' }, '设置共享目录后可在此开启或关闭。AI 在任意会话里也可以用 lan_download 工具发布文件并开启下载。'),
        h('div', { className: 'lgw-actions' },
          h('button', { className: 'lgw-button', type: 'button', disabled: busy !== '' || state.status === 'loading', onClick: () => void chooseDirectory() },
            busy === 'directory' ? '选择中…' : '选择共享目录'),
          h('button', { className: 'lgw-button', type: 'button', disabled: busy !== '' || state.status !== 'ready', onClick: () => void toggleDownload() },
            busy === 'toggle' ? '处理中…' : state.enabled ? '关闭下载' : '开启下载'),
        ),
        state.status === 'loading' ? h('p', { className: 'lgw-status', role: 'status' }, '正在读取局域网下载状态…') : null,
        state.status === 'error' ? h('p', { className: 'lgw-status lgw-error', role: 'alert' }, `读取局域网下载状态失败：${state.error}`) : null,
        state.status === 'ready' ? h('p', { className: 'lgw-status', role: 'status' },
          `${state.enabled ? '下载已开启' : '下载未开启'}${state.directory ? ` · 共享目录：${state.directory}` : ' · 尚未设置共享目录'}`) : null,
        state.error ? h('p', { className: 'lgw-status lgw-error', role: 'alert' }, state.error) : null,
        actionError ? h('p', { className: 'lgw-status lgw-error', role: 'alert' }, actionError) : null,
        notice ? h('p', { className: 'lgw-status', role: 'status' }, notice) : null,
        files.length > 0 ? h('div', { className: 'lgw-list' }, files.map((file) =>
          h('div', { className: 'lgw-download-file', key: file.name },
            h('div', { className: 'lgw-download-name' }, file.name),
            h('div', { className: 'lgw-download-meta' }, formatDownloadSize(file.size)),
            (Array.isArray(file.links) ? file.links : []).map((link) =>
              h('div', { className: 'lgw-actions', key: link },
                h('code', { className: 'lgw-url' }, link),
                h('button', { className: 'lgw-button', type: 'button', onClick: () => void copyLink(link) }, '复制'),
                h('a', { className: 'lgw-button', href: link, target: '_blank', rel: 'noreferrer' }, '打开'),
              ),
            ),
          ),
        )) : (state.status === 'ready' ? h('p', { className: 'lgw-copy' }, '共享目录里没有文件。') : null),
      );
    }

    /** 把 DSH 返回的登录链接改成经由网关入口访问的形式。 */
    function loginLinks(rawUrl, accessUrls) {
      if (!rawUrl) return [];
      let token = '';
      try { token = new URL(rawUrl).searchParams.get('token') ?? ''; } catch { token = ''; }
      if (!token) return [rawUrl];
      const encoded = encodeURIComponent(token);
      const bases = accessUrls.length > 0 ? accessUrls : [];
      if (bases.length === 0) return [rawUrl];
      return bases.map((base) => `${String(base).replace(/\/+$/u, '')}/?token=${encoded}`);
    }

    async function copyText(value) {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return;
      }
      throw new Error('clipboard unavailable');
    }

    /**
     * 通过 DSH 自己的 /api 通道调用 remoteConnection。
     *
     * 这是桌面壳自定义协议已经使用的同一条通道（请求会带 DSH Desktop 的私有
     * owner 凭据）；仅在客户端 remoteConnection 命名空间尚未就绪时兜底。
     */
    let rpcSequence = 0;
    async function callDshApi(method, args = {}, signal) {
      const rpcId = `lan-gateway-${Date.now().toString(36)}-${String(++rpcSequence)}`;
      try {
        const response = await fetch(`/api/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId,
            method,
            payload: { args },
          }),
          ...(signal === undefined ? {} : { signal }),
        });
        if (!response.ok) {
          return { ok: false, error: { message: `DSH API 返回 HTTP ${response.status}` } };
        }
        const envelope = await response.json();
        if (!envelope || envelope.type !== 'server-response' || envelope.rpcId !== rpcId || !envelope.result) {
          return { ok: false, error: { message: 'DSH API 响应格式异常' } };
        }
        return envelope.result;
      } catch (error) {
        return { ok: false, error: { message: remoteErrorMessage(error) } };
      }
    }

    const directRemote = {
      loginUrl: () => callDshApi('remoteConnection/loginUrl'),
      pairingRequests: (signal) => callDshApi('remoteConnection/pairingRequests', {}, signal),
      decidePairing: (id, decision, signal) => callDshApi('remoteConnection/decidePairing', { id, decision }, signal),
    };

    const DEVICE_NAME_STORAGE_KEY = 'dsh-lan-gateway/device-names';
    function readLocalDeviceNames() {
      try {
        const value = JSON.parse(localStorage.getItem(DEVICE_NAME_STORAGE_KEY) ?? '{}');
        return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
      } catch {
        return {};
      }
    }
    function writeLocalDeviceName(id, name) {
      try {
        localStorage.setItem(DEVICE_NAME_STORAGE_KEY, JSON.stringify({ ...readLocalDeviceNames(), [id]: name }));
      } catch {
        // localStorage 不可用时仅影响本机名称兜底。
      }
    }

    /** 轮询 DSH 的配对申请；只读列表，不接触申请者凭据。 */
    function usePairingRequests(remote, reloadKey) {
      const [state, setState] = React.useState({ status: 'loading', value: null, error: '' });
      React.useEffect(() => {
        let active = true;
        let timer;
        if (!remote) {
          setState({ status: 'unavailable', value: null, error: '' });
          return undefined;
        }
        const controller = new AbortController();
        const read = async () => {
          try {
            const result = await remote.pairingRequests(controller.signal);
            if (!active) return;
            if (result?.ok) {
              setState({ status: 'live', value: result.value, error: '' });
              timer = setTimeout(read, Math.max(1000, Number(result.value?.pollIntervalMs) || 2000));
            } else {
              setState({ status: 'error', value: null, error: remoteErrorMessage(result?.error) });
              timer = setTimeout(read, 3000);
            }
          } catch (error) {
            if (!active) return;
            setState({ status: 'error', value: null, error: remoteErrorMessage(error) });
            timer = setTimeout(read, 3000);
          }
        };
        read();
        return () => { active = false; controller.abort(); clearTimeout(timer); };
      }, [remote, reloadKey]);
      return state;
    }

    /** 读取网关侧记录的已授权设备和设备组。 */
    function useDeviceState() {
      const [state, setState] = React.useState({ status: 'loading', devices: [], groups: [], error: '' });
      const [reloadKey, setReloadKey] = React.useState(0);
      React.useEffect(() => {
        let active = true;
        let timer;
        const read = async () => {
          try {
            const response = await fetch('/lan-gateway/devices', { cache: 'no-store' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const value = await response.json();
            if (!active) return;
            setState({
              status: 'ready',
              devices: Array.isArray(value?.devices) ? value.devices : [],
              groups: Array.isArray(value?.groups) ? value.groups : [],
              error: '',
            });
          } catch (error) {
            if (!active) return;
            setState({ status: 'error', devices: [], groups: [], error: remoteErrorMessage(error) });
          }
          timer = setTimeout(read, 3000);
        };
        void read();
        return () => { active = false; clearTimeout(timer); };
      }, [reloadKey]);
      return {
        ...state,
        refresh: () => setReloadKey((value) => value + 1),
      };
    }

    async function postDeviceAction(path, body) {
      const response = await fetch(`/lan-gateway/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        let detail = '';
        try {
          const value = await response.json();
          if (typeof value?.error === 'string') detail = value.error;
        } catch {
          // 非 JSON 错误响应时使用状态码。
        }
        throw new Error(detail || `HTTP ${response.status}`);
      }
      return response.json();
    }

    function formatDeviceTime(value) {
      try { return new Date(Number(value)).toLocaleString(); } catch { return ''; }
    }

    /** 桌面版 DSH 的“远程连接”设置页。 */
    function RemoteConnectionPage({ form }) {
      const snapshot = useConfigSnapshot(form);
      const remote = directRemote;
      const [login, setLogin] = React.useState({ phase: 'idle', links: [], error: '' });
      const [notice, setNotice] = React.useState('');
      const [busyId, setBusyId] = React.useState('');
      const [busyDevice, setBusyDevice] = React.useState('');
      const [busyGroup, setBusyGroup] = React.useState('');
      const [editingNames, setEditingNames] = React.useState({});
      const [nameDrafts, setNameDrafts] = React.useState({});
      const [groupNameDrafts, setGroupNameDrafts] = React.useState({});
      const [localNames, setLocalNames] = React.useState(readLocalDeviceNames);
      const [selectedDevices, setSelectedDevices] = React.useState({});
      const [targetGroups, setTargetGroups] = React.useState({});
      const [reloadKey, setReloadKey] = React.useState(0);
      const pairing = usePairingRequests(remote, reloadKey);
      const deviceState = useDeviceState();
      const accessUrls = collectAccessUrls(snapshot);
      const requests = pairing.status === 'live' && Array.isArray(pairing.value?.requests) ? pairing.value.requests : [];
      const deviceName = (device) => String(nameDrafts[device.id] ?? localNames[device.id] ?? device.name ?? '').trim();
      const groupName = (group) => String(groupNameDrafts[group.id] ?? localNames[`group:${group.id}`] ?? group.name ?? '').trim();
      const clearEditingName = (key) => {
        setTimeout(() => setEditingNames((current) => {
          if (current[key] !== true) return current;
          const next = { ...current };
          delete next[key];
          return next;
        }), 180);
      };
      const groupedIds = new Set((deviceState.groups ?? []).flatMap((group) => (group.devices ?? []).map((device) => device.id)));
      const ungroupedDevices = deviceState.devices.filter((device) => !groupedIds.has(device.id));
      const ungroupedIds = new Set(ungroupedDevices.map((device) => device.id));
      const selectedCount = Object.keys(selectedDevices).filter((id) => selectedDevices[id] && ungroupedIds.has(id)).length;

      React.useEffect(() => { installStyles(); }, []);

      const generate = async () => {
        if (login.phase === 'loading') return;
        setLogin({ phase: 'loading', links: [], error: '' });
        setNotice('');
        try {
          const result = await remote.loginUrl();
          if (!result?.ok) {
            setLogin({ phase: 'error', links: [], error: `生成登录链接失败：${remoteErrorMessage(result?.error)}` });
            return;
          }
          setLogin({ phase: 'ready', links: loginLinks(result.value, accessUrls), error: '' });
        } catch (error) {
          setLogin({ phase: 'error', links: [], error: `生成登录链接失败：${remoteErrorMessage(error)}` });
        }
      };

      const copy = async (value) => {
        try {
          await copyText(value);
          setNotice('已复制到剪贴板。');
        } catch {
          setNotice('复制失败，请手动选择文本。');
        }
      };

      const decide = async (request, decision) => {
        if (!remote || busyId) return;
        setBusyId(request.id);
        setNotice('');
        try {
          const result = await remote.decidePairing(request.id, decision, new AbortController().signal);
          if (result?.ok && (result.value === 'approved' || result.value === 'denied')) {
            setNotice(result.value === 'approved' ? '已批准该设备。' : '已拒绝该设备。');
            deviceState.refresh();
          } else {
            setNotice('审批结果不确定，请刷新列表后再试。');
          }
        } catch (error) {
          setNotice(`审批失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyId('');
          setReloadKey((value) => value + 1);
        }
      };

      const revokeDevice = async (id) => {
        if (busyDevice) return;
        setBusyDevice(id);
        setNotice('');
        try {
          await postDeviceAction('devices/revoke', { id });
          setNotice('已删除该设备，旧认证 Cookie 会被阻断，需要重新登录/配对。');
          deviceState.refresh();
        } catch (error) {
          setNotice(`删除设备失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyDevice('');
        }
      };

      const renameDevice = async (device) => {
        if (busyDevice) return;
        const nextName = deviceName(device);
        setBusyDevice(device.id);
        setNotice('');
        setLocalNames((current) => ({ ...current, [device.id]: nextName }));
        writeLocalDeviceName(device.id, nextName);
        try {
          await postDeviceAction('devices/rename', {
            id: device.id,
            name: nextName,
          });
          setNotice('设备名称已保存。');
          deviceState.refresh();
        } catch (error) {
          setNotice(`设备名称已暂存在本机，服务端保存失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyDevice('');
          setEditingNames((current) => {
            const next = { ...current };
            delete next[device.id];
            return next;
          });
        }
      };

      const toggleDevice = (id) => {
        setSelectedDevices((current) => ({ ...current, [id]: !current[id] }));
      };

      const mergeSelected = async () => {
        const ids = Object.keys(selectedDevices).filter((id) => selectedDevices[id] && ungroupedIds.has(id));
        if (ids.length < 2 || busyDevice) return;
        setBusyDevice('merge');
        setNotice('');
        try {
          const name = ids
            .map((id) => deviceName(deviceState.devices.find((device) => device.id === id) ?? { id }))
            .find((value) => value !== '') ?? '';
          await postDeviceAction('devices/merge', { ids, name });
          setNotice('已合并所选设备为一个设备组。');
          setSelectedDevices({});
          deviceState.refresh();
        } catch (error) {
          setNotice(`合并设备失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyDevice('');
        }
      };

      const renameGroup = async (group) => {
        if (busyGroup) return;
        const nextName = groupName(group);
        setBusyGroup(group.id);
        setNotice('');
        setLocalNames((current) => ({ ...current, [`group:${group.id}`]: nextName }));
        writeLocalDeviceName(`group:${group.id}`, nextName);
        try {
          await postDeviceAction('groups/rename', { id: group.id, name: nextName });
          setNotice('设备组名称已保存。');
          deviceState.refresh();
        } catch (error) {
          setNotice(`设备组名称已暂存在本机，服务端保存失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyGroup('');
          setEditingNames((current) => {
            const next = { ...current };
            delete next[`group:${group.id}`];
            return next;
          });
        }
      };

      const deleteGroup = async (group) => {
        if (busyGroup) return;
        setBusyGroup(group.id);
        setNotice('');
        try {
          await postDeviceAction('groups/delete', { id: group.id });
          setNotice('已删除该设备组及组内所有设备。');
          deviceState.refresh();
        } catch (error) {
          setNotice(`删除设备组失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyGroup('');
        }
      };

      const removeFromGroup = async (group, device) => {
        if (busyGroup || busyDevice) return;
        setBusyGroup(group.id);
        setNotice('');
        try {
          await postDeviceAction('groups/remove', { groupId: group.id, deviceId: device.id });
          setNotice('已将该设备移出分组，授权仍然保留。');
          deviceState.refresh();
        } catch (error) {
          setNotice(`移出分组失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyGroup('');
        }
      };

      const joinGroup = async (device) => {
        const groupId = targetGroups[device.id] ?? '';
        if (groupId === '' || busyGroup || busyDevice) return;
        setBusyGroup(groupId);
        setBusyDevice(device.id);
        setNotice('');
        try {
          await postDeviceAction('groups/add', { groupId, deviceId: device.id });
          setNotice('已把该设备加入所选分组。');
          setTargetGroups((current) => {
            const next = { ...current };
            delete next[device.id];
            return next;
          });
          deviceState.refresh();
        } catch (error) {
          setNotice(`加入分组失败：${remoteErrorMessage(error)}`);
        } finally {
          setBusyGroup('');
          setBusyDevice('');
        }
      };

      const renderDeviceDetails = (device) => h('div', { className: 'lgw-device-details' },
        h('div', { className: 'lgw-pair-meta' }, `ID：${device.id || '未知'}`),
        h('div', { className: 'lgw-pair-meta' }, `IP：${device.ip || '未知'} · 首次：${formatDeviceTime(device.firstSeen)} · 最近：${formatDeviceTime(device.lastSeen)}`),
        h('div', { className: 'lgw-pair-meta' }, `UA：${device.userAgent || '未知'}`),
        Array.isArray(device.methods) && device.methods.length > 0
          ? h('div', { className: 'lgw-pair-meta' }, `授权方式：${device.methods.map((method) => method === 'token' ? 'Token 登录' : method === 'remote' ? 'Remote 配对' : method).join(' + ')}`)
          : null,
      );

      const renderDeviceCard = (device, inGroup = false, group = null) => h('div', { className: `lgw-device-box${inGroup ? ' lgw-device-in-group' : ''}`, key: device.id },
        h('div', { className: 'lgw-device-head' },
          !inGroup ? h('input', {
            type: 'checkbox',
            checked: selectedDevices[device.id] === true,
            onChange: () => toggleDevice(device.id),
            'aria-label': `选择设备 ${String(device.id ?? '').slice(0, 8)}`,
          }) : null,
          !inGroup ? (editingNames[device.id]
            ? h('div', { className: 'lgw-name-editor' },
              h('input', {
                className: 'lgw-input lgw-name-input',
                autoFocus: true,
                placeholder: '设备名称',
                value: deviceName(device),
                onBlur: () => clearEditingName(device.id),
                onChange: (event) => setNameDrafts((current) => ({ ...current, [device.id]: event.target.value })),
              }),
              h('button', { className: 'lgw-button', type: 'button', disabled: busyDevice === device.id, onMouseDown: (event) => event.preventDefault(), onClick: () => { void renameDevice(device); } }, '保存'),
            )
            : h('span', {
              className: 'lgw-name-display',
              role: 'button',
              tabIndex: 0,
              onClick: () => setEditingNames((current) => ({ ...current, [device.id]: true })),
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') setEditingNames((current) => ({ ...current, [device.id]: true }));
              },
            }, deviceName(device) || '未命名设备')) : null,
          !inGroup && (deviceState.groups ?? []).length > 0 ? h('div', { className: 'lgw-join' },
            h('select', {
              className: 'lgw-input lgw-select',
              value: targetGroups[device.id] ?? '',
              onChange: (event) => setTargetGroups((current) => ({ ...current, [device.id]: event.target.value })),
              'aria-label': `选择 ${deviceName(device) || '设备'} 要加入的分组`,
            },
              h('option', { value: '' }, '加入分组…'),
              (deviceState.groups ?? []).map((item) => h('option', { value: item.id, key: item.id }, groupName(item) || '未命名设备组')),
            ),
            targetGroups[device.id] ? h('button', { className: 'lgw-button', type: 'button', disabled: busyDevice === device.id, onClick: () => { void joinGroup(device); } }, '加入') : null,
          ) : null,
          inGroup ? h('button', { className: 'lgw-button', type: 'button', disabled: busyGroup === group.id || busyDevice === device.id, onClick: () => { void removeFromGroup(group, device); } }, '移出分组') : null,
          !device.revoked ? h('button', { className: 'lgw-button lgw-danger-solid', type: 'button', disabled: busyDevice === device.id, onClick: () => { void revokeDevice(device.id); } }, inGroup ? '删除此 ID' : '删除') : null,
        ),
        renderDeviceDetails(device),
      );

      const renderGroup = (group) => h('div', { className: 'lgw-group', key: group.id },
        h('div', { className: 'lgw-group-header' },
          editingNames[`group:${group.id}`]
            ? h('div', { className: 'lgw-name-editor' },
              h('input', {
                className: 'lgw-input lgw-name-input',
                autoFocus: true,
                placeholder: '设备名称',
                value: groupName(group),
                onBlur: () => clearEditingName(`group:${group.id}`),
                onChange: (event) => setGroupNameDrafts((current) => ({ ...current, [group.id]: event.target.value })),
              }),
              h('button', { className: 'lgw-button', type: 'button', disabled: busyGroup === group.id, onMouseDown: (event) => event.preventDefault(), onClick: () => { void renameGroup(group); } }, '保存'),
            )
            : h('span', {
              className: 'lgw-name-display',
              role: 'button',
              tabIndex: 0,
              onClick: () => setEditingNames((current) => ({ ...current, [`group:${group.id}`]: true })),
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') setEditingNames((current) => ({ ...current, [`group:${group.id}`]: true }));
              },
            }, groupName(group) || '未命名设备组'),
          h('button', { className: 'lgw-button lgw-danger-solid', type: 'button', disabled: busyGroup === group.id, onClick: () => { void deleteGroup(group); } }, '删除'),
        ),
        h('div', { className: 'lgw-group-devices' }, (group.devices ?? []).map((device) => renderDeviceCard(device, true, group))),
      );

      return h('section', { className: 'lgw-page lgw-remote', 'aria-label': '远程连接' },
        h('h2', { className: 'lgw-title' }, '远程连接'),
        h('p', { className: 'lgw-copy' }, '使用 DSH 本体自带的远程连接认证授权设备。网关转发层只负责监听和转发；本页通过 DSH 的 /api 直连接口生成或复制 DSH 自己签发的登录链接，不参与凭据校验或授权。'),
        h('div', { className: 'lgw-block' },
          h('div', { className: 'lgw-label' }, '其他设备可访问的地址'),
          accessUrls.length === 0
            ? h('p', { className: 'lgw-copy' }, '暂无可用地址。请先在「局域网网关」里配置具体的局域网 IP，或等待监听成功。')
            : h('div', { className: 'lgw-list' }, accessUrls.map((url) => h('div', { className: 'lgw-endpoint', key: url },
              h('code', { className: 'lgw-url' }, url),
              h('button', { className: 'lgw-button', type: 'button', onClick: () => { void copy(url); } }, '复制'),
            ))),
        ),
        h('div', { className: 'lgw-block' },
          h('div', { className: 'lgw-label' }, '登录链接'),
          h('p', { className: 'lgw-copy' }, '生成一条带登录令牌的链接，发给需要登录的设备。链接只对当前 DSH 进程有效，请勿公开分享。'),
          h('div', { className: 'lgw-actions' },
            h('button', { className: 'lgw-button lgw-primary', type: 'button', disabled: login.phase === 'loading', onClick: () => { void generate(); } }, login.phase === 'loading' ? '生成中…' : '生成登录链接'),
          ),
          login.error ? h('p', { className: 'lgw-status lgw-error', role: 'alert' }, login.error) : null,
          login.links.length > 0 ? h('div', { className: 'lgw-list' }, login.links.map((url) => h('div', { className: 'lgw-endpoint', key: url },
            h('code', { className: 'lgw-url' }, url),
            h('button', { className: 'lgw-button', type: 'button', onClick: () => { void copy(url); } }, '复制'),
          ))) : null,
        ),
        h('div', { className: 'lgw-block' },
          h('div', { className: 'lgw-label' }, '待审批的配对申请'),
          h('p', { className: 'lgw-copy' }, '手机打开上面的地址后，在 DSH 登录页点击「申请配对」，页面会显示配对码；在这里核对并批准。'),
          pairing.status === 'loading' ? h('p', { className: 'lgw-status', role: 'status' }, '正在加载配对申请…') : null,
          pairing.status === 'error' ? h('p', { className: 'lgw-status lgw-error', role: 'alert' }, `读取配对申请失败：${pairing.error}`) : null,
          pairing.status === 'live' && requests.length === 0 ? h('p', { className: 'lgw-copy' }, '暂无待审批申请。') : null,
          requests.length > 0 ? h('div', { className: 'lgw-list' }, requests.map((request) => h('div', { className: 'lgw-pair-row', key: request.id },
            h('div', { className: 'lgw-pair-code' }, '配对码', h('strong', null, String(request.code ?? '------'))),
            h('div', { className: 'lgw-pair-meta' }, `来源 IP：${request.sourceIp ?? '未知'} · ${Math.max(0, Math.ceil(Number(request.expiresInMs ?? 0) / 1000))} 秒后过期`),
            h('div', { className: 'lgw-actions' },
              h('button', { className: 'lgw-button lgw-primary', type: 'button', disabled: busyId === request.id, onClick: () => { void decide(request, 'allow'); } }, '批准'),
              h('button', { className: 'lgw-button lgw-danger', type: 'button', disabled: busyId === request.id, onClick: () => { void decide(request, 'deny'); } }, '拒绝'),
            ),
          ))) : null,
        ),
        h('div', { className: 'lgw-block' },
          h('div', { className: 'lgw-label' }, '已授权设备'),
          h('p', { className: 'lgw-copy' }, '这里列出通过 DSH 认证并访问过网关的设备。每个设备组内保留所有设备 ID、IP 和授权方式；可以改组名、删除整组，也可以单独删除组内某个 ID。勾选两台以上可以合并为同一个设备组。'),
          deviceState.devices.length > 1 ? h('div', { className: 'lgw-actions' },
            h('span', { className: 'lgw-copy' }, `已选 ${selectedCount} 台`),
            h('button', { className: 'lgw-button', type: 'button', disabled: selectedCount < 2 || busyDevice === 'merge', onClick: () => { void mergeSelected(); } }, '合并所选设备'),
          ) : null,
          deviceState.status === 'loading' ? h('p', { className: 'lgw-status', role: 'status' }, '正在读取设备列表…') : null,
          deviceState.status === 'error' ? h('p', { className: 'lgw-status lgw-error', role: 'alert' }, `读取设备列表失败：${deviceState.error}`) : null,
          deviceState.status === 'ready' && deviceState.devices.length === 0 ? h('p', { className: 'lgw-copy' }, '暂无已授权设备。') : null,
          deviceState.groups.length > 0 ? h('div', { className: 'lgw-group-list' }, deviceState.groups.map(renderGroup)) : null,
          ungroupedDevices.length > 0 ? h('div', { className: 'lgw-subhead' }, '未合并设备') : null,
          ungroupedDevices.length > 0 ? h('div', { className: 'lgw-list' }, ungroupedDevices.map((device) => renderDeviceCard(device, false))) : null,
        ),
        notice ? h('p', { className: 'lgw-status', role: 'status' }, notice) : null,
      );
    }

    /**
     * 页面兜底：即使远程连接服务暂时不可用，也要显示可读信息而不是空白。
     */
    const ReactComponent = React.Component ?? class {
      constructor(props) { this.props = props }
    };
    class RemoteConnectionBoundary extends ReactComponent {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) {
        return { error };
      }
      componentDidCatch(error) {
        console.error('[dsh-lan-gateway] remote connection page crashed:', error);
      }
      render() {
        if (this.state.error) {
          return h('section', { className: 'lgw-page' },
            h('h2', { className: 'lgw-title' }, '远程连接'),
            h('p', { className: 'lgw-status lgw-error', role: 'alert' }, `远程连接页面加载失败：${remoteErrorMessage(this.state.error)}`),
          );
        }
        return this.props.children;
      }
    }

    function SafeRemoteConnectionPage(props) {
      return h(RemoteConnectionBoundary, null, h(RemoteConnectionPage, props));
    }

    return {
      inject: ['slots', 'configForms'],
      apply(ctx) {
        const form = ctx.configForms.get(NAMESPACE);
        const useForm = (selector) => useFormSnapshot(form, selector);
        let uiWorkspace
        try {
          if (typeof ctx.get === 'function') uiWorkspace = ctx.get('uiWorkspace');
        } catch {
          // 目录选择服务不可用时，下载设置仍可显示其余功能。
        }
        ctx.effect(() => ctx.configForms.whileServed([NAMESPACE], () => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'lan-gateway',
          order: 25,
          label: () => '局域网网关',
          inject: () => ({ form, useSnapshot: useForm, uiWorkspace }),
        }, SettingsPage))));

        // DSH 的浏览器版由官方 remote-connection 插件显示「远程连接」设置项，
        // 插件不注册自己的同名项；只有桌面版（官方客户端隐藏该入口）才补一个
        // 「远程连接」页，直接通过 DSH /api 调用本体的 remoteConnection 服务。
        if (typeof globalThis !== 'undefined' && 'dshDesktop' in globalThis) {
          ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'lan-gateway-remote',
            order: 26,
            label: () => '远程连接',
            inject: () => ({ form }),
          }, SafeRemoteConnectionPage)));
        }
      },
    };
  },
});
